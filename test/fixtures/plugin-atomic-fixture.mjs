import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  createAtomicPlugin,
  createIsolatedFeishuAdapter,
} from "../../src/main.mjs";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { createCredentialBootstrapIssuer } from "../../src/credential-bootstrap.mjs";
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
  const composition = options.composition ?? {
    createOwnerDomainResolver, createCredentialBootstrapIssuer, createIsolatedFeishuAdapter,
  };
  const base =
    options.base ?? (await fs.mkdtemp(join(tmpdir(), "plugin-atomic-")));
  let migrationLive = true;
  const platform = {},
    migration = {},
    fresh = {},
    resolver = composition.createOwnerDomainResolver({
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
    issuer = composition.createCredentialBootstrapIssuer({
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
      callbacks.push({ ...c, ...c.callbacks });
      const sdk = {
        AppType: { SelfBuild: 0 },
        WSClient: class {
          constructor() {
            throw Error("No parent WS");
          }
        },
        Client: class {
          constructor() {
            this.request = () =>
              Promise.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } });
            this.im = {
              message: {
                create: () => {
                  counts.sends++;
                  return Promise.resolve({
                    code: 0,
                    data: { message_id: "FAKE-RECEIPT" },
                  });
                },
                get: () => Promise.resolve({ code: 0, data: { items: [] } }),
                list: () =>
                  Promise.resolve({
                    code: 0,
                    data: { items: [], has_more: false },
                  }),
              },
            };
            options.onRestClient?.(this);
          }
        },
      };
      const pair = composition.createIsolatedFeishuAdapter({
        ...c,
        sdk,
        workerFactory(entry, opts) {
          counts.workers++;
          const worker = new Worker(
            new URL("./isolated-feishu-adapter.mjs", import.meta.url),
            {
              ...opts,
              workerData: {
                scenario: "normal",
                gate: new SharedArrayBuffer(64),
                ...options.wsFixture?.(counts.workers),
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
          options.onWorker?.(worker);
          return worker;
        },
      });
      hosts.push(pair.wsHost);
      return pair;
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
      await options.beforeCleanup?.();
      await f.handle?.close();
      await fs.rm(base, { recursive: true, force: true });
    });
  return f;
}
