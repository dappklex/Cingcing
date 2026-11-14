// Trusted parent assembly only. Qualification is not ownership: every required
// listener must actually bind before any Owner is published. No production wiring.
import net from "node:net";
import { performance } from "node:perf_hooks";
import { assertOwnerDomainQualification } from "./plugin-owner-domain.mjs";
const retained = new Set();
const names = [
  "stopAdmission",
  "drainOwnedWork",
  "stopWsAndConfirm",
  "persistFinalFacts",
  "sealAndDrain",
  "assertReleaseReady",
];
const failure = (code) =>
  Object.assign(new Error("Plugin owner unavailable"), { code });
const exact = (value, keys) =>
  value &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).length === keys.length &&
  keys.every(
    (key) =>
      Object.hasOwn(value, key) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"),
  );
function consume(value) {
  if (value == null) return;
  try {
    void Promise.prototype.then.call(
      value,
      () => {},
      () => {},
    );
    return;
  } catch {}
  try {
    const then = value.then;
    if (typeof then === "function")
      void new Promise((resolve, reject) =>
        Reflect.apply(then, value, [resolve, reject]),
      ).catch(() => {});
  } catch {}
}
function synchronous(fn) {
  try {
    const result = fn();
    if (result !== undefined) {
      consume(result);
      throw failure("owner_cleanup_unconfirmed");
    }
  } catch (error) {
    consume(error);
    throw failure("owner_cleanup_unconfirmed");
  }
}
async function asynchronous(fn) {
  let result;
  try {
    result = fn();
    if (result == null || typeof result.then !== "function") {
      consume(result);
      throw failure("owner_cleanup_unconfirmed");
    }
    if ((await result) !== undefined)
      throw failure("owner_cleanup_unconfirmed");
  } catch (error) {
    consume(result); // Including native rejection hidden behind a throwing then getter.
    consume(error);
    throw failure("owner_cleanup_unconfirmed");
  }
}
function beginDrain(record) {
  if (record.phase !== "owned") return;
  record.phase = "draining"; // Fence before any hook or await, including failures.
  try {
    synchronous(record.shutdown.stopAdmission);
  } catch {
    record.stopFailed = true;
  }
}
function startupFinished(record) {
  if (!record.published && record.entries.every((entry) => entry.closed))
    retained.delete(record);
}
function closeEntry(entry) {
  if (entry.closed) return Promise.resolve();
  if (entry.closing) return entry.closing;
  entry.closing = new Promise((resolve, reject) => {
    let acknowledged = false;
    entry.checkClose = () => {
      if (acknowledged && entry.closed) resolve();
    };
    try {
      entry.server.close((error) => {
        if (error) {
          reject(failure("owner_cleanup_unconfirmed"));
          return;
        }
        acknowledged = true;
        entry.checkClose();
      });
    } catch {
      reject(failure("owner_cleanup_unconfirmed"));
    }
  });
  return entry.closing;
}
function cleanupStartup(record) {
  for (const entry of record.entries) {
    // A pending listen can still produce a late listening event. Do not confuse
    // close(ERR_SERVER_NOT_RUNNING) now with proof that it can never bind later.
    if (entry.settled && !entry.closed) void closeEntry(entry).catch(() => {});
  }
  startupFinished(record);
}
function bind(record, port, abort) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.destroy(); // No data listener, identity response or retained client.
    });
    const entry = { server, settled: false, closed: false, closing: null };
    record.entries.push(entry);
    server.on("close", () => {
      entry.closed = true;
      entry.checkClose?.();
      if (!record.published && !record.aborted)
        abort(failure("owner_bind_failed"));
      if (
        record.published &&
        !record.releasing &&
        record.phase !== "released"
      ) {
        record.unexpectedClose = true;
        beginDrain(record);
      }
      startupFinished(record);
    });
    server.on("error", (error) => {
      if (record.published) {
        beginDrain(record);
        return;
      }
      entry.settled = true;
      const safe = failure(
        error?.code === "EADDRINUSE" ? "owner_busy" : "owner_bind_failed",
      );
      abort(safe);
      reject(safe);
    });
    server.on("listening", () => {
      entry.settled = true;
      if (record.aborted) {
        cleanupStartup(record);
        return;
      }
      resolve();
    });
    try {
      server.listen({ host: "127.0.0.1", port, exclusive: true });
    } catch {
      const safe = failure("owner_bind_failed");
      abort(safe);
      reject(safe);
    }
  });
}
export async function acquirePluginOwner(input) {
  const expires = performance.now() + 10000;
  const assertInTime = () => {
    if (performance.now() >= expires) throw failure("owner_bind_failed");
  };
  if (
    !exact(input, ["domain", "qualification", "shutdown"]) ||
    !exact(input.shutdown, names) ||
    names.some((name) => typeof input.shutdown[name] !== "function")
  )
    throw failure("owner_capability_unavailable");
  const { domain, qualification, shutdown } = input;
  assertOwnerDomainQualification({ domain, qualification });
  // Snapshot trusted functions before any await; no mutable hook replacement.
  const callbacks = Object.fromEntries(
    names.map((name) => [name, shutdown[name].bind(shutdown)]),
  );
  for (const old of retained)
    if (old.ports.some((port) => domain.ports.includes(port)))
      throw failure("owner_busy");
  const record = {
    ports: domain.ports,
    entries: [],
    phase: "acquiring",
    published: false,
    aborted: false,
    releasing: false,
    unexpectedClose: false,
    stopFailed: false,
    shutdown: callbacks,
    closing: null,
  };
  assertInTime();
  retained.add(record);
  let rejectAcquisition;
  const stopped = new Promise((_, reject) => (rejectAcquisition = reject));
  const abort = (error) => {
    if (record.aborted) return;
    record.aborted = true;
    record.phase = "failed";
    rejectAcquisition(error);
    cleanupStartup(record);
  };
  const deadline = setTimeout(
    () => abort(failure("owner_bind_failed")),
    Math.max(0, expires - performance.now()),
  );
  try {
    for (const port of domain.ports) {
      assertInTime();
      assertOwnerDomainQualification({ domain, qualification });
      await Promise.race([bind(record, port, abort), stopped]);
      if (record.aborted) throw failure("owner_bind_failed");
      assertInTime();
      assertOwnerDomainQualification({ domain, qualification });
    }
    if (record.entries.some((entry) => entry.closed || !entry.server.listening))
      throw failure("owner_bind_failed");
    assertInTime();
    record.published = true;
    record.phase = "owned";
  } catch (error) {
    abort(error);
    // 'stopped' may be rejected before the first race when qualification changes.
    void stopped.catch(() => {});
    throw failure(
      [
        "owner_busy",
        "owner_capability_unavailable",
        "owner_canonicalization_failed",
      ].includes(error?.code)
        ? error.code
        : "owner_bind_failed",
    );
  } finally {
    clearTimeout(deadline);
  }
  const owner = Object.freeze({
    assertActive() {
      if (record.phase !== "owned") throw failure("owner_not_active");
      try {
        assertOwnerDomainQualification({ domain, qualification });
      } catch {
        beginDrain(record);
        throw failure("owner_not_active");
      }
      // Trusted qualification hooks can synchronously begin drain or close.
      if (record.phase !== "owned") throw failure("owner_not_active");
    },
    beginDrain() {
      beginDrain(record);
    },
    close() {
      if (record.closing) return record.closing;
      let fulfill, reject;
      record.closing = new Promise((resolve, fail) => {
        fulfill = resolve;
        reject = fail;
      });
      // Publish the join promise before the synchronous admission hook, which
      // can reenter close. Run drain hooks only after that hook has returned.
      beginDrain(record);
      void Promise.resolve()
        .then(async () => {
          if (record.stopFailed || record.unexpectedClose)
            throw failure("owner_cleanup_unconfirmed");
          await asynchronous(record.shutdown.drainOwnedWork);
          await asynchronous(record.shutdown.stopWsAndConfirm);
          await asynchronous(record.shutdown.persistFinalFacts);
          await asynchronous(record.shutdown.sealAndDrain);
          synchronous(record.shutdown.assertReleaseReady);
          if (record.unexpectedClose)
            throw failure("owner_cleanup_unconfirmed");
          record.releasing = true;
          await Promise.all(record.entries.map(closeEntry));
          record.phase = "released";
          retained.delete(record);
        })
        .then(fulfill, reject);
      return record.closing;
    },
  });
  record.owner = owner; // Retain the private capability even if its caller drops it.
  return owner;
}
