import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Store, createProject } from "../src/core.mjs";
import { FeishuConnection } from "../src/feishu.mjs";
const { activatePlugin } = await import(
  process.env.CINGCING_GROUP_TEST_ENTRY
    ? pathToFileURL(process.env.CINGCING_GROUP_TEST_ENTRY).href
    : "../src/main.mjs"
);

const executable = fileURLToPath(
  new URL("fixtures/fake-codex-app-server.mjs", import.meta.url),
);

test(
  "the plugin routes one bot's group messages through fresh owned sessions and keeps its DM separate",
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "cingcing-group-entry-"));
    let instance, db;
    t.after(async () => {
      try {
        await instance?.close();
      } finally {
        db?.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
    const workspace = join(dir, "private");
    const agents = await Promise.all(
      ["owner", "review"].map(async (agentId) => {
        const workspacePath = join(dir, agentId);
        await mkdir(workspacePath);
        await writeFile(
          join(workspacePath, ".fake-mode.json"),
          JSON.stringify({ mode: "context-normal", uniqueThread: true }),
        );
        return {
          agentId,
          workspacePath,
          label: agentId === "owner" ? "负责人" : "审阅",
        };
      }),
    );
    await mkdir(workspace);
    const store = new Store(join(dir, "state.json"));
    await store.load();
    await store.transact((s) => {
      s.projects.push(
        createProject({
          id: "p",
          name: "Project",
          workspacePath: workspace,
          worktreeId: "private-worktree",
          terminalHandle: "private-terminal",
          appId: "cli_fixture",
          ownerId: "ou_owner",
          allowedChatIds: ["oc_group"],
          defaultTarget: "dm-agent",
          targets: [
            {
              id: "dm-agent",
              label: "私聊对象",
              workspacePath: workspace,
              worktreeId: "dm-worktree",
              terminalHandle: "dm-terminal",
              harness: "codex",
            },
          ],
          bootstrapStatus: "delivered",
          introductionEstablished: true,
        }),
      );
    });

    const outbound = [],
      privateInputs = [];
    let handlers,
      observed,
      preReceiptState,
      loseReceipt = false;
    const sdk = {
      AppType: { SelfBuild: 0 },
      Client: class {
        request = async () => ({ code: 0, bot: { open_id: "ou_bot" } });
        im = {
          message: {
            create: async (request) => {
              outbound.push(request);
              if (loseReceipt) {
                preReceiptState = db
                  .prepare(
                    "SELECT state FROM managed_deliveries WHERE attempt_id=?",
                  )
                  .get(request.data.uuid)?.state;
                return { code: 0, data: {} };
              }
              return {
                code: 0,
                data: { message_id: "om_out" + outbound.length },
              };
            },
          },
        };
      },
      EventDispatcher: class {
        register(map) {
          handlers = map;
          return this;
        }
      },
      WSClient: class {
        constructor(options) {
          this.options = options;
        }
        async start() {
          this.options.onReady();
        }
        close() {}
      },
    };
    const dispose = () => ({ dispose() {} });
    const host = {
      host: {
        has: () => true,
        call: async (name) =>
          name === "secrets.get" ? { value: "fixture-local-only" } : {},
      },
      panels: { handle: dispose, post() {} },
      commands: { register: dispose },
      events: { on: dispose },
    };
    const options = {
      stateDirectory: dir,
      orca: {
        send: async (p, text) => {
          privateInputs.push({ terminal: p.terminalHandle, text });
          return { status: "input_accepted" };
        },
      },
      connectionFactory: (config) =>
        new FeishuConnection({
          ...config,
          sdk,
          onMessage: (event) => (observed = config.onMessage(event)),
        }),
      groupRouting: {
        groups: [
          {
            projectId: "p",
            chatId: "oc_group",
            appId: "cli_fixture",
            ownerId: "ou_owner",
            botOpenId: "ou_bot",
            mainAgentId: "owner",
            requireMention: false,
            agents,
          },
        ],
        profile: {
          id: "offline",
          mode: "fixture",
          executable,
          model: "fake-model",
          contractVersion: "v1",
          contract: "Use only this group's context.",
        },
      },
    };
    instance = await activatePlugin(host, options);
    await instance.recovery;
    const receive = async (
      messageId,
      text,
      {
        parent,
        chat = "oc_group",
        type = "group",
        actor = "ou_owner",
        at = false,
        senderType = "user",
        eventId = "evt_" + messageId,
      } = {},
    ) => {
      observed = undefined;
      assert.deepEqual(
        handlers["im.message.receive_v1"]({
          event_id: eventId,
          sender: { sender_type: senderType, sender_id: { open_id: actor } },
          message: {
            message_id: messageId,
            chat_id: chat,
            chat_type: type,
            message_type: "text",
            ...(parent ? { parent_id: parent, root_id: parent } : {}),
            ...(at
              ? { mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }] }
              : {}),
            content: JSON.stringify({ text: at ? "@_user_1 " + text : text }),
          },
        }),
        {},
      );
      await Promise.resolve();
      return observed;
    };
    const outboundText = () =>
      outbound.map(({ data }) => JSON.parse(data.content).text);

    await receive("om_dm1", "dm-only marker", { chat: "oc_dm", type: "p2p" });
    assert.equal(privateInputs[0].terminal, "dm-terminal");
    await receive("om_main", "plain group request");
    assert.deepEqual(outboundText(), ["【负责人】\nresult 1"]);

    await receive("om_other", "/to review request for reviewer", { at: true });
    assert.match(outboundText()[1], /^【审阅】\nresult 1$/);
    await receive("om_quote", "continue the reviewer turn", {
      parent: "om_out2",
    });
    assert.match(outboundText()[2], /^【审阅】\nresult 2$/);

    await receive("om_conflict", "/to owner conflicting request", {
      parent: "om_out2",
    });
    assert.match(outboundText()[3], /冲突/);
    await receive("om_conflict", "/to owner conflicting request", {
      parent: "om_out2",
    });
    await receive("om_unknown", "unknown quoted target", {
      parent: "om_unknown_parent",
    });
    assert.match(outboundText()[4], /无法确认引用/);
    await receive("om_outside", "/to owner denied", {
      chat: "oc_other",
      at: true,
    });
    await receive("om_guest", "guest denied", { actor: "ou_guest", at: true });
    await receive("om_bot", "a bot must never start a turn", {
      senderType: "app",
    });
    await receive("om_main2", "default has not changed");
    assert.match(outboundText()[5], /^【负责人】\nresult 2$/);
    await receive("om_main2", "default has not changed");
    assert.equal(outbound.length, 6);
    assert.ok(
      outbound.every(
        ({ params, data }) =>
          params.receive_id_type === "chat_id" &&
          data.receive_id === "oc_group",
      ),
    );

    await receive("om_dm2", "private followup", { chat: "oc_dm", type: "p2p" });
    assert.equal(privateInputs.length, 2);
    assert.doesNotMatch(
      privateInputs[1].text,
      /plain group request|reviewer|conflicting request/,
    );
    const trace = async (agent) =>
      (await readFile(join(dir, agent, ".fake-trace.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse);
    const turns = (events) => events.filter((e) => e.method === "turn/start");
    const ownerTurns = turns(await trace("owner")),
      reviewTurns = turns(await trace("review"));
    assert.equal(ownerTurns.length, 2);
    assert.equal(reviewTurns.length, 2);
    assert.notEqual(
      ownerTurns[0].params.threadId,
      reviewTurns[0].params.threadId,
    );
    assert.equal(
      reviewTurns[0].params.threadId,
      reviewTurns[1].params.threadId,
    );
    assert.match(JSON.stringify(ownerTurns[0]), /plain group request/);
    assert.match(JSON.stringify(reviewTurns[0]), /request for reviewer/);
    assert.match(JSON.stringify(reviewTurns[1]), /continue the reviewer turn/);
    assert.doesNotMatch(
      JSON.stringify([...ownerTurns, ...reviewTurns]),
      /dm-only|private followup|conflicting request|\/to review/,
    );
    assert.ok(
      !instance.store
        .snapshot()
        .messages.some((m) => m.source?.chatId === "oc_group"),
    );

    db = new DatabaseSync(join(dir, "managed-groups.sqlite"), {
      readOnly: true,
    });
    const receipts = db
      .prepare(
        `SELECT y.external_message_id AS externalId,
    c.agent, c.id AS conversation, o.turn_id AS turn
    FROM managed_deliveries y JOIN managed_outbox o ON y.outbox_id=o.id
    JOIN conversations c ON c.id=o.conversation ORDER BY o.seq`,
      )
      .all();
    assert.deepEqual(
      receipts.map((r) => [r.externalId, r.agent]),
      [
        ["om_out1", "owner"],
        ["om_out2", "review"],
        ["om_out3", "review"],
        ["om_out6", "owner"],
      ],
    );
    assert.equal(receipts[1].conversation, receipts[2].conversation);
    assert.notEqual(receipts[1].turn, receipts[2].turn);
    await instance.close();
    assert.deepEqual(
      db
        .prepare("SELECT state FROM managed_launches ORDER BY id")
        .all()
        .map((r) => r.state),
      ["stopped", "stopped"],
    );

    instance = await activatePlugin(host, {
      ...options,
      groupRouting: undefined,
    });
    await instance.recovery;
    await receive(
      "om_default_boot",
      "group must never enter the legacy DM route",
      { at: true },
    );
    assert.equal(privateInputs.length, 2);
    assert.equal(outbound.length, 6);
    await instance.close();

    instance = await activatePlugin(host, options);
    await instance.recovery;
    await receive("om_after_restart", "follow the earlier reviewer receipt", {
      parent: "om_out2",
    });
    assert.match(outboundText()[6], /^【审阅】\nresult 1$/);
    const resumed = db
      .prepare(
        `SELECT o.conversation FROM managed_outbox o
    JOIN managed_deliveries d ON d.outbox_id=o.id WHERE d.external_message_id='om_out7'`,
      )
      .get();
    assert.equal(resumed.conversation, receipts[1].conversation);
    const afterRestart = turns(await trace("review")).at(-1);
    assert.notEqual(
      afterRestart.params.threadId,
      reviewTurns[0].params.threadId,
    );
    loseReceipt = true;
    assert.deepEqual(await receive("om_lost", "one send with no receipt"), {
      status: "received",
      delivery: "uncertain",
    });
    assert.equal(preReceiptState, "sending");
    loseReceipt = false;
    assert.deepEqual(
      await receive("om_lost", "one send with no receipt", {
        eventId: "evt_redelivery",
      }),
      { status: "duplicate" },
    );
    const lost = db
      .prepare(
        "SELECT state, external_message_id FROM managed_deliveries WHERE attempt_id=?",
      )
      .get(outbound.at(-1).data.uuid);
    assert.equal(lost.state, "uncertain");
    assert.equal(lost.external_message_id, null);
    await instance.store.transact((s) => {
      s.projects[0].allowedChatIds = [];
    });
    await receive("om_revoked", "revoked group", { at: true });
    assert.equal(outbound.length, 8);
    await instance.close();
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM managed_processes WHERE exit_receipt IS NULL",
        )
        .get().n,
      0,
    );
  },
);
