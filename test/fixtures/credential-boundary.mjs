// Synthetic temporary owner/journal only. Never imports the plugin entry point.
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { acquirePluginOwner } from "../../src/plugin-owner.mjs";
import { createCredentialBootstrapIssuer } from "../../src/credential-bootstrap.mjs";
import { createCredentialJournal } from "../../src/credential-journal.mjs";
import { createCredentialCompletionScope } from "../../src/credential-completion.mjs";
import { createTransportCredentials } from "../../src/transport-credentials.mjs";
import { Store, createProject } from "../../src/core.mjs";
import { createAuthorityTracker } from "../../src/authority-tracker.mjs";
export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
};
export async function fixture(t, options = {}) {
  const base =
    options.base ?? (await fs.mkdtemp(join(tmpdir(), "credential-boundary-")));
  const platform = {},
    migration = {},
    fresh = {};
  let qualificationHook = () => {};
  const resolver = createOwnerDomainResolver({
    verifyPlatformEvidence: (e) => {
      qualificationHook();
      return e === platform;
    },
    verifyMigrationEvidence: (e) => e === migration,
  });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: join(base, "namespace"),
    stateDirectory: join(base, options.state ?? "state"),
  });
  const qualification = resolver.qualifyOwnerDomain({
    domain,
    platformEvidence: platform,
    migrationEvidence: migration,
  });
  let journal, scope, credentials;
  const shutdown = {
    stopAdmission() {},
    async drainOwnedWork() {
      if (!options.skipScopeDrain) await scope?.drain();
      await journal?.drain();
    },
    async stopWsAndConfirm() {},
    async persistFinalFacts() {},
    async sealAndDrain() {
      journal?.seal();
      await journal?.drain();
    },
    assertReleaseReady() {},
  };
  const owner = await acquirePluginOwner({ domain, qualification, shutdown });
  const calls = { get: 0, set: 0, handoff: 0 };
  const values = new Map([
    ["app:p", "FAKE-A"],
    ["token:p", "FAKE-TOKEN"],
    ["onboarding-app:p", "FAKE-LIFECYCLE"],
  ]);
  const hostSecrets = options.hostSecrets ?? {
    async get(k) {
      calls.get++;
      return values.get(k) ?? null;
    },
    async set(k, v) {
      calls.set++;
      values.set(k, v);
    },
  };
  scope = createCredentialCompletionScope({ owner, domain, hostSecrets });
  const issuer = createCredentialBootstrapIssuer({
    verifyFreshNamespaceEvidence: (e) => e === fresh,
  });
  journal = createCredentialJournal({
    owner,
    domain,
    bootstrapIssuer: issuer,
    bootstrapProof: issuer.issue({ owner, domain, evidence: fresh }),
    completionVerifier: scope.verifyProof,
  });
  scope.bindJournal(journal);
  const store = new Store(
    join(base, options.state ?? "state", "authority.json"),
  );
  await store.load();
  await store.transact((s) =>
    s.projects.push(
      createProject({
        id: "p",
        name: "Fake",
        workspacePath: base,
        worktreeId: "w",
        terminalHandle: "t",
        appId: "fake-app",
        ownerId: "fake-owner",
      }),
    ),
  );
  const authority = createAuthorityTracker(store);
  credentials = createTransportCredentials({
    owner,
    journal,
    authority,
    hostSecrets,
    completionScope: scope,
  });
  const f = {
    base,
    owner,
    domain,
    journal,
    scope,
    credentials,
    store,
    authority,
    hostSecrets,
    calls,
    values,
    resolver,
    qualification,
    shutdown,
    setQualificationHook(fn) {
      qualificationHook = fn;
    },
  };
  f.cleanup = async () => {
    qualificationHook = () => {};
    authority.close();
    await owner.close();
    await fs.rm(base, { recursive: true, force: true });
  };
  t?.after(f.cleanup);
  return f;
}
