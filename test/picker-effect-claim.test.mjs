import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { assertAuthorityTrackerProofCurrent } from "../src/authority-tracker.mjs";
import { isPickerEffectClaimCurrent } from "../src/picker-effect-claim.mjs";
import { FeishuRestClient } from "../src/feishu-rest.mjs";
import { assertTransportCredentialLeaseLocallyCurrent } from "../src/transport-credentials.mjs";
import { deferred, fixture } from "./fixtures/credential-boundary.mjs";

for (const kind of ["card", "notice"]) {
  const changes = ["phase", "generation", "none"];
  if (kind === "notice")
    changes.push("predecessor-phase", "predecessor-generation");
  for (const change of changes) {
    test(`picker final dispatch ${kind} after credential wait with ${change} change`, async (t) => {
      const f = await fixture(t);
      const projectId = "p";
      const generation = 8;
      const claim = {
        id: "picker-operation",
        card: kind === "card" ? "sending" : "sent",
        cardGeneration: generation,
        notice: kind === "notice" ? "sending" : "pending",
        noticeGeneration: generation,
      };
      await f.store.transact((s) => {
        s.decisions.push({
          id: "picker-decision",
          projectId,
          pickerContinuation: claim,
        });
      });
      const authorityInput = {
        tracker: f.authority,
        proof: f.authority.capture(projectId),
        projectId,
      };
      const lease = await f.credentials.capture({
        projectId,
        authorityProof: authorityInput.proof,
      });
      const leaseInput = {
        credentials: f.credentials,
        owner: f.owner,
        lease,
        projectId,
      };
      const assertDispatch = () => {
        assertAuthorityTrackerProofCurrent(authorityInput);
        assertTransportCredentialLeaseLocallyCurrent(leaseInput);
        const marker = f.store.snapshot().decisions[0].pickerContinuation;
        assert.equal(marker.id, claim.id);
        if (!isPickerEffectClaimCurrent(marker, kind, generation))
          throw Error("Picker claim changed before dispatch");
      };
      assertDispatch();

      // Hold the real journal metadata read used by withValue. The intervening
      // Store commit changes one picker field and no project authority fields.
      const entered = deferred(),
        release = deferred();
      const open = fs.open;
      const journalFile = join(
        f.domain.namespaceRoot,
        "credential-intents.json",
      );
      let held = false,
        sdkCalls = 0;
      fs.open = async (...args) => {
        const handle = await open(...args);
        if (!held && args[0] === journalFile) {
          held = true;
          entered.resolve();
          await release.promise;
        }
        return handle;
      };
      const rest = new FeishuRestClient({
        appId: "fake-app",
        appSecret: "FAKE-A",
        sdk: {
          AppType: { SelfBuild: 0 },
          Client: class {
            im = {
              message: {
                patch() {
                  sdkCalls++;
                  return Promise.resolve({ code: 0 });
                },
                create() {
                  sdkCalls++;
                  return Promise.resolve({
                    code: 0,
                    data: { message_id: "confirmation" },
                  });
                },
              },
            };
          },
        },
        ownRequest(invoke) {
          assertDispatch();
          return f.credentials.withValue(lease, () => {
            assertDispatch();
            return invoke();
          });
        },
      });
      const dispatch =
        kind === "card"
          ? rest.updateCard({ messageId: "selection-card", card: {} })
          : rest.sendText({
              receiveId: "picker-chat",
              receiveIdType: "chat_id",
              text: "confirmed",
            });
      void dispatch.catch(() => {});
      try {
        await Promise.race([
          entered.promise,
          dispatch.then(() => {
            throw Error("SDK completed before credential barrier");
          }),
        ]);
        assert.equal(sdkCalls, 0);
        if (change !== "none") {
          const changedKind = change.startsWith("predecessor-") ? "card" : kind;
          const phase = change.endsWith("phase");
          const field = phase ? changedKind : `${changedKind}Generation`;
          const value = phase ? "uncertain" : generation + 1;
          await f.store.transact((s) => {
            s.decisions[0].pickerContinuation[field] = value;
          });
          assert.deepEqual(f.store.snapshot().decisions[0].pickerContinuation, {
            ...claim,
            [field]: value,
          });
        }
        assertAuthorityTrackerProofCurrent(authorityInput);
        assertTransportCredentialLeaseLocallyCurrent(leaseInput);
        release.resolve();
        if (change === "none") {
          assert.deepEqual(await dispatch, {
            messageId: kind === "card" ? "selection-card" : "confirmation",
          });
          assert.equal(sdkCalls, 1);
        } else {
          await dispatch.catch(() => {});
          assert.equal(sdkCalls, 0);
          await assert.rejects(dispatch);
        }
      } finally {
        release.resolve();
        await dispatch.catch(() => {});
        fs.open = open;
      }
    });
  }
}
