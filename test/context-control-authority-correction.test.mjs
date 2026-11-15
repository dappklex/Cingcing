// Real temporary SQLite, private synthetic grant producer; no HTTP/auth/model.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConversationStore } from "../src/conversation-store.mjs";
import { createContextControl } from "../src/context-control.mjs";
import { AUTHORITY_CHANNEL } from "../src/context-protocol.mjs";
const key = (s) => JSON.stringify([s.projectId, s.channelId, s.agentId]);
function fixture(
  t,
  {
    unknown = false,
    revision = 1,
    version = 1,
    transform = (lease) => lease,
    managedOptions = {},
  } = {},
) {
  const dir = realpathSync(
      mkdtempSync(join(tmpdir(), "authority-grant-correction-")),
    ),
    store = new ConversationStore(join(dir, "db"));
  const scope = { projectId: "p", channelId: "private:chat", agentId: "owner" },
    legacy = { ...scope, channelId: "legacy" };
  store.registerAgent({ projectId: "p", agentId: "owner" });
  for (const s of [scope, legacy])
    store.registerChannel({ ...s, kind: "private", mainAgentId: "owner" });
  const tokens = new Map(),
    fences = new Map();
  let onGrant = () => {},
    onBind = () => {},
    closed = false;
  const service = {
    endpoint: "synthetic-no-network",
    grant(s) {
      if (closed || fences.get(key(s))) throw Error("denied");
      const token = randomUUID();
      tokens.set(token, { ...s });
      onGrant();
      if (closed || fences.get(key(s))) {
        tokens.delete(token);
        throw Error("denied");
      }
      return token;
    },
    revoke(token) {
      tokens.delete(token);
    },
    revokeChannel(s) {
      for (const [token, g] of tokens)
        if (g.projectId === s.projectId && g.channelId === s.channelId)
          tokens.delete(token);
    },
    async close() {
      closed = true;
      tokens.clear();
    },
  };
  const bind = ({ service: actual, scope: s }) => {
    assert.equal(actual, service);
    if (fences.has(key(s))) throw Error("already bound");
    const inventory = [...tokens]
      .filter(([, g]) => key(g) === key(s))
      .map(([token, g]) => ({ token, scope: { ...g } }));
    fences.set(key(s), false);
    onBind();
    return transform(
      Object.freeze({
        inventory,
        fence() {
          fences.set(key(s), true);
          for (const [token, g] of tokens)
            if (key(g) === key(s)) tokens.delete(token);
        },
      }),
    );
  };
  const bootId = randomUUID(),
    attachmentId = randomUUID();
  const control = createContextControl({
    store,
    service,
    authorityBoot: bootId,
    ...(!unknown ? { scopeGrantBinding: bind } : {}),
    managedOptions: {
      policy: { check() {} },
      providerFactory() {
        throw Error("fixture provider unavailable");
      },
      ...managedOptions,
    },
  });
  const binding = {
    approvalId: "approval",
    approvalRevision: revision,
    scope,
    actorId: "human",
    endpoint: {
      endpointId: "endpoint",
      appId: "app",
      brand: "feishu",
      ownerId: "human",
    },
    sourceAudience: { externalChatId: "chat", chatType: "p2p" },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: dir,
    profileId: "profile",
    profileRevision: 1,
    contractVersion: "v1",
    costApprovalId: "cost",
  };
  if (version !== undefined) binding.authorizationVersion = version;
  const frame = (action) => ({
    channel: AUTHORITY_CHANNEL,
    bootId,
    nonce: randomUUID(),
    action,
    attachmentId,
    binding,
    reason: action === "attach" ? "attach" : "authority_changed",
  });
  t.after(async () => {
    await control.close().catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    control,
    service,
    tokens,
    scope,
    legacy,
    frame,
    dir,
    setOnGrant(fn) {
      onGrant = fn;
    },
    setOnBind(fn) {
      onBind = fn;
    },
  };
}

test("ordinary attached grant is revoked before ACK and cannot issue after retirement; unrelated legacy remains", async (t) => {
  const f = fixture(t);
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, true);
  const token = await f.control.handle("grant", { scope: f.scope });
  const legacy = await f.control.handle("grant", { scope: f.legacy });
  assert.equal(f.control.authorityFrame(f.frame("retire")).ok, true);
  assert.equal(f.tokens.has(token), false);
  assert.equal(f.tokens.has(legacy), true);
  await assert.rejects(f.control.handle("grant", { scope: f.scope }));
  assert.ok(await f.control.handle("grant", { scope: f.legacy }));
});

test("preexisting and later raw producer grants are included in exact retire fencing", async (t) => {
  const f = fixture(t);
  const preexisting = f.service.grant(f.scope),
    legacy = f.service.grant(f.legacy);
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, true);
  const raw = f.service.grant(f.scope);
  assert.equal(f.control.authorityFrame(f.frame("retire")).ok, true);
  assert.equal(f.tokens.has(preexisting), false);
  assert.equal(f.tokens.has(raw), false);
  assert.equal(f.tokens.has(legacy), true);
  assert.throws(() => f.service.grant(f.scope));
});

test("unknown preexisting grant producer refuses attachment rather than assuming empty", async (t) => {
  const f = fixture(t, { unknown: true });
  f.service.grant(f.scope);
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, false);
});

test("approval revision7 and authorization version3 are separate positive domains", async (t) => {
  const f = fixture(t, { revision: 7, version: 3 });
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, true);
  const enroll = {
    scope: f.scope,
    approvalId: "approval",
    authorizationVersion: 3,
    workspacePath: f.dir,
    providerProfileId: "profile",
    origin: "new-owned",
    accessMode: "read-only",
    audience: "new",
  };
  const receipt = await f.control.handle("managedEnroll", enroll);
  assert.ok(receipt.enrollmentId);
  for (const authorizationVersion of [7, 2, "3"])
    await assert.rejects(
      f.control.handle("managedEnroll", { ...enroll, authorizationVersion }),
    );
  await assert.rejects(
    f.control.handle("managedDispatch", {
      enrollmentId: receipt.enrollmentId,
      authorizationVersion: 7,
      sourceKey: "synthetic",
      actorId: "human",
      body: "synthetic",
      references: [],
      target: { ownerId: "human", endpointId: "endpoint" },
    }),
  );
});

test("grant callback retirement cannot return a token or leave a retained live grant", async (t) => {
  const f = fixture(t);
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, true);
  let ack;
  f.setOnGrant(() => {
    ack = f.control.authorityFrame(f.frame("retire"));
  });
  await assert.rejects(f.control.handle("grant", { scope: f.scope }));
  assert.equal(ack.ok, true);
  assert.equal(f.tokens.size, 0);
});

test("attachment inventory callback reentry cannot acknowledge an active scope", async (t) => {
  const f = fixture(t);
  let retired;
  f.setOnBind(() => {
    retired = f.control.authorityFrame(f.frame("retire"));
  });
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, false);
  assert.equal(retired.ok, false);
  await assert.rejects(f.control.handle("grant", { scope: f.scope }));
  assert.throws(() => f.service.grant(f.scope));
});

test("ordinary grant input alias cannot move token into another scope after source admission", async (t) => {
  const f = fixture(t);
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, true);
  const scope = { ...f.scope };
  const token = await f.control.handle("grant", { scope });
  scope.channelId = "legacy";
  assert.equal(f.control.authorityFrame(f.frame("retire")).ok, true);
  assert.equal(f.tokens.has(token), false);
});

test("short managed enrollment cannot be admitted during an inventory/binding callback", async (t) => {
  const f = fixture(t);
  let pending;
  f.setOnBind(() => {
    pending = f.control.handle("managedEnroll", {
      scope: f.scope,
      approvalId: "approval",
      authorizationVersion: 1,
      workspacePath: f.dir,
      providerProfileId: "profile",
      origin: "new-owned",
      accessMode: "read-only",
      audience: "new",
    });
    pending.catch(() => {});
  });
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, true);
  await assert.rejects(pending, { code: "authorization_revoked" });
});

test("duplicate attach reentry cannot acknowledge an entry still admitting its grant producer", async (t) => {
  const f = fixture(t),
    frame = f.frame("attach");
  let nested;
  f.setOnBind(() => {
    nested = f.control.authorityFrame(frame);
  });
  assert.equal(f.control.authorityFrame(frame).ok, true);
  assert.equal(nested.ok, false);
});

for (const kind of [
  "missing",
  "wrong-scope",
  "getter",
  "sparse",
  "thenable",
  "bad-peer-flag",
])
  test(
    "malformed " +
      kind +
      " inventory refuses attachment and fences known producer",
    async (t) => {
      let calls = 0;
      const f = fixture(t, {
        transform(lease) {
          let inventory;
          if (kind === "wrong-scope")
            inventory = [
              {
                token: "synthetic",
                scope: {
                  projectId: "other",
                  channelId: "private:chat",
                  agentId: "owner",
                },
              },
            ];
          if (kind === "getter")
            inventory = [
              Object.defineProperty(
                {
                  scope: {
                    projectId: "p",
                    channelId: "private:chat",
                    agentId: "owner",
                  },
                },
                "token",
                {
                  enumerable: true,
                  get() {
                    calls++;
                    return "synthetic";
                  },
                },
              ),
            ];
          if (kind === "sparse") inventory = new Array(1);
          if (kind === "thenable")
            inventory = {
              then() {
                calls++;
              },
            };
          if (kind === "bad-peer-flag")
            inventory = [
              {
                token: "synthetic",
                scope: {
                  projectId: "p",
                  channelId: "private:chat",
                  agentId: "owner",
                  canReadPeers: "yes",
                },
              },
            ];
          return { inventory, fence: lease.fence };
        },
      });
      f.service.grant(f.scope);
      assert.equal(f.control.authorityFrame(f.frame("attach")).ok, false);
      assert.equal(calls, 0);
      assert.equal(f.tokens.size, 0);
      assert.throws(() => f.service.grant(f.scope));
    },
  );

test("retire ACK is false if the trusted producer cannot confirm a fence", async (t) => {
  const f = fixture(t, {
    transform: (lease) => ({
      ...lease,
      fence() {
        throw Error("synthetic private failure");
      },
    }),
  });
  const token = f.service.grant(f.scope);
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, true);
  assert.equal(f.control.authorityFrame(f.frame("retire")).ok, false);
  assert.equal(f.tokens.has(token), true);
  await assert.rejects(f.control.handle("grant", { scope: f.scope }));
});

test("close fences the raw source synchronously before its controller cleanup join", async (t) => {
  const f = fixture(t);
  assert.equal(f.control.authorityFrame(f.frame("attach")).ok, true);
  f.service.grant(f.scope);
  const closing = f.control.close();
  assert.throws(() => f.service.grant(f.scope));
  assert.equal(f.tokens.size, 0);
  await closing;
});

function privateRouteFrame(f, attached, action = "inspect", input = null) {
  return {
    channel: "managed-route-v1",
    version: 1,
    bootId: attached.bootId,
    nonce: randomUUID(),
    action,
    activationId: "activation",
    attachmentId: attached.attachmentId,
    binding: structuredClone(attached.binding),
    input,
  };
}
const currentSource = (sourceKey = "source") => ({
  sourceKey,
  body: " exact current body ",
  references: [],
});
function privateRouteSql(t, f) {
  const sql = new DatabaseSync(join(f.dir, "db"));
  t.after(() => sql.close());
  return sql;
}
test("private fork control retains actual controller association and returns only freshness facts", async (t) => {
  const f = fixture(t),
    attached = f.frame("attach");
  assert.equal(f.control.authorityFrame(attached).ok, true);
  assert.equal(typeof f.control.managedRouteFrame, "function");
  const frame = privateRouteFrame(f, attached),
    one = f.control.managedRouteFrame(frame),
    two = f.control.managedRouteFrame({ ...frame, nonce: randomUUID() });
  assert.equal(one, two);
  const result = await one;
  assert.deepEqual(Object.keys(result), ["snapshot"]);
  assert.equal(result.snapshot.counts.messages, 0);
  assert.equal(result.snapshot.scope.channelId, "private:chat");
  const sql = privateRouteSql(t, f);
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
  await assert.rejects(f.control.handle("managedRouteFrame", {}));
});
test("private fork control enrollment and full target admission fence all ordinary generic paths", async (t) => {
  const f = fixture(t),
    attached = f.frame("attach");
  f.control.authorityFrame(attached);
  const sql = privateRouteSql(t, f);
  await f.control.managedRouteFrame(privateRouteFrame(f, attached));
  await assert.rejects(
    f.control.handle("managedEnroll", {
      scope: f.scope,
      approvalId: "approval",
      authorizationVersion: 1,
      workspacePath: f.dir,
      providerProfileId: "profile",
      origin: "new-owned",
      accessMode: "read-only",
      audience: "new",
    }),
    (e) => e.code === "activation_claimed",
  );
  const e = await f.control.managedRouteFrame(
    privateRouteFrame(f, attached, "enroll"),
  );
  const one = await f.control.managedRouteFrame(
    privateRouteFrame(f, attached, "dispatch", currentSource()),
  );
  const duplicate = await f.control.managedRouteFrame(
    privateRouteFrame(f, attached, "dispatch", currentSource()),
  );
  assert.equal(duplicate.dispatchId, one.dispatchId);
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_dispatches").get().n,
    1,
  );
  const target = JSON.parse(
    sql.prepare("SELECT target_json FROM managed_send_targets").get()
      .target_json,
  );
  assert.equal(target.appId, "app");
  assert.equal(target.externalChatId, "chat");
  assert.equal(target.ownerId, "human");
  assert.equal(target.authorizationVersion, 1);
  await assert.rejects(
    f.control.handle("append", {
      scope: f.scope,
      input: {
        sourceKey: "legacy",
        targetAgentId: "owner",
        actorId: "human",
        body: "legacy",
      },
    }),
    (e) => e.code === "activation_claimed",
  );
  await assert.rejects(
    f.control.handle("managedDispatch", {
      enrollmentId: e.enrollmentId,
      authorizationVersion: 1,
      sourceKey: "generic",
      actorId: "human",
      body: "generic",
      references: [],
      target: { ownerId: "human", endpointId: "endpoint" },
    }),
    (e) => e.code === "activation_claimed",
  );
  await f.control.managedRouteFrame(
    privateRouteFrame(f, attached, "dispatch", currentSource("two")),
  );
  await assert.rejects(
    async () =>
      f.control.managedRouteFrame(
        privateRouteFrame(f, attached, "dispatch", currentSource("three")),
      ),
    (e) => e.code === "dispatch_budget",
  );
  assert.equal(sql.prepare("SELECT count(*) n FROM messages").get().n, 2);
});
test("private fork control requires actual original A2 entry and full immutable binding before claiming freshness", async (t) => {
  const f = fixture(t),
    attached = f.frame("attach");
  f.control.authorityFrame(attached);
  const sql = privateRouteSql(t, f);
  for (const patch of [{ attachmentId: randomUUID() }, { bootId: "foreign" }])
    await assert.rejects(
      async () =>
        f.control.managedRouteFrame({
          ...privateRouteFrame(f, attached),
          ...patch,
        }),
      (e) => e.code === "authorization_revoked",
    );
  for (const field of ["appId", "endpointId"]) {
    const frame = privateRouteFrame(f, attached);
    frame.binding.endpoint[field] = "foreign";
    await assert.rejects(
      async () => f.control.managedRouteFrame(frame),
      (e) => e.code === "authorization_revoked",
    );
  }
  const changed = privateRouteFrame(f, attached);
  changed.binding.profileRevision = 2;
  await assert.rejects(
    async () => f.control.managedRouteFrame(changed),
    (e) => e.code === "authorization_revoked",
  );
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("private fork control refuses replacing an activation original attachment with another valid entry", async (t) => {
  const f = fixture(t),
    attached = f.frame("attach");
  f.control.authorityFrame(attached);
  await f.control.managedRouteFrame(privateRouteFrame(f, attached));
  const other = {
    ...f.frame("attach"),
    attachmentId: randomUUID(),
    binding: {
      ...attached.binding,
      approvalId: "other",
      scope: { ...f.scope, channelId: "private:other" },
      sourceAudience: { externalChatId: "other", chatType: "p2p" },
    },
  };
  assert.equal(f.control.authorityFrame(other).ok, true);
  await assert.rejects(
    async () => f.control.managedRouteFrame(privateRouteFrame(f, other)),
    (e) => e.code === "activation_unconfirmed",
  );
});
test("private fork control policy retirement inside final freshness transaction cannot publish enrollment", async (t) => {
  let f;
  f = fixture(t, {
    managedOptions: {
      policy: {
        check() {
          f.control.authorityFrame(f.frame("retire"));
        },
      },
    },
  });
  const attached = f.frame("attach");
  f.control.authorityFrame(attached);
  const sql = privateRouteSql(t, f);
  await f.control.managedRouteFrame(privateRouteFrame(f, attached));
  await assert.rejects(
    f.control.managedRouteFrame(privateRouteFrame(f, attached, "enroll")),
    (e) => e.code === "authorization_revoked",
  );
  assert.equal(
    sql.prepare("SELECT count(*) n FROM managed_enrollments").get().n,
    0,
  );
});
test("private fork control preserves committed late enrollment fact and links it to synchronous retirement", async (t) => {
  const f = fixture(t),
    attached = f.frame("attach");
  f.control.authorityFrame(attached);
  const sql = privateRouteSql(t, f);
  await f.control.managedRouteFrame(privateRouteFrame(f, attached));
  const admitted = f.control.managedRouteFrame(
    privateRouteFrame(f, attached, "enroll"),
  );
  assert.equal(f.control.authorityFrame(f.frame("retire")).ok, true);
  const e = await admitted;
  assert.ok(e.enrollmentId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    sql
      .prepare(
        "SELECT state FROM managed_enrollment_lifecycle WHERE enrollment=?",
      )
      .get(e.enrollmentId).state,
    "revoked",
  );
  await assert.rejects(
    async () =>
      f.control.managedRouteFrame(
        privateRouteFrame(f, attached, "dispatch", currentSource()),
      ),
    (e) => e.code === "authorization_revoked",
  );
  assert.equal(sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
test("private fork control duplicate dispatch callback joins the already installed original promise", async (t) => {
  let f,
    reenter = false,
    nested,
    dispatchFrame;
  f = fixture(t, {
    managedOptions: {
      policy: {
        check() {
          if (reenter) {
            reenter = false;
            nested = f.control.managedRouteFrame({
              ...dispatchFrame,
              nonce: randomUUID(),
            });
          }
        },
      },
    },
  });
  const attached = f.frame("attach");
  f.control.authorityFrame(attached);
  await f.control.managedRouteFrame(privateRouteFrame(f, attached));
  await f.control.managedRouteFrame(privateRouteFrame(f, attached, "enroll"));
  dispatchFrame = privateRouteFrame(f, attached, "dispatch", currentSource());
  reenter = true;
  const original = f.control.managedRouteFrame(dispatchFrame);
  assert.equal(nested, original);
  await original;
  assert.equal(
    privateRouteSql(t, f).prepare("SELECT count(*) n FROM messages").get().n,
    1,
  );
});
test("private fork control expired activation retains fence and cannot renew through restored clock or repeated ID", async (t) => {
  const f = fixture(t),
    attached = f.frame("attach");
  f.control.authorityFrame(attached);
  await f.control.managedRouteFrame(privateRouteFrame(f, attached));
  const actualNow = performance.now.bind(performance);
  t.mock.method(performance, "now", () => actualNow() + 5001);
  await assert.rejects(
    async () =>
      f.control.managedRouteFrame(privateRouteFrame(f, attached, "enroll")),
    (e) => e.code === "activation_unconfirmed",
  );
  t.mock.restoreAll();
  await assert.rejects(
    async () =>
      f.control.managedRouteFrame(privateRouteFrame(f, attached, "enroll")),
    (e) => e.code === "activation_unconfirmed",
  );
  assert.equal(
    privateRouteSql(t, f)
      .prepare("SELECT count(*) n FROM managed_enrollments")
      .get().n,
    0,
  );
});
test("private fork readonly lookup returns only original IDs for already retained source and refuses retirement", async (t) => {
  const f = fixture(t),
    attached = f.frame("attach");
  f.control.authorityFrame(attached);
  await f.control.managedRouteFrame(privateRouteFrame(f, attached));
  await f.control.managedRouteFrame(privateRouteFrame(f, attached, "enroll"));
  const d = await f.control.managedRouteFrame(
    privateRouteFrame(f, attached, "dispatch", currentSource()),
  );
  const found = await f.control.managedRouteFrame(
    privateRouteFrame(f, attached, "lookup", { sourceKey: "source" }),
  );
  assert.deepEqual(found, {
    dispatchId: d.dispatchId,
    messageId: d.messageId,
    taskId: d.taskId,
  });
  await assert.rejects(
    async () =>
      f.control.managedRouteFrame(
        privateRouteFrame(f, attached, "lookup", { sourceKey: "unretained" }),
      ),
    (e) => e.code === "activation_unconfirmed",
  );
  await assert.rejects(f.control.handle("lookupPilotDispatch", {}));
  f.control.authorityFrame(f.frame("retire"));
  await assert.rejects(
    async () =>
      f.control.managedRouteFrame(
        privateRouteFrame(f, attached, "lookup", { sourceKey: "source" }),
      ),
    (e) => e.code === "authorization_revoked",
  );
});
test("private fork readonly null after rollback cannot restore the rejected dispatch or generic lane", async (t) => {
  const f = fixture(t),
    attached = f.frame("attach"),
    sql = privateRouteSql(t, f);
  f.control.authorityFrame(attached);
  await f.control.managedRouteFrame(privateRouteFrame(f, attached));
  await f.control.managedRouteFrame(privateRouteFrame(f, attached, "enroll"));
  sql.exec(
    "CREATE TRIGGER fail_lookup_rpc BEFORE INSERT ON managed_dispatch_targets BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  const frame = privateRouteFrame(f, attached, "dispatch", currentSource());
  await assert.rejects(
    f.control.managedRouteFrame(frame),
    (e) => e.code === "store_unavailable",
  );
  sql.exec("DROP TRIGGER fail_lookup_rpc");
  assert.equal(
    await f.control.managedRouteFrame(
      privateRouteFrame(f, attached, "lookup", { sourceKey: "source" }),
    ),
    null,
  );
  await assert.rejects(
    f.control.managedRouteFrame({ ...frame, nonce: randomUUID() }),
    (e) => e.code === "store_unavailable",
  );
  assert.equal(sql.prepare("SELECT count(*) n FROM messages").get().n, 0);
});
