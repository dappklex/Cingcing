// Bundled BY test/claude-credential-entry-bundle.test.mjs — never imported
// from source by a running test. The packaged atomic entry composes its
// owner domain wholly inside its own bundle (owner-pilot-entry.mjs) and
// refuses a domain composed by any other module copy, so the atomic face
// can only be exercised on a built artifact from within one. This entry
// mirrors that composition shape without its production gates, exports the
// trusted constructors so the harness shares the same copies, and inherits
// the runtime URL import of claude-managed.mjs from src/main.mjs — the
// emission under test.
import {
  createAtomicPlugin,
  createIsolatedFeishuAdapter,
} from "../../src/main.mjs";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { createCredentialBootstrapIssuer } from "../../src/credential-bootstrap.mjs";

export {
  createOwnerDomainResolver,
  createCredentialBootstrapIssuer,
  createIsolatedFeishuAdapter,
};

export async function boot(host, input) {
  const resolver = createOwnerDomainResolver({
    verifyPlatformEvidence: (e) => e === input.platformEvidence,
    verifyMigrationEvidence: (e) => e === input.migrationEvidence,
  });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: input.namespaceOwnerRoot,
    stateDirectory: input.stateDirectory,
  });
  const qualification = resolver.qualifyOwnerDomain({
    domain,
    platformEvidence: input.platformEvidence,
    migrationEvidence: input.migrationEvidence,
  });
  const issuer = createCredentialBootstrapIssuer({
    verifyFreshNamespaceEvidence: (e) => e === input.freshEvidence,
  });
  return createAtomicPlugin(
    host,
    {
      domain,
      qualification,
      projectBaseDirectory: input.projectBaseDirectory,
      bootstrapIssuer: issuer,
      issueBootstrapProof: (owner) =>
        issuer.issue({ owner, domain, evidence: input.freshEvidence }),
      connectionFactory: input.connectionFactory,
    },
    input.options,
  );
}
