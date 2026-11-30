// Explicit local qualification entry point; never opens the desktop runtime.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseFeishuInbound } from "../../src/feishu-inbound.mjs";
import { FeishuRestClient } from "../../src/feishu-rest.mjs";
import { ConversationStore } from "../../src/conversation-store.mjs";
import { createContextService } from "../../src/context-service.mjs";
import { localModel } from "./model.mjs";
import { openSession } from "./session.mjs";

assert.match(
  execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 5000 }),
  /^2\.1\.81 /,
);
const cwd = await mkdtemp(join(process.cwd(), ".claude-qualification-"));
const db = new ConversationStore(join(cwd, "state.sqlite"));
const scope = { projectId: "p", channelId: "group", agentId: "child" };
const options = { runtimeOwner: "fixture" };
const admin = db.managedExecutorState(options),
  ledger = db.ownedSessions(options),
  out = db.managedOutboundState(options);
const sessionId = randomUUID(),
  word = "CC-" + randomUUID(),
  contract =
    "Retain the owner's synthetic word. Use only the authorized context tools.";
const trace = [],
  captures = [];
let service, model, session;
try {
  for (const projectId of ["p", "q"]) {
    for (const agentId of ["main", "child"])
      db.registerAgent({ projectId, agentId });
    db.registerChannel({
      projectId,
      channelId: "group",
      mainAgentId: "main",
      kind: "group",
    });
  }
  const excluded = [];
  for (const projectId of ["q", "p"]) {
    excluded.push(
      db.append(
        { ...scope, projectId, agentId: "main" },
        {
          sourceKey: "foreign",
          targetAgentId: "main",
          actorId: "other",
          body: "excluded-private-data",
        },
      ).messageId,
    );
  }
  const sendTarget = {
    approvalId: "local",
    approvalRevision: 1,
    appId: "fixture",
    brand: "feishu",
    externalChatId: "group",
    chatType: "group",
    targetId: "test",
    bindingRevision: 0,
  };
  const e = admin.enroll({
    scope,
    approvalId: "local",
    authorizationVersion: 1,
    workspacePath: cwd,
    providerProfileId: "claude-loopback",
  });
  admin.reserveLaunch({
    enrollmentId: e.enrollmentId,
    launchId: "local-launch",
  });
  service = await createContextService({ store: db });
  const token = service.grant({ ...scope, canReadPeers: false });
  const input1 = "Remember this synthetic word " + word;
  const input2 = "Return the remembered word.";
  const tool = (name, input) => ({
    type: "tool_use",
    id: "toolu_" + randomUUID(),
    name: "mcp__cingcing__" + name,
    input,
  });
  let disconnect;
  model = await localModel((body) => {
    const wire = JSON.stringify(body);
    captures.push(body);
    if (wire.includes("disconnect-now")) {
      disconnect?.();
      return null;
    }
    if (wire.includes(input2))
      return {
        type: "text",
        text: wire.match(/CC-[a-f0-9-]{36}/)?.[0] ?? "missing",
      };
    const calls = body.messages.filter((m) => m.role === "assistant").length;
    if (calls === 0) return tool("conversation_read", {});
    if (calls < 3)
      return tool("message_get", { messageId: excluded[calls - 1] });
    return { type: "text", text: "stored" };
  });
  session = openSession({
    cwd,
    endpoint: model.endpoint,
    mcpEndpoint: service.endpoint + "/mcp",
    sessionId,
    contract,
    token,
  });
  const s = ledger.createSession(scope, {
    provider: "claude",
    providerSessionId: sessionId,
    contractVersion: "v1",
    capabilityVersion: "2.1.81-loopback",
    creationReceiptId: "local-launch",
    origin: "new-owned",
    accessMode: "read-only",
  });
  const proof = {
    sessionId: s.id,
    generation: s.generation,
    ownershipEpoch: s.ownershipEpoch,
  };
  ledger.confirmContract(scope, proof, {
    contractVersion: "v1",
    receiptId: "local-launch-config",
  });
  const sends = [];
  const rest = new FeishuRestClient({
    appId: "local",
    appSecret: "synthetic",
    sdk: {
      Client: class {
        im = {
          message: {
            create: async ({ data, params }) => {
              assert.equal(params.receive_id_type, "chat_id");
              assert.equal(data.receive_id, "group");
              sends.push(data);
              return {
                code: 0,
                data: { message_id: "loopback-" + sends.length },
              };
            },
          },
        };
      },
    },
  });
  async function dispatch(sourceKey, body) {
    const event = parseFeishuInbound(
      {
        event_id: "ev-" + sourceKey,
        sender: { sender_type: "user", sender_id: { open_id: "owner" } },
        message: {
          message_id: sourceKey,
          chat_id: "group",
          chat_type: "group",
          message_type: "text",
          mentions: [{ id: { open_id: "bot" }, name: "bot" }],
          content: JSON.stringify({ text: body }),
        },
      },
      "bot",
    );
    assert.equal(event.actorId, "owner");
    assert.equal(event.chatId, scope.channelId);
    assert.ok(event.mentionedBot);
    const a = admin.admit({
      enrollmentId: e.enrollmentId,
      authorizationVersion: 1,
      sourceKey: event.messageId,
      actorId: event.actorId,
      body: event.text,
      references: [],
      target: { ownerId: "owner", endpointId: "fixture" },
      sendTarget,
    });
    if (a.duplicate) return "duplicate";
    admin.bindSession({
      dispatchId: a.dispatchId,
      launchId: "local-launch",
      ...proof,
    });
    const { turn } = ledger.prepareTurn(scope, proof, {
      taskId: a.taskId,
      messageId: a.messageId,
      references: [],
    });
    const attempt = { turnId: turn.id, submissionId: randomUUID() };
    assert.ok(ledger.markSubmitting(scope, proof, attempt).shouldSubmit);
    let final;
    try {
      final = await session.submit(
        turn.input,
        (uuid) =>
          ledger.acceptTurn(scope, proof, {
            ...attempt,
            providerTurnId: uuid,
            receiptId: uuid,
          }),
        (event) => trace.push(event),
      );
    } catch (error) {
      ledger.markUncertain(scope, proof, {
        turnId: turn.id,
        reason: "connection_lost",
      });
      throw error;
    }
    const { outbox } = ledger.completeTurn(scope, proof, {
      turnId: turn.id,
      ...final,
    });
    const { targetDigest, state } = out.readStatus({ outboxId: outbox.id });
    assert.equal(state, "pending");
    const send = {
      outboxId: outbox.id,
      approvalId: "local",
      approvalRevision: 1,
      targetDigest,
      attemptId: randomUUID(),
    };
    assert.ok(out.beginAttempt(send).shouldSend);
    const { target } = out.readStatus({ outboxId: outbox.id });
    const { messageId: externalMessageId } = await rest.sendText({
      receiveId: target.externalChatId,
      receiveIdType: "chat_id",
      text: final.result.text,
      uuid: send.attemptId,
    });
    if (sourceKey === "two") {
      out.markUncertain({ attemptId: send.attemptId, code: "TIMEOUT" });
      assert.equal(out.beginAttempt(send).shouldSend, false);
    }
    out.recordReceipt({
      attemptId: send.attemptId,
      targetDigest,
      externalMessageId,
      receiptId: randomUUID(),
    });
    assert.equal(out.readStatus({ outboxId: outbox.id }).state, "sent");
    assert.equal(out.beginAttempt(send).shouldSend, false);
    trace.push({
      text: final.result.text,
      outbox: outbox.id,
      externalMessageId,
      status: "sent",
      synthetic: true,
    });
    return final.result.text;
  }
  assert.equal(await dispatch("one", input1), "stored");
  assert.equal(await dispatch("two", input2), word);
  assert.equal(await dispatch("two", input2), "duplicate");
  const frames = trace.filter((x) => x.input);
  assert.equal(frames.length, 2);
  assert.equal(
    JSON.parse(frames[1].input.message.content).current.body,
    input2,
  );
  assert.ok(!JSON.stringify(frames[1]).includes(word));
  const last = captures.at(-1);
  assert.ok(JSON.stringify(last.system).includes(contract));
  assert.ok(JSON.stringify(last.messages).includes(word));
  assert.ok(!JSON.stringify(captures).includes(token));
  assert.ok(!JSON.stringify(captures).includes("excluded-private-data"));
  const results = last.messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === "tool_result");
  assert.equal(results.length, 3);
  assert.ok(JSON.stringify(results[0]).includes(word));
  for (const b of results.slice(1))
    assert.match(JSON.stringify(b), /outside the authorized scope/);
  const seen = new Promise((r) => (disconnect = r));
  const pending = dispatch("three", "disconnect-now");
  const rejected = assert.rejects(pending, /disconnected/);
  await Promise.race([seen, pending]);
  await session.close();
  await rejected;
  assert.equal(await dispatch("three", "disconnect-now"), "duplicate");
  assert.equal(trace.filter((x) => x.input).length, 3);
  assert.equal(sends.length, 2);
  assert.ok(!JSON.stringify(captures).includes(cwd));
  console.log(
    JSON.stringify(
      {
        sessionId,
        trace,
        requests: captures.map(({ messages, system, tools }) => ({
          messages,
          system,
          tools: tools.map((t) => t.name),
        })),
      },
      null,
      2,
    ),
  );
} catch (err) {
  console.error(trace.map((x) => x.event ?? x.status ?? "input"));
  throw err;
} finally {
  await session?.close();
  await model?.close();
  await service?.close();
  db.close();
  await rm(cwd, { recursive: true, force: true });
}
