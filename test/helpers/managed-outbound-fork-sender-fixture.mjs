import assert from "node:assert/strict";
import { outboundFixture } from "./context-worker-outbound-fixture.mjs";
import { deferred } from "../fixtures/credential-boundary.mjs";
import { createCredentialBootstrapIssuer } from "../../src/credential-bootstrap.mjs";
import { createCredentialCompletionScope } from "../../src/credential-completion.mjs";
import { createCredentialJournal } from "../../src/credential-journal.mjs";
import {
  assertTransportCredentialLeaseLocallyCurrent,
  createTransportCredentials,
} from "../../src/transport-credentials.mjs";
import {
  createAuthorityTracker,
  assertAuthorityTrackerProofCurrent,
} from "../../src/authority-tracker.mjs";
import { assertManagedAuthorityAttachmentStore } from "../../src/managed-authority-relay.mjs";

import { createForkManagedOutboundSender } from "../../src/managed-outbound-fork-sender.mjs";

export async function senderFixture(
  t,
  {
    beforeDispatch,
    admissionBarrier,
    afterAdmission,
    sdkInvoke,
    preload,
    afterPassive,
  } = {},
) {
  const f = await outboundFixture(t, { preload });
  const { owner, domain, service, source } = f;
  const tracker = createAuthorityTracker(f.store);
  t.after(() => tracker.close());
  const projectId = "p",
    proof = tracker.capture(projectId);
  const hostSecrets = {
    async get() {
      return "OFFLINE-FAKE-A";
    },
    async set() {},
  };
  const scope = createCredentialCompletionScope({ owner, domain, hostSecrets });
  const fresh = Object.freeze({});
  const issuer = createCredentialBootstrapIssuer({
    verifyFreshNamespaceEvidence: (e) => e === fresh,
  });
  const journal = createCredentialJournal({
    owner,
    domain,
    bootstrapIssuer: issuer,
    bootstrapProof: issuer.issue({ owner, domain, evidence: fresh }),
    completionVerifier: scope.verifyProof,
  });
  scope.bindJournal(journal);
  const credentials = createTransportCredentials({
    owner,
    journal,
    authority: tracker,
    hostSecrets,
    completionScope: scope,
  });
  const lease = await credentials.capture({ projectId, authorityProof: proof });
  const entered = deferred(),
    sdkResult = deferred();
  const sdkCalls = [];
  const sdk = {
    Client: class FakeSdk {
      constructor({ appId, appSecret }) {
        assert.equal(appId, "app");
        assert.equal(appSecret, "OFFLINE-FAKE-A");
        this.im = {
          message: {
            create(request) {
              sdkCalls.push(request);
              entered.resolve();
              return sdkInvoke ? sdkInvoke() : sdkResult.promise;
            },
          },
        };
      }
    },
  };
  const assembly = {
    prepare(target, install) {
      return credentials.withValue(lease, (appSecret) =>
        install({ appId: target.appId, appSecret, sdk }),
      );
    },
    async admit(target, invoke) {
      await admissionBarrier?.();
      try {
        await credentials.withValue(lease, () => {
          beforeDispatch?.({ f, credentials, lease });
          invoke();
        });
      } finally {
        afterAdmission?.();
      }
    },
    assertDispatchCurrent() {
      // Trusted TEST assembly, not the future private Main connection producer.
      assertManagedAuthorityAttachmentStore({
        relay: f.relay,
        attachment: f.attachment,
        service,
        store: f.store,
      });

      assertAuthorityTrackerProofCurrent({ tracker, proof, projectId });
      assertTransportCredentialLeaseLocallyCurrent({
        credentials,
        lease,
        owner,
        projectId,
      });
      afterPassive?.();
    },
  };
  const sender = createForkManagedOutboundSender({
    owner,
    domain,
    service,
    source,
    assembly,
  });
  return {
    ...f,
    sender,
    sdkCalls,
    entered,
    sdkResult,
    credentials,
    lease,
    assembly,
  };
}
