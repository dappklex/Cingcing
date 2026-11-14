import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Store, createProject } from "../../src/core.mjs";
import { createAuthorityTracker } from "../../src/authority-tracker.mjs";
import { openInboundImageCatalog } from "../../src/inbound-image-store.mjs";
import { createInboundImageService } from "../../src/inbound-image-service.mjs";

export function fakeClock() {
  let mono = 1000,
    wall = 1800000000000;
  return {
    now: () => mono,
    wallNow: () => wall,
    advance(ms) {
      mono += ms;
      wall += ms;
    },
    rollback(ms) {
      mono -= ms;
    },
    wallRollback(ms) {
      wall -= ms;
    },
  };
}
export function fakeRouting(initial) {
  let epoch = Symbol(),
    current = Object.freeze({ ...initial }),
    closed = false;
  const proofs = new WeakMap(),
    listeners = new Set();
  const bad = () => {
    throw Error("private routing failure must not escape");
  };
  return {
    capture(route = current) {
      const p = Object.freeze({});
      proofs.set(p, { epoch, route: Object.freeze({ ...route }) });
      return p;
    },
    assertCurrent(p) {
      const v = proofs.get(p);
      if (closed || !v || v.epoch !== epoch) bad();
      return v.route;
    },
    subscribeInvalidated(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    change(patch = {}) {
      current = Object.freeze({ ...current, ...patch });
      epoch = Symbol();
      for (const fn of listeners) fn();
    },
    close() {
      closed = true;
      for (const fn of listeners) fn();
    },
  };
}
export function canonicalImage(overrides = {}) {
  return {
    eventId: "ev-1",
    messageId: "om-1",
    chatId: "chat-private",
    chatType: "p2p",
    actorId: "owner",
    senderType: "user",
    source: "feishu",
    mentionedBot: false,
    mentions: [],
    messageType: "image",
    parts: [{ type: "image", index: 0 }],
    ...overrides,
  };
}
export function privateManifest(keys = ["secret-resource-key"]) {
  return keys.map((key, index) => ({ index, key }));
}
export function rowFor(canonical, id = randomUUID()) {
  const source = Object.fromEntries(
    [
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
    ]
      .filter((k) => canonical[k] !== undefined)
      .map((k) => [k, canonical[k]]),
  );
  return {
    id,
    projectId: "p",
    direction: "inbound",
    kind: "inbound-media",
    status: "unsupported",
    text: "fixture media not delivered",
    mediaSummary: {
      status: "unsupported",
      messageType: canonical.messageType,
      imageCount: canonical.parts.filter((p) => p.type === "image").length,
      unsupportedCount: canonical.parts.filter((p) => p.type === "unsupported")
        .length,
      partTypes: canonical.parts.map((p) =>
        p.type === "unsupported" ? p.kind : p.type,
      ),
    },
    source,
    createdAt: 1800000000000,
  };
}
export async function imageFixture(t, { limits, faults } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cingcing-image-a1-"));
  const store = new Store(join(directory, "state.json"));
  await store.load();
  await store.transact((s) =>
    s.projects.push(
      createProject(
        {
          id: "p",
          name: "Fixture",
          workspacePath: directory,
          worktreeId: "w",
          terminalHandle: "t",
          appId: "app",
          ownerId: "owner",
          brand: "feishu",
          bindingRevision: 1,
          allowedChatIds: ["group"],
          defaultTarget: "target",
          targets: [{ id: "target" }],
        },
        1800000000000,
      ),
    ),
  );
  const authority = createAuthorityTracker(store),
    clock = fakeClock();
  const routing = fakeRouting({
    projectId: "p",
    audienceId: "private:chat-private",
    targetId: "target",
    bindingRevision: 1,
    agentId: "agent",
    sessionId: "session",
    sessionGeneration: 1,
  });
  // Match FeishuConnection: app identity lives in options, no top-level brand.
  let connection = { options: { appId: "app" } },
    route = routing.capture();
  const catalogDirectory = join(directory, "media");
  let catalog, service;
  async function reopen() {
    catalog = await openInboundImageCatalog({
      directory: catalogDirectory,
      clock,
      limits,
      faults,
    });
    service = createInboundImageService({
      store,
      authority,
      routingAuthority: routing,
      connectionFor: () => connection,
      catalog,
      clock,
    });
  }
  await reopen();
  const f = {
    directory,
    catalogDirectory,
    store,
    authority,
    routing,
    clock,
    get route() {
      return route;
    },
    get connection() {
      return connection;
    },
    get catalog() {
      return catalog;
    },
    get service() {
      return service;
    },
    capture(
      canonical = canonicalImage(),
      manifest = privateManifest(),
      proof = route,
    ) {
      return service.captureReceive({
        projectId: "p",
        canonical,
        privateManifest: manifest,
        routingProof: proof,
      });
    },
    async commit(canonical = canonicalImage(), patch = {}) {
      const row = { ...rowFor(canonical), ...patch };
      await store.transact((s) => {
        s.events.push({
          id: `p:${canonical.eventId}`,
          projectId: "p",
          createdAt: 1800000000000,
        });
        s.messages.push(row);
      });
      return row;
    },
    observe(witness, row) {
      return service.observe({
        projectId: "p",
        localInboundId: row.id,
        witness,
      });
    },
    async receive(canonical = canonicalImage(), manifest = privateManifest()) {
      const witness = f.capture(canonical, manifest);
      const row = await f.commit(canonical);
      return { ...(await f.observe(witness, row)), witness, row };
    },
    mutate(fn) {
      return store.transact(fn);
    },
    replaceConnection(appId = "app") {
      const original = connection;
      connection = { options: { appId } };
      return () => {
        connection = original;
      };
    },
    reRoute(patch) {
      routing.change(patch);
      route = routing.capture();
      return route;
    },
    async restart() {
      await service.close();
      catalog.close();
      await reopen();
    },
    async containsPrivateMarker(marker) {
      for (const file of await readdir(catalogDirectory)) {
        if (
          (await readFile(join(catalogDirectory, file))).includes(
            Buffer.from(marker),
          )
        )
          return true;
      }
      return false;
    },
  };
  t.after(async () => {
    await service.close();
    catalog.close();
    authority.close();
    routing.close();
    await rm(directory, { recursive: true, force: true });
  });
  return f;
}
