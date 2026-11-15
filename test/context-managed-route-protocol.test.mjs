// Pure fixed fork data validation, never a permission/source/credential proof.
import test from "node:test";
import assert from "node:assert/strict";
import * as protocol from "../src/context-protocol.mjs";
const binding = {
  approvalId: "approval",
  approvalRevision: 7,
  authorizationVersion: 3,
  scope: { projectId: "p", channelId: "private:chat", agentId: "owner" },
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
  workspaceRealpath: "/synthetic/workspace",
  profileId: "profile",
  profileRevision: 1,
  contractVersion: "contract",
  costApprovalId: "cost",
};
const frame = (action = "inspect") => ({
  channel: "managed-route-v1",
  version: 1,
  bootId: "boot",
  nonce: "nonce",
  action,
  activationId: "activation",
  attachmentId: "attachment",
  binding: structuredClone(binding),
  input:
    action === "dispatch"
      ? {
          sourceKey: " exact source ",
          body: " exact current input ",
          references: [],
        }
      : null,
});
const snapshot = {
  version: 1,
  scope: binding.scope,
  workspacePath: "/synthetic/workspace",
  counts: {
    messages: 0,
    tasks: 0,
    dispatches: 0,
    enrollments: 0,
    sessions: 0,
    launches: 0,
    reservations: 0,
    processes: 0,
  },
  channel: { kind: "private", main_agent: "owner" },
  dataVersion: 1,
  totalChanges: 2,
  sourceMaxSeq: 0,
};
const reply = (action = "inspect") => {
  const f = frame(action);
  delete f.binding;
  delete f.input;
  return {
    ...f,
    result:
      action === "inspect"
        ? { snapshot: structuredClone(snapshot) }
        : action === "enroll"
          ? {
              enrollmentId: "enrollment",
              conversationId: "conversation",
              state: "enabled",
            }
          : {
              dispatchId: "dispatch",
              messageId: "message",
              taskId: "task",
              state: "admitted",
            },
  };
};
const rejected = (fn) =>
  assert.throws(fn, (e) => e.code === "context_control_failed");
test("private route frames have one strict versioned fork-only contract and preserve exact current source bytes", () => {
  assert.equal(typeof protocol.validateManagedRouteFrame, "function");
  for (const action of ["inspect", "enroll", "dispatch"])
    assert.equal(protocol.validateManagedRouteFrame(frame(action)), undefined);
  const input = frame("dispatch").input;
  assert.equal(input.body, " exact current input ");
  assert.equal(input.sourceKey, " exact source ");
  for (const action of [
    "managedRoute",
    "managedInspect",
    "managedEnrollFresh",
    "managedDispatchPilot",
  ])
    rejected(() => protocol.validateControl(action, {}));
});
test("private route validator rejects unknown actions roots binding fields and payload overrides", () => {
  for (const patch of [
    { version: 2 },
    { channel: "other" },
    { action: "execute" },
    { nonce: "bad nonce" },
    { extra: "secret" },
    { input: {} },
    { attachmentId: "" },
  ])
    rejected(() =>
      protocol.validateManagedRouteFrame({ ...frame(), ...patch }),
    );
  for (const patch of [
    { actorId: "foreign" },
    { sendTarget: {} },
    { enrollmentId: "arbitrary" },
    { references: [{}] },
    { body: "" },
    { sourceKey: null },
  ]) {
    const f = frame("dispatch");
    f.input = { ...f.input, ...patch };
    rejected(() => protocol.validateManagedRouteFrame(f));
  }
  const f = frame();
  f.binding.endpoint.extra = "unknown";
  rejected(() => protocol.validateManagedRouteFrame(f));
});
test("private route descriptors never run getters and malformed arrays and byte inflation fail closed", () => {
  let getters = 0;
  const f = frame("dispatch");
  Object.defineProperty(f.input, "body", {
    enumerable: true,
    get() {
      getters++;
      throw Error("PRIVATE");
    },
  });
  rejected(() => protocol.validateManagedRouteFrame(f));
  assert.equal(getters, 0);
  const sparse = frame("dispatch");
  sparse.input.references = new Array(1);
  sparse.input.references["4294967295"] = null;
  rejected(() => protocol.validateManagedRouteFrame(sparse));
  const many = frame("dispatch");
  many.input.references = Array(33).fill({
    messageId: "m",
    version: 1,
    authorizationId: "a",
    authorizationVersion: 1,
  });
  rejected(() => protocol.validateManagedRouteFrame(many));
  const large = frame("dispatch");
  large.input.body = "x".repeat(200001);
  rejected(() => protocol.validateManagedRouteFrame(large));
  const inflated = frame("dispatch");
  inflated.input.body = "\u0001".repeat(200000);
  assert.equal(protocol.validateManagedRouteFrame(inflated), undefined);
});
test("private route replies validate fixed facts not readiness credentials or copied proofs", () => {
  assert.equal(typeof protocol.validateManagedRouteReply, "function");
  for (const action of ["inspect", "enroll", "dispatch"])
    assert.equal(protocol.validateManagedRouteReply(reply(action)), undefined);
  for (const patch of [
    { phase: "ready" },
    { proof: {} },
    { authReady: true },
    { extra: "secret" },
  ])
    rejected(() =>
      protocol.validateManagedRouteReply({ ...reply(), ...patch }),
    );
  const bad = reply();
  bad.result.snapshot.counts.extra = 0;
  rejected(() => protocol.validateManagedRouteReply(bad));
  const unknown = reply();
  unknown.result.snapshot.counts.tasks = -1;
  rejected(() => protocol.validateManagedRouteReply(unknown));
  const result = reply("dispatch");
  result.result.state = "completed";
  rejected(() => protocol.validateManagedRouteReply(result));
});
test("private route errors contain only fixed code/outcome and cannot carry raw prose or both result and error", () => {
  const r = reply("enroll");
  delete r.result;
  r.error = { code: "activation_unconfirmed", outcome: "outcome_unknown" };
  assert.equal(protocol.validateManagedRouteReply(r), undefined);
  for (const patch of [{ code: "PRIVATE" }, { message: "PRIVATE" }])
    rejected(() =>
      protocol.validateManagedRouteReply({
        ...r,
        error: { ...r.error, ...patch },
      }),
    );
  rejected(() => protocol.validateManagedRouteReply({ ...r, result: {} }));
  for (const code of [
    "activation_claimed",
    "activation_unconfirmed",
    "activation_nonfresh",
    "dispatch_budget",
  ])
    assert.equal(protocol.publicControlError({ code }).code, code);
});
test("private route lookup is a fourth readonly source-only operation with null or three ID facts", () => {
  const f = frame();
  f.action = "lookup";
  f.input = { sourceKey: "source" };
  assert.equal(protocol.validateManagedRouteFrame(f), undefined);
  const r = reply("dispatch");
  r.action = "lookup";
  r.result = null;
  assert.equal(protocol.validateManagedRouteReply(r), undefined);
  r.result = { dispatchId: "d", messageId: "m", taskId: "t" };
  assert.equal(protocol.validateManagedRouteReply(r), undefined);
  rejected(() =>
    protocol.validateManagedRouteReply({
      ...r,
      result: { ...r.result, state: "admitted" },
    }),
  );
  rejected(() =>
    protocol.validateManagedRouteFrame({
      ...f,
      input: { sourceKey: "source", dispatchId: "caller-proof" },
    }),
  );
  rejected(() => protocol.validateControl("lookupPilotDispatch", {}));
});
