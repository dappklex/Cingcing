import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../../src/core.mjs";
import { Runtime } from "../../src/runtime.mjs";
import { parseFeishuInbound } from "../../src/feishu-inbound.mjs";
import { PiRpc, deliverFinal } from "./rpc.mjs";

test(
  "two real Pi RPC prompts, scoped native tool, receipts and lost connection",
  { timeout: 60000 },
  async (t) => {
    assert.equal(
      execFileSync("pi", ["--version"], {
        encoding: "utf8",
        timeout: 5000,
      }).trim(),
      "0.82.1",
    );
    const dir = await mkdtemp(join(tmpdir(), "pi-cingcing-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    // Resolve the canonical cwd (macOS /var and /private/var aliases).
    const cwd = execFileSync("pwd", ["-P"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    const session = randomUUID(),
      project = "probe";
    const first =
      "Remember the check word PI-" +
      randomUUID() +
      ". Use the session tool when requested.";
    const second = "What was the check word?";
    const inputs = [],
      requests = [],
      receipts = [],
      completed = [],
      submissions = [];
    let child;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const data = JSON.parse(body);
      requests.push(data);
      if (requests.length === 4) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: { message: "synthetic model error" } }),
        );
        return;
      }
      if (requests.length === 5) {
        child.kill("SIGKILL");
        res.destroy();
        return;
      }
      const params = [{}, { project: "other" }, { session: "other" }];
      const remembered = JSON.stringify(
        data.messages.filter((m) => m.role === "user"),
      ).match(/PI-[a-f0-9-]{36}/)?.[0];
      const tools = requests.length === 1;
      const delta = tools
        ? {
            role: "assistant",
            tool_calls: params.map((args, i) => ({
              index: i,
              id: "call_" + i,
              type: "function",
              function: {
                name: "session_input",
                arguments: JSON.stringify(args),
              },
            })),
          }
        : {
            role: "assistant",
            content:
              requests.length === 2 ? "Recorded." : (remembered ?? "missing"),
          };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [d, finish] of [
        [delta, null],
        [{}, tools ? "tool_calls" : "stop"],
      ]) {
        res.write(
          "data: " +
            JSON.stringify({
              id: "chat-probe",
              object: "chat.completion.chunk",
              created: 1,
              model: "probe",
              choices: [{ index: 0, delta: d, finish_reason: finish }],
            }) +
            "\n\n",
        );
      }
      res.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const agentDir = join(cwd, "agent");
    await mkdir(agentDir);
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          localprobe: {
            baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
            api: "openai-completions",
            apiKey: "synthetic",
            models: [{ id: "probe" }],
          },
        },
      }),
    );
    child = spawn(
      "pi",
      [
        "--mode",
        "rpc",
        "--offline",
        "--no-approve",
        "--no-extensions",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-builtin-tools",
        "-e",
        fileURLToPath(new URL("./session-tool.ts", import.meta.url)),
        "--session-id",
        session,
        "--provider",
        "localprobe",
        "--model",
        "probe",
        "--system-prompt",
        "Use session_input only within the bound scope.",
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          PI_CODING_AGENT_DIR: agentDir,
          PROBE_CWD: cwd,
          PROBE_SESSION: session,
          PROBE_PROJECT: project,
        },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    const closed = once(child, "close");
    t.after(async () => {
      child.kill("SIGKILL");
      await closed;
    });
    const wire = [];
    const commands = new Map();
    const rpc = new PiRpc(child, (command, event) => {
      commands.set(command.id, command);
      wire.push({ id: command.id, event });
    });
    async function state() {
      return (
        await rpc.run(
          { id: randomUUID(), type: "get_state" },
          (_, e) => e.command === "get_state",
        )
      ).at(-1).data;
    }
    assert.equal((await state()).sessionId, session);
    const store = new Store(join(cwd, "store.json"));
    await store.load();
    // Private runtime composition. The default plugin still uses terminal metadata.
    function checkpoint(name) {
      const path = join(cwd, name + ".json");
      if (!existsSync(path)) copyFileSync(join(cwd, "store.json"), path);
    }
    class Experiment extends Runtime {
      async agentAction(id, input) {
        if (input.action === "send" && input.replyTo === inputs[0]?.id)
          checkpoint("claimed");
        return super.agentAction(id, input);
      }
      async incoming(id, event) {
        const receipt = await super.incoming(id, event);
        const row = this.store
          .snapshot()
          .deliveries.find(
            (d) =>
              d.projectId === id && d.source?.messageId === event.messageId,
          );
        const result = completed.find((item) => item.id === row?.id);
        if (result && !row.piFinalClaimed && row.id === inputs[0]?.id)
          checkpoint("prepared");
        if (result) await deliverFinal(this, id, row.id, result.text);
        return receipt;
      }
      piDeliveryPrompt(p, d, text) {
        assert.equal(p.id, project);
        assert.equal(p.terminalHandle, "probe-child");
        assert.equal(d.kind, "message");
        return text;
      }
    }
    const secrets = new Map();
    const send = async (packet) => {
      const messageId = "om-receipt-" + (receipts.length + 1);
      receipts.push({ packet, messageId });
      return { messageId };
    };
    const runtime = new Experiment({
      store,
      secrets: { get: (k) => secrets.get(k), set: (k, v) => secrets.set(k, v) },
      cliPath: "unused",
      onChange: () => {
        const id = inputs[0]?.id;
        if (!id) return;
        const m = store.snapshot().messages.find((m) => m.replyTo === id);
        if (m && ["queued", "sending", "sent"].includes(m.status))
          checkpoint(m.status);
      },
      orca: {
        async send(p, text) {
          if (p.terminalHandle === "bootstrap")
            return { status: "input_accepted" };
          assert.equal(p.id, project);
          assert.equal(p.harness, "pi");
          assert.equal(p.workspacePath, cwd);
          const d = store
            .snapshot()
            .deliveries.find(
              (d) =>
                d.status === "sending" &&
                d.target.terminalHandle === "probe-child",
            );
          inputs.push({ id: d.id, text });
          const result = await rpc.prompt(d.id, text);
          completed.push({ ...result, id: d.id });
          return { status: "input_accepted" };
        },
      },
      connectionFactory: () => ({
        connect: async () => {},
        close: async () => {},
        sendText: send,
        sendCard: send,
      }),
    });
    runtime.endpoint = "http://127.0.0.1:1";
    await runtime.bind({
      id: project,
      name: "Pi probe",
      workspacePath: cwd,
      worktreeId: "r::" + cwd,
      terminalHandle: "bootstrap",
      harness: "codex",
      appId: "cli_probe",
      appSecret: "synthetic",
      ownerId: "ou_owner",
      profile: "standard",
    });
    receipts.length = 0;
    const target = {
      id: "probe-child",
      label: "probe",
      terminalHandle: "probe-child",
      worktreeId: "r::" + cwd,
      workspacePath: cwd,
      harness: "pi",
    };
    runtime.orca.targets = async () => [target];
    await store.transact((s) =>
      Object.assign(s.projects[0], {
        targets: [target],
        defaultTarget: target.id,
      }),
    );
    function event(n, text) {
      return parseFeishuInbound(
        {
          event_id: "ev" + n,
          sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
          message: {
            message_id: "om" + n,
            chat_id: "dm",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text }),
          },
        },
        "bot",
      );
    }
    for (const [n, text] of [first, second].entries()) {
      const ev = event(n, text);
      await runtime.incoming(project, ev);
      assert.equal(inputs[n]?.text, text);
      const row = store
        .snapshot()
        .deliveries.find((d) => d.id === inputs[n].id);
      assert.equal(row.status, "input_accepted", JSON.stringify(row));
      const result = completed[n];
      assert.equal((await state()).sessionId, session);

      const outbound = store
        .snapshot()
        .messages.find((m) => m.replyTo === row.id);
      assert.equal(outbound.status, "sent");
      assert.equal(outbound.externalId, receipts[n].messageId);
      assert.equal(outbound.id, receipts[n].packet.uuid);
      const receiptCount = receipts.length;
      await deliverFinal(runtime, project, row.id, result.text);
      assert.equal(receipts.length, receiptCount);
      assert.equal((await runtime.incoming(project, ev)).status, "duplicate");
      const events = result.events.map((e) =>
        e.type === "response" ? e.command + "_accepted" : e.type,
      );
      assert.ok(
        events.indexOf("turn_end") < events.indexOf("agent_end") &&
          events.indexOf("agent_end") < events.indexOf("agent_settled"),
      );
      submissions.push({
        delivery: row.id,
        text,
        events,
        answer: result.text,
        receipt: receipts.at(-1).messageId,
      });
    }
    assert.equal(receipts.length, 2);
    assert.equal(requests.length, 3);
    assert.equal(completed[1].text, first.match(/PI-[a-f0-9-]{36}/)[0]);
    assert.deepEqual(
      requests[2].messages
        .filter((m) => m.role === "user")
        .map((m) => m.content),
      [first, second].map((text) => [{ type: "text", text }]),
    );
    assert.deepEqual(
      requests[0].tools.map((x) => x.function.name),
      ["session_input"],
    );
    const outputs = requests[1].messages.filter((x) => x.role === "tool");
    assert.equal(outputs.length, 3);
    assert.ok(JSON.stringify(outputs[0]).includes("Remember the check word"));
    assert.ok(
      outputs
        .slice(1)
        .every((x) => JSON.stringify(x).includes("Outside bound scope")),
    );
    await assert.rejects(rpc.prompt(inputs[0].id, "duplicate"), /duplicate/);
    const rejected = event(2, "model error test");
    await runtime.incoming(project, rejected);
    assert.equal(store.snapshot().deliveries.at(-1).status, "uncertain");
    const failedWire = wire
      .filter((x) => x.id === inputs[2].id)
      .map((x) => x.event);
    assert.ok(failedWire.some((e) => e.message?.stopReason === "error"));
    assert.ok(failedWire.some((e) => e.type === "agent_settled"));
    assert.equal(
      (await runtime.incoming(project, rejected)).status,
      "duplicate",
    );
    await runtime.flush();
    assert.equal(requests.length, 4);
    assert.equal(receipts.length, 2);
    const lost = event(3, "disconnect test");
    await runtime.incoming(project, lost);
    assert.equal(store.snapshot().deliveries.at(-1).status, "uncertain");
    assert.equal((await runtime.incoming(project, lost)).status, "duplicate");
    await runtime.recover();
    await runtime.flush();
    assert.equal(requests.length, 5);
    assert.equal(inputs.length, 4);
    assert.equal(receipts.length, 2);
    const recovery = [];
    for (const stage of [
      "prepared",
      "claimed",
      "queued",
      "sending",
      "sent",
      "lostReceipt",
    ]) {
      const reopenedPath = join(cwd, "replay-" + stage + ".json");
      copyFileSync(
        join(cwd, (stage === "lostReceipt" ? "queued" : stage) + ".json"),
        reopenedPath,
      );
      const reopened = new Store(reopenedPath);
      await reopened.load();
      const replay = new Runtime({
        store: reopened,
        orca: {
          send() {
            throw Error("Unexpected prompt replay");
          },
        },
      });
      let sends = 0;
      replay.connections.set(project, {
        sendText: async () => {
          sends++;
          if (stage === "lostReceipt") throw Error("synthetic receipt loss");
          return { messageId: "om-recovery" };
        },
      });
      await replay.recover();
      await reopened.transact((s) => {
        s.projects[0].connectionStatus = "connected";
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        await deliverFinal(replay, project, inputs[0].id, completed[0].text);
        await replay.flush();
      }
      const messages = reopened
        .snapshot()
        .messages.filter((m) => m.replyTo === inputs[0].id);
      assert.equal(messages.length, stage === "claimed" ? 0 : 1);
      assert.equal(
        sends,
        ["prepared", "queued", "lostReceipt"].includes(stage) ? 1 : 0,
        stage + " " + JSON.stringify(messages),
      );
      assert.equal(
        messages[0]?.status,
        stage === "claimed"
          ? undefined
          : ["sending", "lostReceipt"].includes(stage)
            ? "uncertain"
            : "sent",
      );
      recovery.push({
        stage,
        sends,
        status: messages[0]?.status ?? "no outbox",
      });
    }
    if (process.env.PI_PROBE_TRACE)
      await writeFile(
        process.env.PI_PROBE_TRACE,
        JSON.stringify(
          {
            session,
            submissions,
            inputs,
            requests,
            commands: [...commands.values()],
            wire,
            recovery,
            receipts,
            disconnect: "uncertain",
          },
          null,
          2,
        ) + "\n",
        { flag: "wx", mode: 0o600 },
      );
    console.log(
      JSON.stringify({ session, submissions, disconnect: "uncertain" }),
    );
  },
);
