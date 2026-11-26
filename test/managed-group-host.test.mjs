import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../src/codex-restricted-app-server-profile.mjs";
import { ConversationStore } from "../src/conversation-store.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const banner = {
  js: "import {createRequire as cr} from 'node:module'; import {fileURLToPath as fp} from 'node:url'; import {dirname as dp} from 'node:path'; const require=cr(import.meta.url), __filename=fp(import.meta.url), __dirname=dp(__filename);",
};
const sha = (data) => createHash("sha256").update(data).digest("hex");

async function syntheticPin(out) {
  const artifact = join(out, "synthetic-measured-codex");
  const evidence = "synthetic-restricted-launch-measurement\n";
  await writeFile(artifact, evidence, { mode: 0o700 });
  const fixtureLaunch = {
    ...launch,
    executableIdentity: { realpath: artifact, sha256: sha(evidence) },
    executableBytes: Buffer.byteLength(evidence),
    embeddedProvenance: evidence,
  };
  const profile = {
    name: "pin-synthetic-restricted-artifact",
    setup(build) {
      build.onLoad(
        { filter: /\/codex-restricted-app-server-profile\.mjs$/ },
        () => ({
          contents: `export const CODEX_RESTRICTED_170_LAUNCH = ${JSON.stringify(fixtureLaunch)};
          export function assertCodexRestricted170Version(s) {
            if (s.trim() !== CODEX_RESTRICTED_170_LAUNCH.versionLine) throw new Error("wrong measured probe");
          }`,
          loader: "js",
        }),
      );
    },
  };
  return { fixtureLaunch, profile };
}

async function packageOwnedHost(out) {
  const candidate = process.env.CINGCING_GROUP_TEST_ENTRY;
  const { fixtureLaunch, profile } = candidate
    ? { fixtureLaunch: launch }
    : await syntheticPin(out);
  const common = {
    absWorkingDir: root,
    bundle: true,
    platform: "node",
    format: "esm",
    banner,
    plugins: profile ? [profile] : [],
  };
  const sidecar = join(out, "managed-group-routing.mjs");
  if (candidate)
    await copyFile(
      join(dirname(candidate), "managed-group-routing.mjs"),
      sidecar,
    );
  else
    await build({
      ...common,
      entryPoints: ["src/managed-group-routing.mjs"],
      outfile: sidecar,
    });
  const entry = join(out, "main.mjs");
  await build({
    ...common,
    outfile: entry,
    stdin: {
      resolveDir: root,
      contents: `
    export { createAtomicPlugin, createIsolatedFeishuAdapter } from "./src/main.mjs";
    export { createOwnerDomainResolver } from "./src/plugin-owner-domain.mjs";
    export { createCredentialBootstrapIssuer } from "./src/credential-bootstrap.mjs";
  `,
    },
  });
  return {
    composition: await import(pathToFileURL(entry).href),
    fixtureLaunch,
  };
}

async function eventually(fn, label, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await fn();
    if (result) return result;
    assert.ok(Date.now() < end, "waiting for " + label);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

for (const revokePending of [false, true])
  test(
    revokePending
      ? "packaged owned host revokes a group device challenge and joins its original child"
      : "packaged owned host requires separate group consent and records the scoped device and outbox receipts",
    { timeout: 60000 },
    async (t) => {
      const { mkdtemp, realpath, rm } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const base = await realpath(
        await mkdtemp(join(tmpdir(), "managed-group-host-")),
      );
      const out = join(base, "package");
      await mkdir(out);
      t.after(() => rm(out, { recursive: true, force: true }));
      const { composition, fixtureLaunch } = await packageOwnedHost(out);
      let gate;
      const outbound = [];
      const groupEvent = (event, message, fields) => ({
        event_id: event,
        sender: {
          sender_type: "user",
          sender_id: { open_id: "FAKE-OWNER" },
        },
        message: {
          message_id: message,
          chat_id: "group-fixture",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({
            text: "@_user_1 synthetic group question",
          }),
          mentions: [{ key: "@_user_1", id: { open_id: "FAKE-BOT" } }],
          ...fields,
        },
      });
      const f = await fixture(t, {
        base,
        composition,
        wsFixture() {
          gate = new Int32Array(new SharedArrayBuffer(64));
          return {
            gate: gate.buffer,
            rawSteps: [
              groupEvent("unapproved", "om-unapproved"),
              groupEvent("group-image", "om-group-image", {
                message_type: "image",
                content: JSON.stringify({
                  image_key: "synthetic-group-image-key",
                }),
              }),
              groupEvent("first", "om-first"),
              groupEvent("first-redelivery", "om-first"),
              groupEvent("quote", "om-quote", { parent_id: "group-receipt-1" }),
              groupEvent("revoked", "om-revoked"),
            ],
          };
        },
        onRestClient(client) {
          client.im.message.create = async (request) => {
            outbound.push(request);
            return {
              code: 0,
              data: { message_id: "group-receipt-" + outbound.length },
            };
          };
        },
      });
      const store = await f.seed();
      const workspacePath = join(f.base, "workspace");
      await store.transact((s) => {
        s.projects[0].allowedChatIds = ["group-fixture"];
      });
      // Interpose only the external stdio boundary. The built group adapter still
      // measures the scratch artifact and enforces its actual device protocol.
      const stdio = fileURLToPath(
        new URL("./fixtures/restricted-worker-provider.mjs", import.meta.url),
      );
      const tracePath = join(base, "wire-trace.jsonl");
      const wireFacts = [];
      const spawn = childProcess.spawn;
      const intercepted = t.mock.method(
        childProcess,
        "spawn",
        (path, argv, options) => {
          assert.equal(path, fixtureLaunch.executableIdentity.realpath);
          const probe = argv.length === 1;
          assert.deepEqual(argv, probe ? launch.probeArgv : launch.argv);
          const child = spawn(
            process.execPath,
            [stdio, probe ? "version" : "stdio", tracePath, ""],
            options,
          );
          if (!probe) {
            const write = child.stdin.write.bind(child.stdin);
            child.stdin.write = (frame, ...args) => {
              const { method } = JSON.parse(frame);
              if (
                method === "account/login/start" ||
                method === "thread/start"
              ) {
                wireFacts.push([
                  method,
                  count("managed_restricted_logins"),
                  count("group_route_account_receipts"),
                ]);
              }
              return write(frame, ...args);
            };
          }
          return child;
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        intercepted.mock.restore();
        syncBuiltinESMExports();
      });

      const plugin = composition.createAtomicPlugin(
        f.host,
        {
          ...f.config,
          assertOwnerPilotSiteCurrent() {},
          ownerPilotStartupInputs: {
            sourceCommit: launch.buildSourceCommit,
            stableAdministratorInputs: true,
            independentConfigServer: "absent",
          },
          managedGroupRouting: {
            groups: [
              {
                projectId: "p",
                chatId: "group-fixture",
                appId: "FAKE-APP",
                ownerId: "FAKE-OWNER",
                botOpenId: "FAKE-BOT",
                mainAgentId: "owner",
                agents: [
                  { agentId: "owner", workspacePath, label: "群负责人" },
                ],
              },
            ],
            accountWitness: {
              userIdSha256: sha("synthetic-user"),
              workspaceId: "synthetic-workspace",
              backendOrigin: "https://fixture.invalid",
              planType: "pro",
            },
          },
        },
        {
          native: null,
          orca: {
            async send() {
              assert.fail("Legacy terminal must not receive group input");
            },
          },
        },
      );
      f.handle = plugin;
      const instance = await plugin.ready;
      await instance.recovery;
      const control = (action, proposalId) =>
        f.handlers.get(action)({ projectId: "p", proposalId });
      const emit = () => {
        Atomics.add(gate, 0, 1);
        Atomics.notify(gate, 0);
      };
      const privateFile = join(f.domain.actualRoot, "conversations.sqlite");
      const privateFixture = new ConversationStore(privateFile);
      const privateScope = {
        projectId: "p",
        channelId: "private:original",
        agentId: "owner",
      };
      privateFixture.registerAgent(privateScope);
      privateFixture.registerChannel({
        ...privateScope,
        mainAgentId: "owner",
        kind: "private",
      });
      privateFixture.append(privateScope, {
        sourceKey: "private-fixture",
        targetAgentId: "owner",
        actorId: "FAKE-OWNER",
        body: "Private R7 isolation marker",
      });
      privateFixture.close();
      const privateDigest = sha(await readFile(privateFile));
      const db = new DatabaseSync(
        join(f.domain.actualRoot, "managed-groups.sqlite"),
        { readOnly: true },
      );
      t.after(() => db.close());
      const count = (table) =>
        db.prepare("SELECT count(*) AS n FROM " + table).get().n;
      const initial = await control("managed-group-status");
      assert.equal(initial.status, "proposed");
      assert.equal(initial.scope.chatId, "group-fixture");
      emit();
      await eventually(
        () => Atomics.load(gate, 4) === 1,
        "unapproved ingress acknowledgement",
      );
      assert.equal(count("managed_dispatches"), 0);
      assert.equal(intercepted.mock.callCount(), 0);
      assert.deepEqual(outbound, []);

      await assert.rejects(control("approve-managed-group", "stale-proposal"));
      assert.equal(
        (await control("approve-managed-group", initial.proposalId)).status,
        "approved",
      );
      assert.equal(count("managed_restricted_logins"), 0);
      emit();
      await eventually(
        () => Atomics.load(gate, 4) === 2,
        "group image acknowledgement",
      );
      assert.equal(count("managed_dispatches"), 0);
      assert.equal(intercepted.mock.callCount(), 0);
      assert.ok(
        !instance.store
          .snapshot()
          .messages.some((row) => row.source?.messageId === "om-group-image"),
      );
      emit();
      const pending = await eventually(
        async () => (await control("managed-group-status")).challenges[0],
        "group challenge",
        process.env.CINGCING_GROUP_TEST_ENTRY ? 35000 : 8000,
      );
      assert.equal(pending.agentId, "owner");
      await eventually(
        () => Atomics.load(gate, 4) === 3,
        "admission acknowledgement before device completion",
      );
      assert.equal(count("managed_restricted_logins"), 1);
      assert.equal(count("group_route_account_receipts"), 0);
      assert.deepEqual(wireFacts, [["account/login/start", 1, 0]]);
      assert.equal(outbound.length, 0);
      if (revokePending) {
        assert.equal(
          (await control("revoke-managed-group", initial.proposalId)).status,
          "revoked",
        );
        await writeFile(tracePath + ".verified", "");
        await plugin.close();
        assert.equal(count("managed_restricted_logins"), 1);
        assert.equal(count("group_route_account_receipts"), 0);
        assert.equal(count("owned_sessions"), 0);
        assert.deepEqual(outbound, []);
        assert.equal(sha(await readFile(privateFile)), privateDigest);
        const trace = await readFile(tracePath, "utf8");
        assert.match(trace, /account\/login\/start/);
        assert.doesNotMatch(trace, /account\/read|thread\/start|turn\/start/);
        assert.equal(
          db
            .prepare(
              "SELECT count(*) AS n FROM managed_processes WHERE exit_receipt IS NULL",
            )
            .get().n,
          0,
        );
        return;
      }
      await writeFile(tracePath + ".verified", "");
      await eventually(() => outbound.length === 1, "group send");
      assert.equal(outbound[0].data.receive_id, "group-fixture");
      assert.match(JSON.parse(outbound[0].data.content).text, /群负责人/);
      await eventually(
        () =>
          db.prepare("SELECT state FROM managed_deliveries").get()?.state ===
          "sent",
        "durable receipt",
      );
      assert.equal(count("group_route_account_receipts"), 1);
      assert.deepEqual(wireFacts, [
        ["account/login/start", 1, 0],
        ["thread/start", 1, 1],
      ]);
      assert.equal(
        (await control("managed-group-status")).challenges.length,
        0,
      );
      emit();
      await eventually(
        () => Atomics.load(gate, 4) === 4,
        "receipt redelivery acknowledgement",
      );
      assert.equal(outbound.length, 1);
      assert.equal(count("managed_dispatches"), 1);
      emit();
      await eventually(
        () => outbound.length === 2,
        "second same-thread group send",
      );
      await eventually(
        () =>
          db
            .prepare(
              "SELECT count(*) AS n FROM managed_deliveries WHERE state='sent'",
            )
            .get().n === 2,
        "quoted output receipt",
      );
      assert.deepEqual(
        db
          .prepare(
            "SELECT external_message_id FROM managed_deliveries ORDER BY external_message_id",
          )
          .all()
          .map((row) => row.external_message_id),
        ["group-receipt-1", "group-receipt-2"],
      );
      assert.equal(count("managed_restricted_logins"), 1);
      assert.equal(count("owned_sessions"), 1);
      assert.equal(
        (await control("revoke-managed-group", initial.proposalId)).status,
        "revoked",
      );
      assert.equal(count("managed_enrollment_lifecycle"), 1);
      emit();
      await eventually(
        () => Atomics.load(gate, 4) === 6,
        "revoked ingress acknowledgement",
      );
      assert.equal(outbound.length, 2);
      assert.equal(sha(await readFile(privateFile)), privateDigest);
      const trace = (await readFile(tracePath, "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert.equal(
        trace.filter((x) => x.method === "account/login/start").length,
        1,
      );
      assert.equal(trace.filter((x) => x.method === "turn/start").length, 2);
      await plugin.close();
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
