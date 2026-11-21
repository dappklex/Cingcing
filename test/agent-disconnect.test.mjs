import test from "node:test";
import assert from "node:assert/strict";
import { inspectWorkerIncident } from "../src/agent-disconnect.mjs";

const id = "ctx_example",
  run = "run_example",
  task = "task_example",
  session = "original-session",
  handle = "structworker_original";
function setup() {
  const dispatch = {
    id,
    runId: run,
    taskId: task,
    processIncarnation: "structured:" + session,
    assigneePaneKey: "structured-agent-session-" + session + ":leaf",
    assigneeHandle: handle,
  };
  const projection = {
    host: { kind: "local", id: "local" },
    dispatchId: id,
    taskId: task,
    runId: run,
    workspace: { id: "wt" },
    stage: { detail: "input_accepted", activity: "working" },
    liveness: { verdict: "live" },
  };
  const view = {
    dispatch,
    worker: { dispatchId: id, worktreeId: "wt" },
    projection,
  };
  const messages = [];
  return {
    view,
    messages,
    async inspect(options = {}) {
      const calls = [];
      const result = await inspectWorkerIncident(
        {
          async call(args) {
            calls.push(args);
            return args[1] === "worker-show" ? view : { messages };
          },
        },
        id,
        options,
      );
      assert.deepEqual(calls, [
        ["orchestration", "worker-show", "--dispatch", id, "--full"],
        [
          "orchestration",
          "inbox",
          "--terminal",
          "run:" + run,
          "--limit",
          "500",
          "--full",
        ],
        ...(options.requestMessageId
          ? [
              [
                "orchestration",
                "inbox",
                "--terminal",
                "dispatch:" + id,
                "--limit",
                "64",
                "--full",
              ],
            ]
          : []),
      ]);
      return result;
    },
  };
}
function mail(sequence, type, fields = {}, patch = {}) {
  return {
    id: (type === "escalation" ? "msg_chaterr_" : "msg_") + sequence,
    sequence,
    run_id: run,
    type,
    from_handle: handle,
    to_handle: "run:" + run,
    sender_pane_key: null,
    payload: JSON.stringify({ dispatchId: id, taskId: task, ...fields }),
    ...patch,
  };
}
const failed = (n, requestId) =>
  mail(n, "escalation", {
    handle,
    sessionId: session,
    turnOutcome: "failure",
    failureKind: "providerResponseFailed",
    requestId,
  });
const done = (n) =>
  mail(
    n,
    "worker_done",
    { outcome: "succeeded" },
    { sender_pane_key: "structured-agent-session-" + session + ":leaf" },
  );
function settle(f) {
  f.view.dispatch.status = "completed";
  Object.assign(f.view.projection, { outcome: "succeeded" });
  Object.assign(f.view.projection.stage, { detail: "settled" });
}

test("working or waiting for review with no failure never requests continuation", async () => {
  const f = setup();
  for (const activity of ["waiting", "working", "idle"]) {
    f.view.projection.stage.activity = activity;
    const r = await f.inspect();
    assert.equal(r.status, "no_failure_observed");
    assert.deepEqual(r.notices, []);
  }
});
test("original provider error coalesces duplicate mail and queue proves only mail", async () => {
  const f = setup();
  f.messages.push(
    failed(22, "turn-A"),
    failed(20, "turn-A"),
    mail(
      21,
      "status",
      {},
      { to_handle: "dispatch:" + id, from_handle: "parent" },
    ),
  );
  const r = await f.inspect({ requestMessageId: "msg_21" });
  assert.equal(r.status, "provider_response_failed");
  assert.equal(r.request, "mail_recorded");
  assert.equal(r.notices.length, 1);
  assert.equal(r.notices[0].messageId, "msg_chaterr_20");
  assert.deepEqual((await f.inspect({ after: r.cursor })).notices, []);
  f.messages.push(failed(23, "turn-B"));
  assert.equal((await f.inspect({ after: r.cursor })).notices.length, 1);
});
test("only later exact worker_done plus settled original projection confirms the original task", async () => {
  const f = setup();
  f.messages.push(failed(20, "turn-A"), done(19), {
    ...done(21),
    sender_pane_key: "other",
  });
  settle(f);
  assert.equal((await f.inspect()).status, "provider_response_failed");
  f.messages.push(done(22));
  assert.equal((await f.inspect()).status, "original_task_completed");
  f.view.projection.stage.detail = "input_accepted";
  assert.equal((await f.inspect()).status, "provider_response_failed");
});
test("foreign failures, malformed payload and prose do not become evidence", async () => {
  const f = setup();
  f.messages.push(
    { ...failed(2, "x"), payload: "broken" },
    mail(3, "escalation", {
      failureKind: "providerResponseFailed",
      sessionId: "other",
    }),
    { ...failed(4, "x"), body: "providerResponseFailed", run_id: "other" },
  );
  assert.equal((await f.inspect()).status, "no_failure_observed");
  f.view.worker.worktreeId = "other";
  await assert.rejects(f.inspect(), /identity/);
});
test("unverifiable, host read failure and exited project distinct monitoring states", async () => {
  const f = setup();
  f.view.projection.liveness.verdict = "unverifiable";
  assert.equal((await f.inspect()).status, "liveness_unverified");
  f.view.projection.liveness.verdict = "exited";
  assert.equal((await f.inspect()).status, "worker_exited");
  await assert.rejects(
    inspectWorkerIncident(
      {
        call() {
          throw Error("private stderr");
        },
      },
      id,
    ),
    /^Error: worker observation unavailable$/,
  );
});
test("settled audit keeps provenance of the historical failure and worker receipt without echoing raw text", async () => {
  const f = setup();
  f.messages.push(
    failed(7, "private-turn-request"),
    failed(8, "private-turn-request"),
    done(9),
  );
  settle(f);
  const r = await f.inspect();
  assert.equal(r.providerFailureCount, 1);
  assert.equal(r.lastFailureMessageId, "msg_chaterr_8");
  assert.equal(r.completionMessageId, "msg_9");
  assert.deepEqual(r.notices, []);
  assert.ok(!JSON.stringify(r).includes("private-turn-request"));
});
test("bounded mailbox, remote host and a different session cursor cannot certify recovery", async () => {
  const f = setup();
  delete f.view.projection.host;
  await assert.rejects(f.inspect(), /identity/);
  const g = setup();
  const initial = await g.inspect();
  g.view.dispatch.assigneePaneKey += "new";
  await assert.rejects(g.inspect({ after: initial.cursor }), /cursor/);
  g.messages.push(...Array(500).fill({}));
  g.view.projection.stage.detail = "settled";
  const r = await g.inspect();
  assert.equal(r.windowFull, true);
  assert.equal(r.status, "settlement_unverified");
});
test("plain escalation from an agent does not impersonate the structured provider failure", async () => {
  const f = setup();
  const real = failed(4, "request");
  f.messages.push({
    ...real,
    id: "msg_ordinary",
    sender_pane_key: f.view.dispatch.assigneePaneKey,
  });
  assert.equal((await f.inspect()).status, "no_failure_observed");
});
test("sticky cursor bounds repeated warnings even when the mailbox rolls past the original failure", async () => {
  const f = setup();
  for (let n = 1; n <= 65; n++) f.messages.push(failed(n, "request" + n));
  const r = await f.inspect();
  assert.equal(r.notices.length, 64);
  assert.ok(r.noticeLimit);
  f.messages.length = 0;
  const next = await f.inspect({ after: r.cursor });
  assert.equal(next.status, "previous_failure_unresolved");
  assert.deepEqual(next.notices, []);
});
