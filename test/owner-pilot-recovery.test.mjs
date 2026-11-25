import test from "node:test";
import assert from "node:assert/strict";
import { assertPilotConnections } from "../scripts/release/owner-pilot-site.mjs";
import { connectionFaultCode, healthFault } from "../src/component-health.mjs";

test("the R4 degraded shape blocks login and a substituted ninth project cannot count as recovered", () => {
  const projects = Array.from({ length: 9 }, (_, i) => ({
    id: String(i), status: "active", connectionStatus: i < 4 ? "connected" : "error",
  }));
  const ids = projects.map(p => p.id);
  const state = { projects, worker: { lifecycle: "running", startup: "complete" } };
  assert.throws(() => assertPilotConnections(state, ids), /Pilot start blocked/);
  for (const p of projects) p.connectionStatus = "connected";
  assert.doesNotThrow(() => assertPilotConnections(state, ids));
  projects[8].id = "replacement";
  assert.throws(() => assertPilotConnections(state, ids), /Pilot start blocked/);
});

test("only bounded connection diagnostics reach persistent component health", () => {
  for (const code of ["WS_START_TIMEOUT", "WS_RETRY_START_TIMEOUT", "WS_READY_ACK_TIMEOUT", "BOT_IDENTITY_API_REFUSED", "CONNECTION_PREPARATION_FAILED"]) {
    const error = Object.assign(Error("private"), { connectionFault: code });
    assert.equal(healthFault("transport", connectionFaultCode(error), 6, 100).code, code);
  }
  assert.equal(connectionFaultCode({connectionFault:"private"}), "CONNECT_FAILED");
  assert.equal(connectionFaultCode({ get connectionFault() { throw Error(); } }), "CONNECT_FAILED");
});
