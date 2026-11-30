import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";
import { until } from "./fixtures/isolated-feishu-adapter.mjs";

test("a staged SDK handler waits for the parent's exact ingress acknowledgement", async (t) => {
  const gate = new Int32Array(new SharedArrayBuffer(64));
  const worker = new Worker(new URL("./fixtures/isolated-feishu-adapter.mjs", import.meta.url), {
    workerData: { scenario: "normal", gate: gate.buffer, countEventResponses: true },
  });
  t.after(() => worker.terminate());
  const context = { v: 2, runId: "fixture", instanceId: "instance", generation: 35 };
  const send = (type, payload) => worker.postMessage(JSON.stringify({ ...context, type, payload }));
  const events = [];
  let releaseObserved = false;
  worker.on("message", (json) => {
    const frame = JSON.parse(json);
    if (frame.type === "health") {
      send("ack", { seq: frame.seq });
      if (frame.payload.requestId === "after-release") releaseObserved = true;
    }
    if (frame.type === "canonical-event") events.push(frame);
  });
  send("start", { appId: "app", appSecret: "fixture-secret", botId: "bot", holdIngressAck: true });
  await until(() => Atomics.load(gate, 10) === 1, "SDK started in hold mode");
  for (let index = 1; index <= 2; index++) {
    Atomics.store(gate, 0, index);
    Atomics.notify(gate, 0);
    await until(() => events.length === index);
    assert.equal(Atomics.load(gate, 9), index - 1);
    send("ack", { seq: events[index - 1].seq });
    await until(() => Atomics.load(gate, 9) === index, "SDK handler completed");
    if (index === 1) {
      send("release-ingress-ack", {});
      send("refresh", { requestId: "after-release" });
      await until(() => releaseObserved);
    }
  }
});

test("the candidate holds backlog and records new Feishu sources until explicit admission", async (t) => {
  const gate = new Int32Array(new SharedArrayBuffer(64));
  const raw = {
    event_id: "warmup-event",
    sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
    message: {
      message_id: "warmup-message", chat_id: "FAKE-ORIGINAL", chat_type: "p2p",
      message_type: "text", content: '{"text":"synthetic during maintenance"}',
    },
  };
  const f = await fixture(t, {
    wsFixture: () => ({ gate: gate.buffer, rawSteps: [raw, raw], countEventResponses: true }),
  });
  const store = await f.seed();
  await store.transact((state) => {
    const prior = state.deliveries[0];
    state.deliveries.push(
      { ...prior, id: "queued-original", kind: "message", status: "queued" },
      { ...prior, id: "unresolved-original", kind: "message", status: "sending" },
    );
    state.messages.push({
      id: "queued-outbound",
      projectId: "p",
      kind: "message",
      direction: "outbound",
      status: "queued",
      purpose: "reply",
      urgency: "urgent",
      ownerId: "FAKE-OWNER",
      text: "synthetic retained reply",
      createdAt: 1,
    });
  });
  let confirmed = false, confirms = 0;
  f.config.confirmCandidateAdmission = (state, live) => {
    if (!confirmed) throw Error("candidate_identity_changed");
    assert.equal(live.projects[0].componentHealth.transport.state, "connected");
    assert.equal(state.projects[0].connectionStatus, "connected");
    confirms++;
  };
  const instance = await f.start().ready;
  await instance.recovery;
  const snapshot = () => f.handlers.get("snapshot")();
  const persisted = async () => JSON.parse(await readFile(join(f.domain.actualRoot, "state.json")));
  assert.equal((await snapshot()).candidateAdmission.state, "pending");
  assert.equal(f.counts.models, 0);
  assert.equal(f.counts.sends, 0);
  await assert.rejects(f.handlers.get("check")(), /candidate_admission_pending/);
  const repair = { id: "p", appId: "FAKE-APP", generation: 1 };
  await assert.rejects(f.handlers.get("repair-transport")(repair), /candidate_admission_pending/);
  await assert.rejects(instance.runtime.repairTransport("p", {
    appId: repair.appId, generation: repair.generation,
  }), /candidate_admission_pending/);
  await assert.rejects(f.handlers.get("admit-candidate")(), /candidate_identity_changed/);
  const refused = await fetch(instance.runtime.endpoint + "/v1/action", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + "b".repeat(64) },
    body: JSON.stringify({ projectId: "p" }),
  });
  assert.equal(refused.status, 503);
  assert.equal((await refused.json()).error, "candidate_admission_pending");

  for (const index of [1, 2]) {
    Atomics.store(gate, 0, index);
    Atomics.notify(gate, 0);
    const deadline = Date.now() + 6000;
    while (Atomics.load(gate, 4) < index || Atomics.load(gate, 9) < index) {
      assert(Date.now() < deadline, "the real worker acknowledged the persisted observation");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(Atomics.load(gate, 9), index);
  }
  const before = await persisted();
  assert.equal(before.deliveries.find(({ id }) => id === "queued-original").status, "queued");
  assert.equal(before.deliveries.find(({ id }) => id === "unresolved-original").status, "uncertain");
  assert.equal(before.messages.find(({ id }) => id === "queued-outbound").status, "queued");
  const seen = before.messages.filter(({ direction, source }) =>
    direction === "inbound" && source?.messageId === "warmup-message");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].projectId, "p");
  assert.equal(seen[0].source.messageId, "warmup-message");
  assert.equal(seen[0].source.actorId, "FAKE-OWNER");
  assert.equal(f.counts.models, 0);
  assert.equal(f.counts.sends, 0);

  confirmed = true;
  await f.handlers.get("admit-candidate")();
  await f.handlers.get("admit-candidate")();
  await until(() => f.counts.models === 2 && f.counts.sends === 1, "opened backlog resumed once");
  assert.equal(confirms, 1);
  assert.equal((await snapshot()).candidateAdmission.state, "open");
  assert.equal(f.counts.models, 2);
  assert.equal(f.counts.sends, 1);
  await f.handle.close();
  const stopped = await persisted();
  assert.deepEqual(stopped.messages.find(({ id }) => id === seen[0].id), seen[0]);
  assert.equal(stopped.deliveries.find(({ id }) => id === "unresolved-original").status, "uncertain");
  assert.equal(stopped.messages.find(({ id }) => id === "queued-outbound").status, "sent");
});
