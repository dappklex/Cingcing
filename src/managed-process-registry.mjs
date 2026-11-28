// Service-only physical-process evidence for one fresh launch. The supplied
// managedExecutorState handle already binds runtimeOwner; no identity override,
// PID lookup, lease, restart adoption or caller-provided receipt is accepted.
import { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
const fail = (code) => {
  throw Object.assign(new Error(`Managed process: ${code}`), {
    code,
    outcome: "outcome_unknown",
  });
};
function shape(o, keys) {
  if (
    !o ||
    Object.getPrototypeOf(o) !== Object.prototype ||
    Reflect.ownKeys(o).some(
      (k) =>
        !keys.includes(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(o, k), "value"),
    )
  )
    fail("invalid_registry_arguments");
}
export function createManagedProcessRegistry(options) {
  shape(options, ["store", "enrollmentId", "launchId"]);
  const { store, enrollmentId, launchId } = options;
  // Obtaining the reservation here prevents attaching a new registry to an old
  // launch whose original ChildProcess handles have been lost on service restart.
  store.reserveLaunch({ enrollmentId, launchId });
  const children = new Map();
  let receipt,
    persistenceFailed = false;
  const orphan = () => {
    try {
      store.markOrphan({ launchId, code: "close_unconfirmed" });
    } catch {
      /* Durable launch intent still blocks the workspace. */
    }
  };
  return Object.freeze({
    track(info) {
      shape(info, ["role", "child"]);
      const { role, child } = info;
      if (
        !(child instanceof ChildProcess) ||
        !["probe", "app-server"].includes(role)
      )
        fail("invalid_registry_arguments");
      if (children.has(child)) fail("process_registry_failed");
      const entry = {
        key: randomUUID(),
        closed: false,
        recorded: false,
        spawnFailed: false,
      };
      children.set(child, entry);
      child.on("error", () => {
        if (!child.pid) entry.spawnFailed = true;
      });
      child.once("close", () => {
        entry.closed = true;
        if (!entry.recorded) {
          if (!child.pid && !entry.spawnFailed) {
            persistenceFailed = true;
            orphan();
          }
          return;
        }
        try {
          store.recordExit({
            launchId,
            processKey: entry.key,
            receiptId: randomUUID(),
          });
        } catch {
          persistenceFailed = true;
          orphan();
        }
      });
      if (receipt) {
        // Retain a late child too: a previously generated stop receipt must not
        // attest a newly observed live process, even when tracking is refused.
        persistenceFailed = true;
        orphan();
        try {
          child.kill("SIGTERM");
        } catch {}
        fail("process_registry_failed");
      }
      // spawn() may yield a child with no PID followed by error+close (ENOENT).
      // A durable launch intent covers that interval; never invent a PID row.
      if (!child.pid) return;
      try {
        store.recordProcess({
          launchId,
          processKey: entry.key,
          role,
          pid: child.pid,
        });
        entry.recorded = true;
      } catch {
        orphan();
        try {
          child.kill("SIGTERM");
        } catch {}
        fail("process_registry_failed");
      }
    },
    assertStopped(...args) {
      if (args.length) fail("invalid_registry_arguments");
      if (!children.size || [...children.values()].some((e) => !e.closed)) {
        orphan();
        fail("close_unconfirmed");
      }
      if (persistenceFailed) fail("process_registry_failed");
      receipt ??= Object.freeze({
        receiptId: randomUUID(),
        kind: "physical-process-stopped",
      });
      return { ...receipt };
    },
    // The proof that this launch never started a process: the registry is the
    // sole reservation owner of a launch it reserved itself, and it tracked no
    // child at all. Anything else — a tracked child, a receipt of another
    // kind, a persistence failure — is not that proof.
    assertNeverStarted(...args) {
      if (args.length) fail("invalid_registry_arguments");
      if (
        children.size ||
        persistenceFailed ||
        (receipt && receipt.kind !== "never-started")
      ) {
        orphan();
        fail("close_unconfirmed");
      }
      receipt ??= Object.freeze({
        receiptId: randomUUID(),
        kind: "never-started",
      });
      return { ...receipt };
    },
  });
}
