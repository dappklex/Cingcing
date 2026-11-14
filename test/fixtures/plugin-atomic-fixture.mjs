import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { createAtomicPlugin } from "../../src/main.mjs";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { createCredentialBootstrapIssuer } from "../../src/credential-bootstrap.mjs";
import { createFeishuWsHost } from "../../src/feishu-ws-host.mjs";
import { Store, createProject } from "../../src/core.mjs";
export function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
export async function fixture(t, options = {}) {
  const base =
    options.base ?? (await fs.mkdtemp(join(tmpdir(), "plugin-atomic-")));
  let migrationLive = true;
  const platform = {},
    migration = {},
    fresh = {},
    resolver = createOwnerDomainResolver({
      verifyPlatformEvidence: (e) => e === platform,
      verifyMigrationEvidence: (e) => e === migration && migrationLive,
    });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: join(base, "ns"),
    stateDirectory: join(base, options.state ?? "state"),
  });
  const qualification = resolver.qualifyOwnerDomain({
      domain,
      platformEvidence: platform,
      migrationEvidence: migration,
    }),
    issuer = createCredentialBootstrapIssuer({
      verifyFreshNamespaceEvidence: (e) => e === fresh,
    });
  const handlers = new Map(),
    values = options.values ?? new Map(),
    counts = {
      get: 0,
      set: 0,
      status: 0,
      sends: 0,
      workers: 0,
      models: 0,
      contexts: 0,
      controls: 0,
    },
    hosts = [],
    workers = [],
    callbacks = [];
  const state = { setGate: null },
    entered = deferred(),
    workerExit = deferred(),
    termination = deferred(),
    terminating = deferred();
  const host = {
    host: {
      has: () => true,
      async call(name, args) {
        if (name === "secrets.get") {
          counts.get++;
          return { value: values.get(args.key) ?? null };
        }
        if (name === "secrets.set") {
          counts.set++;
          if (state.setGate) {
            entered.resolve();
            await state.setGate.promise;
          }
          values.set(args.key, args.value);
          return { ok: true };
        }
        counts.status++;
        return {};
      },
    },
    panels: {
      handle(name, fn) {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: {
      register(name, fn) {
        handlers.set(name, fn);
        return { dispose() {} };
      },
    },
    events: {
      on() {
        return { dispose() {} };
      },
    },
  };
  const config = {
    domain,
    qualification,
    projectBaseDirectory: join(base, "projects"),
    bootstrapIssuer: issuer,
    issueBootstrapProof: (owner) =>
      issuer.issue({ owner, domain, evidence: fresh }),
    connectionFactory(c) {
      callbacks.push(c);
      const host = createFeishuWsHost({
        runId: "offline-task6",
        generation: hosts.length + 1,
        startTimeoutMs: 5000,
        disposalTimeoutMs: 5000,
        onEvent: async (event) => {
          await c.onMessage(event);
        },
        onHealth(h) {
          void Promise.resolve(c.onHealth({ status: h.state })).catch(() => {});
        },
        workerFactory(entry, opts) {
          counts.workers++;
          const worker = new Worker(
            new URL("./feishu-ws-isolated.mjs", import.meta.url),
            {
              ...opts,
              workerData: {
                scenario: "held-event",
                gate: new SharedArrayBuffer(8),
                marker: join(base, "fake-marker"),
              },
            },
          );
          workers.push(worker);
          worker.once("exit", (code) => workerExit.resolve(code));
          if (options.heldTermination) {
            const terminate = worker.terminate.bind(worker);
            worker.terminate = () => {
              void terminate();
              terminating.resolve();
              return termination.promise;
            };
          }
          return worker;
        },
      });
      hosts.push(host);
      const connection = {
        async connect() {
          await host.start({
            appId: c.appId,
            appSecret: c.appSecret,
            botId: "FAKE-BOT",
          });
        },
        async close() {
          await host.dispose();
        },
        getHealthSnapshot() {
          const h = host.getHealthSnapshot();
          return {
            capability: "available",
            state:
              h.state === "connected"
                ? "connected"
                : h.state === "disposing"
                  ? "closed"
                  : "unknown",
          };
        },
        async sendText() {
          counts.sends++;
          return { messageId: "FAKE-RECEIPT" };
        },
        async call(fn) {
          return fn();
        },
        client: {
          im: {
            v1: {
              message: {
                async get() {
                  return { code: 0, data: { items: [] } };
                },
                async list() {
                  return { code: 0, data: { items: [], has_more: false } };
                },
              },
            },
          },
        },
      };
      return { wsHost: host, connection };
    },
  };
  const f = {
    base,
    domain,
    qualification,
    resolver,
    platform,
    migration,
    fresh,
    issuer,
    handlers,
    values,
    counts,
    hosts,
    workers,
    callbacks,
    host,
    config,
    state,
    entered,
    workerExit,
    termination,
    terminating,
  };
  f.revokeMigration = () => {
    migrationLive = false;
  };
  f.start = (overrides = {}) => {
    f.handle = createAtomicPlugin(host, config, {
      orca: {
        async workspaces() {
          return [];
        },
        async send() {
          counts.models++;
          return { status: "turn_started" };
        },
      },
      native: null,
      ...overrides,
    });
    return f.handle;
  };
  f.seed = async () => {
    const store = new Store(join(domain.actualRoot, "state.json"));
    await store.load();
    await store.transact((s) => {
      s.projects.push(
        createProject({
          id: "p",
          name: "Fake",
          workspacePath: join(base, "workspace"),
          worktreeId: "w",
          terminalHandle: "t",
          appId: "FAKE-APP",
          ownerId: "FAKE-OWNER",
          introductionEstablished: true,
        }),
      );
      s.deliveries.push({
        id: "historical",
        projectId: "p",
        kind: "bootstrap",
        status: "turn_started",
        text: "FAKE",
        source: {
          chatId: "FAKE-ORIGINAL",
          chatType: "p2p",
          actorId: "FAKE-OWNER",
        },
        target: {
          id: "owner",
          terminalHandle: "t",
          worktreeId: "w",
          workspacePath: join(base, "workspace"),
          harness: "codex",
        },
        createdAt: 1,
      });
    });
    await fs.mkdir(join(base, "workspace"));
    values.set("app:p", "FAKE-APP-SECRET");
    values.set("token:p", "b".repeat(64));
    return store;
  };
  if (t)
    t.after(async () => {
      termination.resolve(0);
      await f.handle?.close();
      await fs.rm(base, { recursive: true, force: true });
    });
  return f;
}
