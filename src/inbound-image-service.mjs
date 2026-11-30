// The trusted host supplies source authority, transport and cache capabilities.
import { isCanonicalFeishuInbound } from "./feishu-inbound.mjs";
import { fixedImageError } from "./inbound-image-store.mjs";

const fail = (code) => {
  throw fixedImageError(code);
};
const fields = [
  "projectId",
  "audienceId",
  "targetId",
  "bindingRevision",
  "agentId",
  "sessionId",
  "sessionGeneration",
];
const sourceFields = [
  "eventId",
  "messageId",
  "chatId",
  "chatType",
  "actorId",
  "senderType",
  "source",
  "mentionedBot",
  "parentId",
  "rootId",
  "threadId",
];
const id = (v) =>
  typeof v === "string" &&
  v.trim() &&
  v.isWellFormed() &&
  Buffer.byteLength(v) <= 512 &&
  !/[\x00-\x1f\x7f]/.test(v);
const mediaId = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
const dataObject = (value, keys) => {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).every(
    (k) =>
      typeof k === "string" &&
      keys.includes(k) &&
      Object.hasOwn(descriptors[k], "value"),
  );
};
const refList = (value) => {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
    return false;
  const d = Object.getOwnPropertyDescriptors(value),
    n = d.length.value;
  return (
    n > 0 &&
    n <= 4 &&
    Reflect.ownKeys(d).length === n + 1 &&
    Array.from({ length: n }, (_, i) => d[i]).every(
      (entry) => entry && Object.hasOwn(entry, "value") && mediaId(entry.value),
    )
  );
};
// Fixed A3 resource caps; never supplied by IPC/model configuration.
const GRANTS = 128,
  PROJECT_GRANTS = 16,
  GRANT_MS = 60000;
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
const sourceOf = (c) =>
  Object.fromEntries(
    sourceFields.filter((k) => c[k] !== undefined).map((k) => [k, c[k]]),
  );
const summaryOf = (c, status) => ({
  status,
  messageType: c.messageType,
  imageCount: c.parts.filter((p) => p.type === "image").length,
  unsupportedCount: c.parts.filter((p) => p.type === "unsupported").length,
  partTypes: c.parts.map((p) => (p.type === "unsupported" ? p.kind : p.type)),
});
const visionInputs = new WeakMap();
const MAX_VISION_IMAGE_BYTES = 128 * 1024;

// Only the exact bound provider thread may consume a prepared input.
export function takeInboundVisionInput(proof, binding, threadId) {
  const input = visionInputs.get(proof);
  if (
    !input ||
    input.routingProof !== binding.routingProof ||
    input.callerProof !== binding.callerProof ||
    input.route.sessionId !== threadId
  )
    fail("IMAGE_UNAVAILABLE");
  visionInputs.delete(proof);
  input.checkCurrent();
  return input;
}

export function createInboundImageService({
  store,
  authority,
  routingAuthority,
  connectionFor,
  catalog,
  clock,
  download,
  cache,
} = {}) {
  if (
    !store ||
    typeof store.snapshot !== "function" ||
    typeof store.subscribeCommitted !== "function" ||
    typeof store.drain !== "function" ||
    !authority ||
    typeof authority.capture !== "function" ||
    typeof authority.assertCurrent !== "function" ||
    !routingAuthority ||
    typeof routingAuthority.assertCurrent !== "function" ||
    typeof routingAuthority.subscribeInvalidated !== "function" ||
    typeof connectionFor !== "function" ||
    !catalog ||
    typeof catalog.reserveSource !== "function" ||
    !clock ||
    typeof clock.now !== "function"
  )
    fail("INVALID_INPUT");
  const allowedId = (value) =>
    id(value) && Buffer.byteLength(value) <= catalog.limits.maxIdBytes;
  const records = new Map(),
    witnesses = new WeakMap(),
    grants = new WeakMap(),
    activeGrants = new Map(),
    reads = new Set();
  let closed = false,
    blocked = false;
  function tick() {
    if (closed || blocked) fail("CONTEXT_CHANGED");
    try {
      const now = catalog.tick();
      if (closed || blocked) fail("CONTEXT_CHANGED");
      return now;
    } catch {
      blocked = true;
      fail("CONTEXT_CHANGED");
    }
  }
  function invalidate(r) {
    if (r.unavailable) return;
    r.unavailable = true;
    for (const [proof, g] of activeGrants)
      if (g.records.includes(r)) revokeGrant(proof, g);
    for (const ref of r.mediaRefs ?? []) download?.invalidate(ref);
    try {
      catalog.invalidate(r.anchorId, { code: "SOURCE_UNAVAILABLE" });
    } catch (e) {
      blocked = true;
      throw fixedImageError(
        e.code === "CONTEXT_CHANGED"
          ? "CONTEXT_CHANGED"
          : "STORAGE_UNAVAILABLE",
      );
    }
  }
  // Match Runtime.selectedTarget/canonicalTargetId without importing Runtime.
  // Missing/explicit owner is implicit; a missing custom selection never falls back.
  function selectedTargetId(project, chatId) {
    const selected = project.chatTargets?.[chatId] ?? project.defaultTarget;
    if (!selected || selected === "owner") return "owner";
    const target = Array.isArray(project.targets)
      ? project.targets.find((item) => item?.id === selected)
      : undefined;
    if (!target) fail("SOURCE_UNAVAILABLE");
    return ["terminalHandle", "workspacePath", "worktreeId", "harness"].every(
      (key) => project[key] === target[key],
    )
      ? "owner"
      : selected;
  }
  function currentRoute(proof, project, canonical) {
    let route;
    try {
      route = routingAuthority.assertCurrent(proof);
    } catch {
      fail("SOURCE_UNAVAILABLE");
    }
    if (
      !route ||
      fields.some((k) => route[k] === undefined) ||
      !["projectId", "audienceId", "targetId", "agentId", "sessionId"].every(
        (k) => allowedId(route[k]),
      ) ||
      !Number.isSafeInteger(route.bindingRevision) ||
      route.bindingRevision < 0 ||
      !Number.isSafeInteger(route.sessionGeneration) ||
      route.sessionGeneration < 1 ||
      route.projectId !== project.id ||
      route.bindingRevision !== (project.bindingRevision ?? 0) ||
      route.audienceId !==
        `${canonical.chatType === "p2p" ? "private" : "group"}:${canonical.chatId}` ||
      route.targetId !== selectedTargetId(project, canonical.chatId)
    )
      fail("SOURCE_UNAVAILABLE");
    return Object.freeze(Object.fromEntries(fields.map((k) => [k, route[k]])));
  }
  function projectFor(proof) {
    try {
      return authority.assertCurrent(proof);
    } catch {
      fail("SOURCE_UNAVAILABLE");
    }
  }
  function effectiveBrand(project) {
    // Runtime currently constructs the default Feishu SDK transport, not Lark.
    // An omitted project brand is Feishu; no connection.brand property exists.
    const brand = project.brand === undefined ? "feishu" : project.brand;
    if (brand !== "feishu") fail("SOURCE_UNAVAILABLE");
    return brand;
  }
  function authorized(p, c) {
    return (
      p.status === "active" &&
      c.actorId === p.ownerId &&
      c.senderType === "user" &&
      c.source === "feishu" &&
      (c.chatType === "p2p" ||
        (c.chatType === "group" &&
          c.mentionedBot === true &&
          p.allowedChatIds.includes(c.chatId)))
    );
  }
  function verify(r, snapshot = store.snapshot()) {
    if (r.unavailable) fail("SOURCE_UNAVAILABLE");
    r.check?.();
    const p = projectFor(r.projectProof);
    if (
      !authorized(p, r.canonical) ||
      p.appId !== r.appId ||
      effectiveBrand(p) !== r.brand ||
      connectionFor(r.projectId) !== r.connection ||
      r.connection.options?.appId !== p.appId ||
      stable(currentRoute(r.routingProof, p, r.canonical)) !== r.routeJson
    )
      fail("SOURCE_UNAVAILABLE");
    const matches = snapshot.messages.filter(
      (m) =>
        m.projectId === r.projectId &&
        m.source?.messageId === r.canonical.messageId,
    );
    if (matches.length > 1) fail("SOURCE_UNAVAILABLE");
    if (matches.length === 0) {
      if (r.localId) fail("SOURCE_UNAVAILABLE");
      return;
    }
    const row = matches[0];
    if (
      row.direction !== "inbound" ||
      row.kind !== "inbound-media" ||
      row.status !== r.status ||
      !allowedId(row.id) ||
      stable(row.source) !== r.sourceJson ||
      stable(row.mediaSummary) !== r.summaryJson
    )
      fail("SOURCE_UNAVAILABLE");
    const fp = catalog.mac(["row", row]);
    if (r.localId && (r.localId !== row.id || r.rowFingerprint !== fp))
      fail("SOURCE_UNAVAILABLE");
    // Only the synchronous post-commit observer establishes this first binding.
    return { row, fingerprint: fp };
  }
  function expire(now) {
    for (const r of records.values())
      if (!r.observed && !r.unavailable && now >= r.deadline) invalidate(r);
  }
  function start() {
    const now = tick();
    expire(now);
    for (const [proof, g] of activeGrants)
      if (now >= g.deadline) revokeGrant(proof, g);
    return now;
  }
  function revokeGrant(proof, g) {
    activeGrants.delete(proof);
    clock.clearTimeout(g.timer);
    for (const read of reads) if (read.grant === g) read.abort();
    g.revoked.abort();
  }
  function ready(ref) {
    const job = catalog.cacheJob(ref);
    if (
      !job?.currentBoot ||
      !job.sourceAvailable ||
      job.phase !== "ready" ||
      tick() >= job.expiresAt
    )
      fail("IMAGE_UNAVAILABLE");
    return job;
  }
  function checkGrant(proof, g, caller) {
    start();
    if (!g || activeGrants.get(proof) !== g) fail("IMAGE_UNAVAILABLE");
    try {
      routingAuthority.assertCaller(caller, g.routingProof);
    } catch {
      fail("IMAGE_UNAVAILABLE");
    }
    try {
      for (const r of g.records) verify(r);
      for (const ref of g.refs) ready(ref);
    } catch {
      revokeGrant(proof, g);
      fail("IMAGE_UNAVAILABLE");
    }
    // Trusted synchronous dependencies can reenter revocation or close.
    if (
      closed ||
      blocked ||
      activeGrants.get(proof) !== g ||
      tick() >= g.deadline
    )
      fail("IMAGE_UNAVAILABLE");
  }
  const onCommitted = () => {
    if (closed || blocked) return;
    try {
      start();
      const snapshot = store.snapshot();
      for (const r of records.values()) {
        if (r.unavailable) continue;
        try {
          const match = verify(r, snapshot);
          if (match && !r.localId) {
            r.localId = match.row.id;
            r.rowFingerprint = match.fingerprint;
          }
        } catch {
          invalidate(r);
        }
      }
    } catch {
      blocked = true;
    }
  };
  const unsubscribe = store.subscribeCommitted(onCommitted);
  let unsubscribeRoute;
  try {
    unsubscribeRoute = routingAuthority.subscribeInvalidated(() => {
      if (closed || blocked) return;
      try {
        start();
        for (const r of records.values())
          if (!r.unavailable)
            try {
              verify(r);
            } catch {
              invalidate(r);
            }
      } catch {
        blocked = true;
      }
    });
    tick();
  } catch {
    unsubscribe();
    fail("CONTEXT_CHANGED");
  }

  const api = {
    assertVisionRoute({ projectId, canonical, routingProof, callerProof }) {
      start();
      const project = projectFor(authority.capture(projectId));
      if (!authorized(project, canonical) || canonical.chatType !== "p2p")
        fail("SOURCE_UNAVAILABLE");
      const route = currentRoute(routingProof, project, canonical);
      routingAuthority.assertCaller(callerProof, routingProof);
      return route;
    },
    captureReceive({
      projectId,
      canonical,
      privateManifest,
      routingProof,
      vision = false,
      check,
    } = {}) {
      const now = start();
      if (
        !allowedId(projectId) ||
        !canonical ||
        !allowedId(canonical.messageId) ||
        (vision && typeof check !== "function")
      )
        fail("SOURCE_UNAVAILABLE");
      let projectProof, p;
      try {
        projectProof = authority.capture(projectId);
        p = projectFor(projectProof);
      } catch {
        fail("SOURCE_UNAVAILABLE");
      }
      const brand = effectiveBrand(p);
      const sourceKey = catalog.sourceKey(
        projectId,
        p.appId,
        canonical.messageId,
      );
      const existing = records.get(sourceKey),
        persisted = catalog.source(sourceKey);
      if (
        existing?.unavailable ||
        (persisted &&
          (persisted.state === "unavailable" || !persisted.currentBoot))
      )
        fail("SOURCE_UNAVAILABLE");
      let canonicalJson, manifestMac, route, routeJson;
      try {
        if (
          !isCanonicalFeishuInbound(canonical) ||
          !authorized(p, canonical) ||
          !["image", "post"].includes(canonical.messageType)
        )
          fail("SOURCE_UNAVAILABLE");
        for (const k of ["eventId", "messageId", "chatId", "actorId"])
          if (!allowedId(canonical[k])) fail("SOURCE_UNAVAILABLE");
        canonicalJson = stable(canonical);
        const count = canonical.parts.filter(
          (part) => part.type === "image",
        ).length;
        if (count < 1) fail("SOURCE_UNAVAILABLE");
        if (
          count > catalog.limits.maxImages ||
          Buffer.byteLength(canonicalJson) > catalog.limits.maxBodyBytes
        )
          fail("CAPACITY_EXCEEDED");
        if (
          !Array.isArray(privateManifest) ||
          privateManifest.length !== count ||
          privateManifest.some(
            (entry, i) =>
              !entry ||
              Object.keys(entry).sort().join(",") !== "index,key" ||
              entry.index !== i ||
              !allowedId(entry.key),
          )
        )
          fail("SOURCE_UNAVAILABLE");
        route = currentRoute(routingProof, p, canonical);
        routeJson = stable(route);
        manifestMac = catalog.mac([
          "receive",
          canonicalJson,
          privateManifest.map(({ index, key }) => [index, key]),
        ]);
      } catch (e) {
        if (existing) invalidate(existing);
        throw fixedImageError(e.code ?? "SOURCE_UNAVAILABLE");
      }
      if (existing) {
        try {
          verify(existing);
        } catch {
          invalidate(existing);
          fail("SOURCE_UNAVAILABLE");
        }
        if (
          existing.status !== (vision ? "captured" : "unsupported") ||
          existing.routingProof !== routingProof ||
          existing.canonicalJson !== canonicalJson ||
          existing.manifestMac !== manifestMac ||
          existing.routeJson !== routeJson
        ) {
          invalidate(existing);
          fail("SOURCE_UNAVAILABLE");
        }
        return existing.witness;
      }
      if (persisted) fail("SOURCE_UNAVAILABLE");
      const snapshot = store.snapshot();
      if (
        snapshot.messages.some(
          (m) =>
            m.projectId === projectId &&
            m.source?.messageId === canonical.messageId,
        ) ||
        snapshot.events.some(
          (e) =>
            e.projectId === projectId &&
            (e.id === canonical.eventId ||
              e.id === `${projectId}:${canonical.eventId}`),
        )
      )
        fail("SOURCE_UNAVAILABLE");
      const connection = connectionFor(projectId);
      if (!connection || connection.options?.appId !== p.appId)
        fail("SOURCE_UNAVAILABLE");
      const deadline = now + catalog.limits.witnessTtlMs;
      const saved = catalog.reserveSource({
        sourceKey,
        projectId,
        appId: p.appId,
        messageId: canonical.messageId,
        eventId: canonical.eventId,
        manifestMac,
        canonicalJson,
        routeJson,
        imageCount: privateManifest.length,
        deadline,
      });
      const witness = Object.freeze({});
      const status = vision ? "captured" : "unsupported";
      const r = {
        anchorId: saved.id,
        projectId,
        appId: p.appId,
        brand,
        projectProof,
        routingProof,
        routeJson,
        canonical: JSON.parse(canonicalJson),
        canonicalJson,
        sourceJson: stable(sourceOf(canonical)),
        summaryJson: stable(summaryOf(canonical, status)),
        status,
        manifestMac,
        connection,
        check: vision ? check : undefined,
        deadline,
        witness,
        observed: false,
        unavailable: false,
      };
      records.set(sourceKey, r);
      witnesses.set(witness, r);
      return witness;
    },
    async observe({ projectId, localInboundId, witness } = {}) {
      start();
      const r =
        witness && typeof witness === "object" ? witnesses.get(witness) : null;
      if (!r || r.projectId !== projectId || !allowedId(localInboundId))
        fail("SOURCE_UNAVAILABLE");
      if (r.unavailable) fail("SOURCE_UNAVAILABLE");
      try {
        verify(r);
      } catch {
        invalidate(r);
        fail("SOURCE_UNAVAILABLE");
      }
      await store.drain();
      start();
      try {
        const match = verify(r);
        if (
          !match ||
          r.localId !== localInboundId ||
          match.row.id !== localInboundId ||
          r.rowFingerprint !== match.fingerprint
        )
          fail("SOURCE_UNAVAILABLE");
      } catch {
        invalidate(r);
        fail("SOURCE_UNAVAILABLE");
      }
      const receipt = catalog.observeVerified(r.anchorId, {
        localInboundId,
        rowFingerprint: r.rowFingerprint,
      });
      start();
      try {
        verify(r);
      } catch {
        invalidate(r);
        fail("SOURCE_UNAVAILABLE");
      }
      // Only a successfully validated observation leaves the pending deadline.
      // Keep all authorization/source checks for later receipt queries and commits.
      r.observed = true;
      r.mediaRefs = receipt.mediaRefs;
      return structuredClone(receipt);
    },
    async submitVision({ witness, callerProof, submit }) {
      const r = witnesses.get(witness);
      if (!r?.observed || r.status !== "captured" || r.visionClaimed)
        fail("IMAGE_UNAVAILABLE");
      r.visionClaimed = true;
      const route = JSON.parse(r.routeJson);
      const assertCurrent = () => {
        start();
        routingAuthority.assertCaller(callerProof, r.routingProof);
        verify(r);
      };
      for (const mediaRef of r.mediaRefs) {
        assertCurrent();
        await api.ensure({ mediaRef });
      }
      assertCurrent();
      const grant = api.issueReadGrant({
        ...route,
        routingProof: r.routingProof,
        mediaRefs: r.mediaRefs,
        expiresAt: tick() + GRANT_MS,
      });
      const g = grants.get(grant);
      const proof = Object.freeze({});
      const checkCurrent = () => {
        checkGrant(grant, g, callerProof);
        if (g.revoked.signal.aborted) fail("IMAGE_UNAVAILABLE");
      };
      try {
        const images = [];
        let bytes = 0;
        for (const mediaRef of r.mediaRefs) {
          checkCurrent();
          const image = await api.read(grant, callerProof, { mediaRef });
          try {
            image.checkCurrent();
            bytes += image.bytes.length;
            if (bytes > MAX_VISION_IMAGE_BYTES) fail("CAPACITY_EXCEEDED");
            images.push(
              Object.freeze({
                type: "image",
                url: `data:${image.mimeType};base64,${image.bytes.toString("base64")}`,
              }),
            );
          } finally {
            image.dispose();
          }
        }
        const items = [];
        let text = "";
        const flushText = () => {
          if (text)
            items.push(
              Object.freeze({ type: "text", text, text_elements: [] }),
            );
          text = "";
        };
        for (const part of r.canonical.parts) {
          if (part.type === "text") text += part.text;
          else if (part.type === "break") text += "\n";
          else if (part.type === "image") {
            flushText();
            items.push(images[part.index]);
          } else fail("UNSUPPORTED_IMAGE");
        }
        flushText();
        checkCurrent();
        visionInputs.set(proof, {
          routingProof: r.routingProof,
          route,
          callerProof,
          items,
          checkCurrent,
          signal: g.revoked.signal,
        });
        return await submit(proof);
      } finally {
        visionInputs.delete(proof);
        if (activeGrants.get(grant) === g) revokeGrant(grant, g);
      }
    },
    async ensure({ mediaRef, signal } = {}) {
      if (!download) fail("CAPABILITY_UNAVAILABLE");
      start();
      const r = [...records.values()].find((r) =>
        r.mediaRefs?.includes(mediaRef),
      );
      if (!r || !r.observed || r.unavailable) fail("SOURCE_UNAVAILABLE");
      const check = () => {
        start();
        try {
          verify(r);
        } catch {
          invalidate(r);
          fail("SOURCE_UNAVAILABLE");
        }
      };
      check();
      return download.run(
        {
          mediaRef,
          canonical: r.canonical,
          exactConnection: r.connection,
          imageIndex: r.mediaRefs.indexOf(mediaRef),
          verifyManifest: (manifest) =>
            catalog.mac([
              "receive",
              r.canonicalJson,
              manifest.map(({ index, key }) => [index, key]),
            ]) === r.manifestMac,
        },
        check,
        { signal },
      );
    },
    issueReadGrant(input) {
      if (!cache || typeof routingAuthority.assertCaller !== "function")
        fail("CAPABILITY_UNAVAILABLE");
      const now = start();
      if (
        !dataObject(input, [
          ...fields,
          "routingProof",
          "mediaRefs",
          "expiresAt",
        ]) ||
        !refList(input.mediaRefs) ||
        input.mediaRefs.length < 1 ||
        input.mediaRefs.length > catalog.limits.maxImages ||
        input.mediaRefs.some((ref) => !mediaId(ref)) ||
        new Set(input.mediaRefs).size !== input.mediaRefs.length ||
        !Number.isFinite(input.expiresAt) ||
        input.expiresAt <= now
      )
        fail("IMAGE_UNAVAILABLE");
      input = Object.freeze({
        ...input,
        mediaRefs: Object.freeze([...input.mediaRefs]),
      });
      const bound = input.mediaRefs.map((ref) =>
        [...records.values()].find(
          (r) => r.observed && r.mediaRefs?.includes(ref),
        ),
      );
      if (
        bound.some(
          (r) =>
            !r ||
            r.unavailable ||
            r.routingProof !== input.routingProof ||
            fields.some((k) => JSON.parse(r.routeJson)[k] !== input[k]),
        )
      )
        fail("IMAGE_UNAVAILABLE");
      for (const r of bound) verify(r);
      const jobs = input.mediaRefs.map(ready);
      if (
        activeGrants.size >= GRANTS ||
        [...activeGrants.values()].filter(
          (g) => g.projectId === input.projectId,
        ).length >= PROJECT_GRANTS
      )
        fail("CAPACITY_EXCEEDED");
      const deadline = Math.min(
        now + GRANT_MS,
        input.expiresAt,
        ...jobs.map((j) => j.expiresAt),
      );
      if (closed || blocked || tick() >= deadline) fail("IMAGE_UNAVAILABLE");
      const proof = Object.freeze({}),
        g = {
          projectId: input.projectId,
          routingProof: input.routingProof,
          records: [...new Set(bound)],
          refs: [...input.mediaRefs],
          deadline,
          revoked: new AbortController(),
        };
      grants.set(proof, g);
      activeGrants.set(proof, g);
      g.timer = clock.setTimeout(
        () => revokeGrant(proof, g),
        Math.max(0, deadline - tick()),
      );
      if (
        closed ||
        blocked ||
        activeGrants.get(proof) !== g ||
        tick() >= deadline
      ) {
        revokeGrant(proof, g);
        fail("IMAGE_UNAVAILABLE");
      }
      return proof;
    },
    async read(grant, caller, args, { signal } = {}) {
      if (!cache || typeof routingAuthority.assertCaller !== "function")
        fail("CAPABILITY_UNAVAILABLE");
      const g = grants.get(grant);
      if (
        !dataObject(args, ["mediaRef"]) ||
        !mediaId(args.mediaRef) ||
        !g?.refs.includes(args.mediaRef)
      )
        fail("IMAGE_UNAVAILABLE");
      const ref = args.mediaRef;
      checkGrant(grant, g, caller);
      if (
        reads.size >= catalog.limits.maxCacheReads ||
        [...reads].filter((r) => r.grant.projectId === g.projectId).length >=
          catalog.limits.maxProjectCacheReads
      )
        fail("CAPACITY_EXCEEDED");
      const read = {
        grant: g,
        // Cache close can dispose its own buffer; a transferred publication may
        // still belong to an unconfirmed transport send. Keep that owner too.
        hold: catalog.holdCleanup(),
        aborted: false,
        publication: null,
        disposed: false,
        abort() {
          read.aborted = true;
          // The consumer may already own a pending transport send. Revocation
          // fences further use; only its confirmed send/dispose releases bytes.
        },
      };
      const dispose = () => {
        if (read.disposed) return;
        read.disposed = true;
        read.publication?.dispose();
        catalog.releaseCleanup(read.hold);
        signal?.removeEventListener("abort", read.abort);
        reads.delete(read);
      };
      const check = () => {
        if (read.aborted || read.disposed || signal?.aborted)
          fail("IMAGE_UNAVAILABLE");
        checkGrant(grant, g, caller);
        if (read.aborted || read.disposed || closed || blocked)
          fail("IMAGE_UNAVAILABLE");
      };
      reads.add(read);
      signal?.addEventListener("abort", read.abort, { once: true });
      try {
        check();
        read.publication = await cache.openValidated(ref, check);
        check();
        return Object.freeze({
          bytes: read.publication.bytes,
          mimeType: read.publication.mimeType,
          width: read.publication.width,
          height: read.publication.height,
          checkCurrent() {
            check();
            read.publication.checkCurrent();
            check();
          },
          dispose,
        });
      } catch (e) {
        dispose(); // Pending FD cleanup remains owned by the cache on rejection.
        throw fixedImageError(e?.code ?? "IMAGE_UNAVAILABLE");
      }
    },
    retract({ projectId, localInboundId, sourceGeneration } = {}) {
      start();
      if (
        !allowedId(projectId) ||
        !allowedId(localInboundId) ||
        sourceGeneration !== 1
      )
        fail("INVALID_INPUT");
      for (const r of records.values())
        if (r.projectId === projectId && r.localId === localInboundId)
          invalidate(r);
    },
    async close() {
      if (!closed) {
        closed = true;
        for (const [proof, g] of activeGrants) revokeGrant(proof, g);
        unsubscribe();
        unsubscribeRoute();
        records.clear();
      }
      await download?.close();
      if (reads.size) fail("CLEANUP_UNCONFIRMED");
    },
  };
  // Keep the A1 dependency-free API unavailable unless cache capability was
  // explicitly provided by the trusted host; production has no such producer.
  if (!cache) delete api.issueReadGrant;
  return Object.freeze(api);
}
