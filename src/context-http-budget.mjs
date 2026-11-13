// Shared HTTP request lifetime, starting at Node's request event (complete
// headers), before authentication/body consumption. Parser/TCP admission before
// that event is outside this budget. Timers cannot preempt blocking JS/SQLite;
// assertActive also checks elapsed monotonic time before any data is returned.
export function createContextHttpBudget() {
  const active = new Set();
  let closed = false;
  function end(req, res, status, body, forceClose = false) {
    if (res.destroyed || res.writableEnded) return;
    const close = forceClose || !req.complete;
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(close ? { connection: "close" } : {}),
    });
    res.end(JSON.stringify(body));
    if (close) {
      // Flush the small error if possible, but never wait for an uncooperative
      // reader/body. Closing the socket also terminates a pending body iterator.
      const socket = req.socket;
      setImmediate(() => socket.destroy());
    }
  }
  return {
    admit(req, res) {
      if (closed || active.size >= 32) {
        end(
          req,
          res,
          503,
          { error: closed ? "service_closed" : "context_capacity_reached" },
          true,
        );
        return null;
      }
      const controller = new AbortController(),
        deadline = performance.now() + 5000;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        active.delete(lease);
        req.removeListener("aborted", disconnected);
        res.removeListener("close", disconnected);
        res.removeListener("finish", release);
      };
      const disconnected = () => {
        if (released) return;
        controller.abort();
        release();
      };
      const stop = (reason) => {
        if (released) return;
        controller.abort();
        end(req, res, 503, { error: reason }, true);
        release();
      };
      const timer = setTimeout(() => stop("context_request_timeout"), 5000);
      const lease = {
        signal: controller.signal,
        assertActive() {
          if (performance.now() >= deadline) stop("context_request_timeout");
          if (released || controller.signal.aborted)
            throw Object.assign(new Error("context_request_stopped"), {
              code: "context_request_stopped",
            });
        },
        reply(status, body) {
          if (!controller.signal.aborted) end(req, res, status, body);
        },
        stop,
      };
      active.add(lease);
      req.once("aborted", disconnected);
      res.once("close", disconnected);
      res.once("finish", release);
      // Retain harmless error observers after release: late reset/error events
      // must not become unhandled EventEmitter errors. They own no active slot.
      req.on("error", disconnected);
      res.on("error", disconnected);
      return lease;
    },
    close() {
      closed = true;
      for (const lease of [...active]) lease.stop("service_closed");
    },
  };
}
