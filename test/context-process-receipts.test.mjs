import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { startContextProcess } from "../src/context-process.mjs";
const input = {
  scope: { projectId: "p", channelId: "c", agentId: "a" },
  input: {
    sourceKey: "s",
    targetAgentId: "a",
    actorId: "u",
    body: "synthetic",
  },
};
for (const mode of [
  "both",
  "neither",
  "extra-root",
  "null-error",
  "missing-outcome",
  "unknown-code",
  "timeout",
  "wrong-id",
  "send-callback",
  "send-throw",
  "disconnect",
  "exit",
  "error",
  "explicit-rejection",
])
  test(`sent mutation ${mode} receipt never invents a safe retry`, async (t) => {
    const child = new EventEmitter();
    Object.assign(child, {
      connected: true,
      pid: 123456,
      exitCode: null,
      signalCode: null,
    });
    let commits = 0;
    child.kill = () => true;
    child.send = (m, callback) => {
      if (m.action === "append") {
        if (mode !== "explicit-rejection") commits++;
        if (mode === "send-throw") throw Error("PRIVATE_SEND");
        callback?.(
          mode === "send-callback" ? Error("PRIVATE_SEND") : undefined,
        );
        queueMicrotask(() => {
          const result = { messageId: "persisted" };
          const error = {
            code: "context_control_failed",
            outcome: "not_submitted",
          };
          if (mode === "both")
            child.emit("message", { id: m.id, result, error });
          if (mode === "neither") child.emit("message", { id: m.id });
          if (mode === "extra-root")
            child.emit("message", { id: m.id, result, PRIVATE: "secret" });
          if (mode === "null-error")
            child.emit("message", { id: m.id, error: null });
          if (mode === "missing-outcome")
            child.emit("message", {
              id: m.id,
              error: { code: "store_unavailable" },
            });
          if (mode === "unknown-code")
            child.emit("message", {
              id: m.id,
              error: { code: "PRIVATE_SQLITE", outcome: "not_submitted" },
            });
          if (mode === "wrong-id")
            child.emit("message", { id: "foreign", result });
          if (mode === "explicit-rejection")
            child.emit("message", {
              id: m.id,
              error: { code: "input_budget", outcome: "not_submitted" },
            });
          if (["disconnect", "exit", "error"].includes(mode)) {
            child.connected = false;
            child.exitCode = 0;
            child.emit(mode, Error("PRIVATE_TRANSPORT"));
          }
        });
        return;
      }
      callback?.();
      queueMicrotask(() => {
        if (m.action === "init")
          child.emit("message", {
            id: m.id,
            result: { endpoint: "http://127.0.0.1:1" },
          });
        if (m.action === "close") {
          child.emit("message", { id: m.id, result: true });
          child.exitCode = 0;
          child.connected = false;
          child.emit("exit", 0);
        }
      });
    };
    const mock = t.mock.method(childProcess, "fork", () => child);
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
    const p = await startContextProcess({ databasePath: "/synthetic/db" });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = p.control("append", input);
    const assertion = assert.rejects(
      pending,
      (e) =>
        e.outcome ===
          (mode === "explicit-rejection"
            ? "not_submitted"
            : "outcome_unknown") && !e.message.includes("PRIVATE"),
    );
    await new Promise((r) => setImmediate(r));
    if (mode === "timeout" || mode === "wrong-id") t.mock.timers.tick(10000);
    try {
      await assertion;
      assert.equal(commits, mode === "explicit-rejection" ? 0 : 1);
    } finally {
      t.mock.timers.reset();
      await p.close();
    }
  });
