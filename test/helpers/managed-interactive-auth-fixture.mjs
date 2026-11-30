// Real temporary Owner/Core/Tracker plus original private ContextProcess fork.
// Synthetic constructor approvals only; no operator/live/auth qualification.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Store } from "../../src/core.mjs";
import { createAuthorityTracker } from "../../src/authority-tracker.mjs";
import {
  createManagedAuthorityRelay,
  createManagedAuthorityRelayHook,
} from "../../src/managed-authority-relay.mjs";
import { startContextProcess } from "../../src/context-process.mjs";
import { createPilotFixture } from "./managed-pilot-fixture.mjs";
export async function interactiveSourceFixture(t, options = {}) {
  let cleanup, relay, service;
  const sources = new Set();
  const f = await createPilotFixture(
    {
      diagnostic: (x) => t.diagnostic(x),
      after: (fn) => {
        cleanup = fn;
      },
    },
    { make: false },
  );
  const store = new Store(join(f.base, "interactive-relay.json"), {
    beforeCommit: createManagedAuthorityRelayHook(),
  });
  await store.load();
  await store.transact((s) => s.projects.push(f.store.snapshot().projects[0]));
  const tracker = createAuthorityTracker(store);
  const approvals = f.make({
    store,
    tracker,
    ...(options.profiles ? { profiles: options.profiles } : {}),
    retire: (p) =>
      relay?.retireApproval({ approvalId: p.approvalId, reason: "revoked" }),
  });
  const originalFork = childProcess.fork;
  // Install the observer and optional child preload in the same override.
  if (!options.realWorker || options.observeWorker || options.workerPreload)
    t.mock.method(childProcess, "fork", (path, args, forkOptions) => {
      const child = originalFork(
        options.realWorker
          ? options.workerEntry ?? path
          : fileURLToPath(
              new URL(
                "../fixtures/managed-authority-child.mjs",
                import.meta.url,
              ),
            ),
        args,
        options.workerPreload
          ? { ...forkOptions, execArgv: ["--import", options.workerPreload] }
          : forkOptions,
      );
      options.observeWorker?.(child);
      return child;
    });
  syncBuiltinESMExports();
  try {
    service = await startContextProcess({
      databasePath: join(f.base, "source.sqlite"),
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  relay = createManagedAuthorityRelay({
    store,
    tracker,
    owner: f.owner,
    domain: f.domain,
    approvals,
    service,
  });
  const attachment = await relay.attach({
    approvalProof: approvals.capture({ approvalId: "approval" }),
    authorizationVersion: 3,
  });
  t.after(async () => {
    for (const source of sources) source.close?.();
    try {
      await relay.close();
    } finally {
      tracker.close();
      await cleanup();
    }
  });
  return {
    ...f,
    store,
    tracker,
    relay,
    service,
    attachment,
    sources,
    options: {
      relay,
      attachment,
      service,
      owner: f.owner,
      domain: f.domain,
      startupInputs: {
        sourceCommit: "086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a",
        stableAdministratorInputs: true,
        independentConfigServer: "absent",
      },
      accountPredicate: {
        email: "fixture@example.invalid",
        planType: "plus",
        workspaceName: "fixture-workspace",
      },
      onChallenge() {},
    },
  };
}
