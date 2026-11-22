// Trusted parent construction only. This tracks owned writes, not authorization
// to begin business/credential work. No timeout is cessation or cleanup proof.
const retained = new Set();
const failure = (code) =>
  Object.assign(new Error("Plugin writer unavailable"), { code });
const refused = (code) => {
  const result = Promise.reject(failure(code));
  void result.catch(() => {});
  return result;
};
export function createPluginWriteGate() {
  let draining = false,
    sealed = false,
    failed = false,
    sealing;
  const writes = new Set();
  const record = { writes };
  function runWrite(fn) {
    if (sealed) return refused("writer_sealed");
    if (failed) return refused("writer_cleanup_unconfirmed");
    if (typeof fn !== "function") return refused("writer_unavailable");
    let yes, no;
    const outcome = new Promise((resolve, reject) => {
      yes = resolve;
      no = reject;
    });
    void outcome.catch(() => {});
    const write = { outcome, fn, operation: null, state: "pending" };
    writes.add(write);
    retained.add(record); // Before fn or a then getter can reenter seal.
    // Resolving with a value may itself assimilate a thenable. Keep ownership
    // until the actual returned promise fulfills, not merely until resolve runs.
    void outcome.then(
      () => {
        if (write.state !== "pending") return;
        write.state = "complete";
        writes.delete(write);
        if (!writes.size && !failed) retained.delete(record);
      },
      () => {
        failed = true;
        write.state = "failed";
      },
    );
    const settle = (ok, value) => {
      if (write.state !== "pending") return;
      if (!ok) {
        failed = true;
        write.state = "failed";
        no(failure("writer_cleanup_unconfirmed"));
        return;
      }
      yes(value);
    };
    try {
      const value = fn();
      write.operation = value;
      let native = false;
      try {
        const observed = Promise.prototype.then.call(
          value,
          (v) => settle(true, v),
          () => settle(false),
        );
        void observed.catch(() => {});
        native = true;
      } catch {}
      if (!native)
        void Promise.resolve(value).then(
          (v) => settle(true, v),
          () => settle(false),
        );
    } catch {
      settle(false);
    }
    return outcome;
  }
  async function drain() {
    while (true) {
      if (failed) throw failure("writer_cleanup_unconfirmed");
      const pending = [...writes].map((w) => w.outcome);
      if (!pending.length) return;
      await Promise.all(pending);
    }
  }
  return Object.freeze({
    assertAdmission() {
      if (draining || sealed) throw failure("writer_draining");
      if (failed) throw failure("writer_cleanup_unconfirmed");
    },
    beginDrain() {
      draining = true;
    },
    runWrite,
    drain() {
      const result = drain();
      void result.catch(() => {});
      return result;
    },
    sealAndDrain() {
      sealed = true;
      draining = true; // Synchronous fence, before the first await.
      if (!sealing) {
        sealing = drain();
        void sealing.catch(() => {});
      }
      return sealing;
    },
    isSealed: () => sealed,
  });
}
