// Metadata validation ONLY, not Runtime source/auth/freshness/enroll permission.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerPilotApprovalId } from "../src/managed-owner-pilot-contract.mjs";
import { Store, createProject } from "../src/core.mjs";
const invalid = { code: "MANAGED_ROUTE_INVALID" };
function activation(n = 0) {
  return {
    activationId: "activation-" + n,
    approvalId: "approval-" + n,
    approvalRevision: 1,
    scope: { projectId: "p", channelId: "private:chat-" + n, agentId: "owner" },
    sourceAudience: { externalChatId: "chat-" + n, chatType: "p2p" },
    actorId: "human",
    endpoint: {
      endpointId: "endpoint",
      appId: "app",
      brand: "feishu",
      ownerId: "human",
    },
    targetId: "owner",
    bindingRevision: 0,
    workspaceRealpath: "/synthetic/workspace",
    profileId: "profile",
    profileRevision: 1,
    contractVersion: "contract-v1",
    costApprovalId: "cost-ref",
    state: "activating",
    code: "activation_pending",
    enrollmentId: null,
    sources: [],
  };
}
function source(n = 0, patch = {}) {
  return {
    sourceKey: "original-message-" + n,
    eventId: "event-" + n,
    inputDigest: "a".repeat(64),
    route: "managed",
    state: "pending",
    code: "managed_pending",
    dispatchId: null,
    ...patch,
  };
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "core-managed-route-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json"),
    store = new Store(file);
  await store.load();
  await store.transact((s) =>
    s.projects.push(
      createProject({
        id: "p",
        name: "fake",
        workspacePath: "/synthetic/workspace",
        worktreeId: "w",
        terminalHandle: "t",
        appId: "app",
        ownerId: "human",
      }),
    ),
  );
  return {
    file,
    store,
    async install(records = [activation()]) {
      await store.transact((s) => {
        s.managedRuntimeRoutes = { version: 1, activations: records };
      });
    },
  };
}
const row = (s) => s.managedRuntimeRoutes.activations[0];
async function unchanged(store, fn) {
  const before = store.snapshot();
  await assert.rejects(store.transact(fn), invalid);
  assert.deepEqual(store.snapshot(), before);
}

test("route metadata refuses unknown version before publication", async (t) => {
  const f = await fixture(t);
  await unchanged(f.store, (s) => {
    s.managedRuntimeRoutes = { version: 2, activations: [] };
  });
});
test("route metadata permits absent legacy field and persists exact v1 through restart", async (t) => {
  const f = await fixture(t);
  assert.equal(f.store.snapshot().managedRuntimeRoutes, undefined);
  await f.install();
  const reopened = new Store(f.file);
  await reopened.load();
  assert.deepEqual(reopened.snapshot(), f.store.snapshot());
  assert.deepEqual(
    JSON.parse(await readFile(f.file, "utf8")),
    f.store.snapshot(),
  );
});
test("route metadata new activation cannot start enabled or unknown", async (t) => {
  for (const state of ["enabled", "blocked", "activation_unknown"]) {
    const f = await fixture(t);
    const r = activation();
    r.state = state;
    r.code =
      state === "enabled"
        ? "enabled"
        : state === "blocked"
          ? "closed"
          : "activation_unconfirmed";
    r.enrollmentId = state === "enabled" ? "enrollment" : null;
    await unchanged(f.store, (s) => {
      s.managedRuntimeRoutes = { version: 1, activations: [r] };
    });
  }
});
test("route metadata immutable audience target and approval cannot be retargeted", async (t) => {
  const f = await fixture(t);
  await f.install();
  for (const fn of [
    (r) => r.approvalRevision++,
    (r) => (r.actorId = "other"),
    (r) => (r.targetId = "other"),
    (r) => (r.workspaceRealpath = "/other"),
    (r) => r.profileRevision++,
    (r) => (r.endpoint.appId = "other"),
    (r) => (r.scope.agentId = "other"),
    (r) => (r.costApprovalId = "other"),
    (r) => (r.sourceAudience.externalChatId = "other"),
  ])
    await unchanged(f.store, (s) => fn(row(s)));
});
test("route metadata terminal activation fences cannot revive or rewrite first failure", async (t) => {
  const f = await fixture(t);
  await f.install();
  await f.store.transact((s) => {
    row(s).state = "activation_unknown";
    row(s).code = "activation_unconfirmed";
  });
  for (const state of ["activating", "enabled", "blocked"])
    await unchanged(f.store, (s) => {
      row(s).state = state;
      row(s).code =
        state === "enabled"
          ? "enabled"
          : state === "blocked"
            ? "closed"
            : "activation_pending";
      row(s).enrollmentId = state === "enabled" ? "enrollment" : null;
    });
  await f.store.transact((s) => {
    row(s).enrollmentId = "late-known-enrollment";
  });
  await unchanged(f.store, (s) => {
    row(s).enrollmentId = "different";
  });
  const g = await fixture(t);
  await g.install();
  await g.store.transact((s) => {
    row(s).state = "blocked";
    row(s).code = "activation_nonfresh";
  });
  await unchanged(g.store, (s) => {
    row(s).code = "closed";
  });
});
test("route metadata append-only identity survives deletion recreation and rejects audience/approval reuse", async (t) => {
  const f = await fixture(t);
  await f.install();
  const originalProject = f.store.snapshot().projects[0];
  for (const fn of [
    (s) => delete s.managedRuntimeRoutes,
    (s) => (s.managedRuntimeRoutes.activations = []),
    (s) => (s.managedRuntimeRoutes.activations[0] = activation(2)),
  ])
    await unchanged(f.store, fn);
  await f.store.transact((s) => {
    s.projects = [];
  });
  const reopened = new Store(f.file);
  await reopened.load();
  await reopened.transact((s) => s.projects.push(originalProject));
  assert.equal(reopened.snapshot().managedRuntimeRoutes.activations.length, 1);
  const duplicate = activation(1);
  duplicate.scope.channelId = "private:chat-0";
  duplicate.sourceAudience.externalChatId = "chat-0";
  await unchanged(reopened, (s) =>
    s.managedRuntimeRoutes.activations.push(duplicate),
  );
  const approvalClone = activation(1);
  approvalClone.approvalId = "approval-0";
  await unchanged(reopened, (s) =>
    s.managedRuntimeRoutes.activations.push(approvalClone),
  );
});
test("route metadata only 64 permanent activations and two permanent source intents fit", async (t) => {
  const f = await fixture(t);
  await f.install(Array.from({ length: 64 }, (_, n) => activation(n)));
  await unchanged(f.store, (s) =>
    s.managedRuntimeRoutes.activations.push(activation(64)),
  );
  await f.store.transact((s) => {
    row(s).state = "enabled";
    row(s).code = "enabled";
    row(s).enrollmentId = "enrollment";
    row(s).sources = [source(0), source(1)];
  });
  await unchanged(f.store, (s) => row(s).sources.push(source(2)));
  await unchanged(f.store, (s) => row(s).sources.shift());
  await unchanged(f.store, (s) => row(s).sources.reverse());
});
test("route metadata exact source identity/digest/route and known dispatch remain immutable", async (t) => {
  const f = await fixture(t);
  await f.install();
  await f.store.transact((s) => {
    row(s).state = "enabled";
    row(s).code = "enabled";
    row(s).enrollmentId = "enrollment";
    row(s).sources = [source(0)];
  });
  for (const patch of [
    { sourceKey: "other" },
    { eventId: "other" },
    { inputDigest: "b".repeat(64) },
    { route: "legacy" },
  ])
    await unchanged(f.store, (s) => Object.assign(row(s).sources[0], patch));
  await f.store.transact((s) =>
    Object.assign(row(s).sources[0], {
      state: "unknown",
      code: "managed_unknown",
    }),
  );
  await unchanged(f.store, (s) =>
    Object.assign(row(s).sources[0], {
      state: "pending",
      code: "managed_pending",
    }),
  );
  await f.store.transact((s) =>
    Object.assign(row(s).sources[0], {
      state: "admitted",
      code: "managed_admitted",
      dispatchId: "dispatch",
    }),
  );
  await unchanged(f.store, (s) => {
    row(s).sources[0].dispatchId = "other";
  });
  await unchanged(f.store, (s) =>
    Object.assign(row(s).sources[0], {
      state: "blocked",
      code: "closed",
      dispatchId: null,
    }),
  );
});
test("route metadata activating/retired arrivals are only blocked and legacy facts prohibit enabled", async (t) => {
  const f = await fixture(t);
  await f.install();
  await unchanged(f.store, (s) => row(s).sources.push(source()));
  await f.store.transact((s) =>
    row(s).sources.push(
      source(0, { state: "blocked", code: "activation_pending" }),
    ),
  );
  await unchanged(f.store, (s) =>
    Object.assign(row(s).sources[0], {
      state: "pending",
      code: "managed_pending",
    }),
  );
  const g = await fixture(t);
  await g.install();
  await g.store.transact((s) =>
    row(s).sources.push(
      source(0, {
        route: "legacy",
        state: "admitted",
        code: "legacy_recorded",
      }),
    ),
  );
  await unchanged(g.store, (s) => {
    row(s).state = "enabled";
    row(s).code = "enabled";
    row(s).enrollmentId = "enrollment";
  });
  await g.store.transact((s) => {
    row(s).state = "blocked";
    row(s).code = "activation_nonfresh";
  });
  await g.store.transact((s) =>
    row(s).sources.push(source(1, { state: "blocked", code: "closed" })),
  );
});
test("route metadata known receipts may settle after close without reopening admission", async (t) => {
  const f = await fixture(t);
  await f.install();
  await f.store.transact((s) => {
    row(s).state = "enabled";
    row(s).code = "enabled";
    row(s).enrollmentId = "enrollment";
    row(s).sources = [source()];
  });
  await f.store.transact((s) => {
    row(s).state = "blocked";
    row(s).code = "closed";
    row(s).sources[0].state = "unknown";
    row(s).sources[0].code = "managed_unknown";
  });
  await f.store.transact((s) =>
    Object.assign(row(s).sources[0], {
      state: "admitted",
      code: "managed_admitted",
      dispatchId: "late-known-dispatch",
    }),
  );
  assert.equal(row(f.store.snapshot()).state, "blocked");
  await unchanged(f.store, (s) => row(s).sources.push(source(1)));
});
test("route metadata strict schema rejects unknown fields malformed IDs and impossible receipts", async (t) => {
  const f = await fixture(t);
  const patches = [
    (r) => (r.authReady = true),
    (r) => (r.approvalRevision = 0),
    (r) => (r.endpoint.brand = "lark"),
    (r) => (r.actorId = "foreign"),
    (r) => (r.workspaceRealpath = "relative"),
    (r) => (r.scope.channelId = "private:fake-suffix"),
    (r) => (r.activationId = "x".repeat(513)),
    (r) => (r.activationId = "bad\0id"),
    (r) => (r.enrollmentId = "early"),
    (r) =>
      (r.sources = [
        source(0, {
          state: "admitted",
          code: "managed_admitted",
          dispatchId: "invented",
        }),
      ]),
  ];
  for (const change of patches) {
    const r = activation();
    change(r);
    await unchanged(f.store, (s) => {
      s.managedRuntimeRoutes = { version: 1, activations: [r] };
    });
  }
});
test("route metadata malformed persisted envelope is rejected on load", async (t) => {
  const f = await fixture(t);
  const state = f.store.snapshot();
  state.managedRuntimeRoutes = {
    version: 1,
    activations: [],
    permission: true,
  };
  await writeFile(f.file, JSON.stringify(state));
  await assert.rejects(new Store(f.file).load(), invalid);
});

test("route metadata workspace and source controls reject while original source whitespace stays exact", async (t) => {
  const f = await fixture(t);
  const r = activation();
  r.workspaceRealpath = "/synthetic/workspace\n";
  await unchanged(f.store, (s) => {
    s.managedRuntimeRoutes = { version: 1, activations: [r] };
  });
  await f.install();
  await f.store.transact((s) => {
    row(s).state = "enabled";
    row(s).code = "enabled";
    row(s).enrollmentId = "enrollment";
  });
  await unchanged(f.store, (s) =>
    row(s).sources.push(source(0, { sourceKey: "bad\u0001id" })),
  );
  await f.store.transact((s) =>
    row(s).sources.push(source(0, { sourceKey: " original message id " })),
  );
  assert.equal(
    row(f.store.snapshot()).sources[0].sourceKey,
    " original message id ",
  );
});
test("route metadata one MiB encoded cap accounts JSON escaping without truncation", async (t) => {
  const fill = "\\".repeat(512);
  const large = (n) => {
    const r = activation(n);
    for (const k of [
      "actorId",
      "targetId",
      "profileId",
      "contractVersion",
      "costApprovalId",
    ])
      r[k] = fill;
    r.activationId = String(n) + fill.slice(String(n).length);
    r.approvalId = "a" + String(n) + fill.slice(String(n).length + 1);
    r.sourceAudience.externalChatId =
      String(n) + fill.slice(String(n).length + 12);
    r.scope.channelId = "private:" + r.sourceAudience.externalChatId;
    r.scope.agentId = fill;
    r.endpoint = {
      endpointId: fill,
      appId: fill,
      brand: "feishu",
      ownerId: fill,
    };
    r.workspaceRealpath = "/" + "w".repeat(4095);
    r.sources = [
      source(0, {
        sourceKey: "0" + fill.slice(1),
        eventId: fill,
        state: "blocked",
        code: "activation_pending",
      }),
      source(1, {
        sourceKey: "1" + fill.slice(1),
        eventId: fill,
        state: "blocked",
        code: "activation_pending",
      }),
    ];
    return r;
  };
  const f = await fixture(t);
  await f.install(Array.from({ length: 32 }, (_, n) => large(n)));
  await unchanged(f.store, (s) =>
    s.managedRuntimeRoutes.activations.push(
      ...Array.from({ length: 32 }, (_, n) => large(n + 32)),
    ),
  );
});

test("route metadata persisted impossible pending source and object state refuse with fixed error", async (t) => {
  for (const change of [
    (r) => (r.sources = [source()]),
    (r) => (r.state = { toString: null }),
  ]) {
    const f = await fixture(t),
      r = activation();
    change(r);
    const state = f.store.snapshot();
    state.managedRuntimeRoutes = { version: 1, activations: [r] };
    await writeFile(f.file, JSON.stringify(state));
    await assert.rejects(new Store(f.file).load(), invalid);
  }
});

test("input-limit notice is a bounded original source fact with a one-way attempt and receipt", async (t) => {
  const f = await fixture(t);
  await f.install();
  await f.store.transact((s) =>
    Object.assign(row(s), {
      state: "enabled",
      code: "enabled",
      enrollmentId: "enrolled",
    }),
  );
  const inputLimitNotice = {
    id: "01abc234-1111-4222-8333-222222222222",
    activationId: "activation-0",
    sourceKey: "original-message-0",
    inputDigest: "a".repeat(64),
    state: "queued",
    externalMessageId: null,
  };
  const rejected = source(0, { state: "blocked", code: "input_limit" });
  await unchanged(f.store, (s) => {
    row(s).sources.push(source());
    s.managedInputLimitNotices = [inputLimitNotice];
  });
  await unchanged(f.store, (s) => {
    row(s).sources.push(rejected);
    s.managedInputLimitNotices = [{ ...inputLimitNotice, state: "sending" }];
  });
  await f.store.transact((s) => {
    row(s).sources.push(rejected);
    s.managedInputLimitNotices = [inputLimitNotice];
  });
  await unchanged(f.store, (s) => {
    delete s.managedInputLimitNotices;
  });
  const notice = (s) => s.managedInputLimitNotices[0];
  await f.store.transact((s) => {
    notice(s).state = "sending";
  });
  await f.store.transact((s) => {
    notice(s).state = "uncertain";
  });
  await unchanged(f.store, (s) => {
    notice(s).state = "sending";
  });
  await unchanged(f.store, (s) => {
    notice(s).state = "sent";
  });
  await f.store.transact((s) =>
    Object.assign(notice(s), {
      state: "sent",
      externalMessageId: "late-original-receipt",
    }),
  );
  await unchanged(f.store, (s) => {
    notice(s).externalMessageId = "different-receipt";
  });
});

test("the reviewed owner approval keeps its first physical ledger binding after restart", async (t) => {
  const f = await fixture(t);
  const anchor = { projectId: "p", chatId: "dm", approvalId: ownerPilotApprovalId,
    bindingRevision: 1, appId: "app", ownerId: "human", ledgerFileId: "a".repeat(64) };
  await f.store.transact((s) => { s.ownerPilotLedger = anchor; });
  const reopened = new Store(f.file);
  await reopened.load();
  for (const patch of [{ approvalId: "new" }, { chatId: "another" }, { ledgerFileId: "b".repeat(64) }])
    await assert.rejects(reopened.transact((s) => Object.assign(s.ownerPilotLedger, patch)));
  await assert.rejects(reopened.transact((s) => { delete s.ownerPilotLedger; }));
  assert.deepEqual(reopened.snapshot().ownerPilotLedger, anchor);
  assert.equal(reopened.snapshot().managedRuntimeRoutes, undefined);
});
