// Offline trusted parent construction only. Captured factory closures, never
// caller-supplied evidence JSON, attest the owned worker's local cessation.
import { claimFeishuWsHostForRegistry } from "./feishu-ws-host.mjs";
const retained = new Set();
const MAX_HOSTS = 1024;
const failure = (code) =>
  Object.assign(new Error("Plugin WS cleanup unavailable"), { code });
const keys = [
  "state",
  "grade",
  "runId",
  "instanceId",
  "generation",
  "exitObserved",
  "terminationConfirmed",
  "exitCode",
];
function sameProof(proof, context) {
  return (
    proof &&
    Object.getPrototypeOf(proof) === Object.prototype &&
    Reflect.ownKeys(proof).length === keys.length &&
    keys.every((k) =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(proof, k) ?? {}, "value"),
    ) &&
    proof.runId === context.runId &&
    proof.instanceId === context.instanceId &&
    proof.generation === context.generation &&
    (proof.exitCode === null || Number.isInteger(proof.exitCode)) &&
    ((proof.state === "not_started" &&
      proof.grade === "unconfirmed" &&
      proof.exitObserved === false &&
      proof.terminationConfirmed === false &&
      proof.exitCode === null) ||
      (proof.state === "disposed" &&
        proof.grade === "isolated_worker_terminated" &&
        proof.exitObserved === true &&
        proof.terminationConfirmed === true &&
        Number.isInteger(proof.exitCode)))
  );
}
export function createPluginWsRegistry() {
  const identity = Object.freeze(Object.create(null)),
    entries = new Map();
  const record = { entries, identity };
  let phase = "active",
    closing;
  return Object.freeze({
    track(host) {
      if (phase !== "active") throw failure("ws_registry_draining");
      if (entries.has(host)) return;
      if (entries.size >= MAX_HOSTS) throw failure("ws_registry_capacity");
      const captured = claimFeishuWsHostForRegistry(host, identity);
      const proof = captured.getDisposalEvidence();
      entries.set(host, {
        captured,
        context: {
          runId: proof.runId,
          instanceId: proof.instanceId,
          generation: proof.generation,
        },
      });
      retained.add(record);
    },
    stopAndConfirm() {
      if (closing) return closing;
      let fulfill, reject;
      closing = new Promise((yes, no) => {
        fulfill = yes;
        reject = no;
      });
      void closing.catch(() => {});
      phase = "draining"; // All real captured disposals fence startup before awaiting.
      // Publish the join before invoking even trusted worker termination hooks.
      void Promise.all(
        [...entries.values()].map(async (entry) => {
          const disposed = await entry.captured.dispose();
          const current = entry.captured.getDisposalEvidence();
          if (
            !sameProof(disposed, entry.context) ||
            !sameProof(current, entry.context) ||
            disposed.state !== current.state
          )
            throw failure("ws_cleanup_unconfirmed");
        }),
      ).then(
        () => {
          phase = "stopped";
          retained.delete(record);
          fulfill();
        },
        () => {
          phase = "failed";
          retained.add(record);
          reject(failure("ws_cleanup_unconfirmed"));
        },
      );
      return closing;
    },
    isStopped: () => phase === "stopped",
  });
}
