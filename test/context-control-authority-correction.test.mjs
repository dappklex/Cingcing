// Real temporary SQLite, private synthetic grant producer; no HTTP/auth/model.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
    managedOptions: { policy: { check() {} } },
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
