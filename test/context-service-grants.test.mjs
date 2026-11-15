// Actual grant producer with a stubbed HTTP server: no socket/network traffic.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationStore } from "../src/conversation-store.mjs";
import {
  createContextService,
  snapshotContextServiceGrants,
  bindContextServiceScope,
} from "../src/context-service.mjs";
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "context-grant-producer-")),
    store = new ConversationStore(join(dir, "db"));
  const scope = { projectId: "p", channelId: "managed", agentId: "owner" },
    legacy = { ...scope, channelId: "legacy" };
  store.registerAgent({ projectId: "p", agentId: "owner" });
  for (const s of [scope, legacy])
    store.registerChannel({ ...s, kind: "private", mainAgentId: "owner" });
  let sockets = 0,
    now = 0,
    clockCalls = 0,
    onClock = () => {};
  t.mock.method(http, "createServer", () => {
    sockets++;
    const server = new EventEmitter();
    server.listen = (_port, _host, cb) => {
      cb();
    };
    server.address = () => ({ port: 1 });
    server.close = (cb) => cb();
    server.closeAllConnections = () => {};
    return server;
  });
  syncBuiltinESMExports();
  let service;
  try {
    service = await createContextService({
      store,
      clock() {
        clockCalls++;
        onClock();
        return now;
      },
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(sockets, 1);
  t.after(async () => {
    await service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    service,
    scope,
    legacy,
    store,
    get clockCalls() {
      return clockCalls;
    },
    setClock(value) {
      now = value;
    },
    setOnClock(fn) {
      onClock = fn;
    },
  };
}

test("exact passive inventory includes retained expired grants without clock/Store reads or public method", async (t) => {
  const f = await fixture(t),
    token = f.service.grant(f.scope, { ttlMs: 1 });
  f.setClock(5000);
  const before = f.clockCalls;
  const read = f.store.conversation;
  f.store.conversation = () => {
    throw Error("must not read");
  };
  const inventory = snapshotContextServiceGrants({
    service: f.service,
    scope: f.scope,
  });
  f.store.conversation = read;
  assert.equal(f.clockCalls, before);
  assert.equal(inventory.length, 1);
  assert.equal(inventory[0].token, token);
  assert.ok(
    Object.isFrozen(inventory) &&
      Object.isFrozen(inventory[0]) &&
      Object.isFrozen(inventory[0].scope),
  );
  assert.equal(Object.hasOwn(f.service, "inventory"), false);
  assert.equal(Object.hasOwn(f.service, "bindContextServiceScope"), false);
});

test("producer binding fences ordinary/raw/preexisting/peer grants and preserves other scopes", async (t) => {
  const f = await fixture(t),
    a = f.service.grant(f.scope),
    peer = f.service.grant({ ...f.scope, canReadPeers: true }),
    legacy = f.service.grant(f.legacy);
  const lease = bindContextServiceScope({ service: f.service, scope: f.scope });
  assert.equal(lease.inventory.length, 2);
  const b = f.service.grant(f.scope);
  assert.equal(lease.fence(), undefined);
  assert.equal(lease.fence(), undefined);
  assert.equal(
    snapshotContextServiceGrants({ service: f.service, scope: f.scope }).length,
    0,
  );
  assert.throws(() => f.service.grant(f.scope), {
    code: "authorization_revoked",
  });
  assert.equal(
    snapshotContextServiceGrants({ service: f.service, scope: f.legacy })[0]
      .token,
    legacy,
  );
  assert.ok(f.service.grant(f.legacy));
  assert.ok(a && b && peer);
});

test("clock reentry cannot publish a raw token after the source fence", async (t) => {
  const f = await fixture(t),
    lease = bindContextServiceScope({ service: f.service, scope: f.scope });
  let armed = true;
  f.setOnClock(() => {
    if (armed) {
      armed = false;
      lease.fence();
    }
  });
  assert.throws(() => f.service.grant(f.scope), {
    code: "authorization_revoked",
  });
  assert.equal(
    snapshotContextServiceGrants({ service: f.service, scope: f.scope }).length,
    0,
  );
});

test("Store validation reentry cannot publish a raw token after the source fence", async (t) => {
  const f = await fixture(t),
    lease = bindContextServiceScope({ service: f.service, scope: f.scope }),
    read = f.store.conversation.bind(f.store);
  f.store.conversation = (s) => {
    lease.fence();
    return read(s);
  };
  assert.throws(() => f.service.grant(f.scope), {
    code: "authorization_revoked",
  });
  assert.equal(
    snapshotContextServiceGrants({ service: f.service, scope: f.scope }).length,
    0,
  );
});

test("inventory refuses copied/foreign service, accessor and proxy without running their callbacks", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  assert.throws(() =>
    snapshotContextServiceGrants({ service: { ...f.service }, scope: f.scope }),
  );
  const input = Object.defineProperty({ scope: f.scope }, "service", {
    enumerable: true,
    get() {
      calls++;
      return f.service;
    },
  });
  assert.throws(() => snapshotContextServiceGrants(input));
  const proxy = new Proxy(f.scope, {
    getPrototypeOf() {
      calls++;
      throw Error("trap");
    },
  });
  assert.throws(() =>
    snapshotContextServiceGrants({ service: f.service, scope: proxy }),
  );
  assert.equal(calls, 0);
  assert.throws(() =>
    bindContextServiceScope({
      service: f.service,
      scope: { ...f.scope, token: "not-an-input" },
    }),
  );
});

test("64 exact managed bindings then +1 refusal never resets retired scope or limits legacy scopes", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 64; i++)
    bindContextServiceScope({
      service: f.service,
      scope: { ...f.scope, channelId: "binding-" + i },
    });
  assert.throws(() =>
    bindContextServiceScope({ service: f.service, scope: f.scope }),
  );
  assert.ok(f.service.grant(f.legacy));
});

test("closed producer refuses inventory and issuance without clock-driven cleanup assumptions", async (t) => {
  const f = await fixture(t);
  await f.service.close();
  const calls = f.clockCalls;
  assert.throws(() =>
    snapshotContextServiceGrants({ service: f.service, scope: f.scope }),
  );
  assert.throws(() => f.service.grant(f.scope));
  assert.equal(f.clockCalls, calls);
});

test("raw grant captures exact scope before option accessors can redirect a retired-scope call", async (t) => {
  const f = await fixture(t),
    lease = bindContextServiceScope({ service: f.service, scope: f.scope });
  lease.fence();
  let calls = 0;
  const scope = { ...f.scope };
  const options = Object.defineProperty({}, "ttlMs", {
    enumerable: true,
    get() {
      calls++;
      scope.channelId = "legacy";
      return 100;
    },
  });
  assert.throws(() => f.service.grant(scope, options), {
    code: "authorization_revoked",
  });
  assert.equal(calls, 0);
  assert.equal(
    snapshotContextServiceGrants({ service: f.service, scope: f.legacy })
      .length,
    0,
  );
});
