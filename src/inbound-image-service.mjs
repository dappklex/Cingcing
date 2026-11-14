// Offline A1 only: this module is deliberately not imported by production entrypoints.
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
const summaryOf = (c) => ({
  status: "unsupported",
  messageType: c.messageType,
  imageCount: c.parts.filter((p) => p.type === "image").length,
  unsupportedCount: c.parts.filter((p) => p.type === "unsupported").length,
  partTypes: c.parts.map((p) => (p.type === "unsupported" ? p.kind : p.type)),
});

export function createInboundImageService({
  store,
  authority,
  routingAuthority,
  connectionFor,
  catalog,
  clock,
  download,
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
    witnesses = new WeakMap();
  let closed = false,
    blocked = false;
  function tick() {
    if (closed || blocked) fail("CONTEXT_CHANGED");
    try {
      return catalog.tick();
    } catch {
      blocked = true;
      fail("CONTEXT_CHANGED");
    }
  }
  function invalidate(r) {
    if (r.unavailable) return;
    r.unavailable = true;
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
      row.status !== "unsupported" ||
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
    return now;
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

  return Object.freeze({
    captureReceive({
      projectId,
      canonical,
      privateManifest,
      routingProof,
    } = {}) {
      const now = start();
      if (
        !allowedId(projectId) ||
        !canonical ||
        !allowedId(canonical.messageId)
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
        summaryJson: stable(summaryOf(canonical)),
        manifestMac,
        connection,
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
    async read() {
      fail("CAPABILITY_UNAVAILABLE");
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
        unsubscribe();
        unsubscribeRoute();
        records.clear();
      }
      await download?.close();
    },
  });
}
