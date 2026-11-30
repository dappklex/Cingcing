import test from "node:test";
import assert from "node:assert/strict";
import { composeManagedClaudeRouting } from "../src/managed-claude-routing.mjs";

function route(name, seen, overrides = {}) {
  return {
    claims(projectId, chatId, messageId) {
      seen.push([name, "claims", projectId, chatId, messageId]);
      return overrides.claims?.(projectId, chatId, messageId) === true;
    },
    receive(projectId, event) {
      seen.push([name, "receive", projectId, event.messageId]);
      return { status: overrides.receiveStatus ?? name };
    },
    status(projectId) {
      seen.push([name, "status", projectId]);
      return overrides.status?.(projectId) ?? { status: "unavailable" };
    },
    unserved(projectId, event) {
      seen.push([name, "unserved", projectId, event.messageId]);
      return overrides.unserved?.(projectId, event) ?? null;
    },
    async withdraw(projectId) {
      seen.push([name, "withdraw", projectId]);
      return { route: name, projectId };
    },
    assertLedger() {
      seen.push([name, "assertLedger"]);
    },
    close() {
      seen.push([name, "close"]);
    },
  };
}

test("a retained Claude route and the anchor chat's record fence compose without either taking the other's sources", async () => {
  const seen = [];
  const q = route("q", seen, {
    claims: (projectId, chatId, messageId) =>
      projectId === "q" &&
      (messageId === "om_q_old" || messageId === "om_q_new"),
    status: (projectId) =>
      projectId === "q" ? { status: "active" } : { status: "unavailable" },
  });
  const p = route("p-suspended", seen, {
    claims: (projectId, chatId, messageId) =>
      projectId === "p" &&
      chatId === "oc_anchor" &&
      (messageId === "om_p_old" || messageId === "om_p_new"),
    status: (projectId) =>
      projectId === "p"
        ? {
            status: "suspended",
            code: "claude_handover_without_route",
            fenced: true,
          }
        : { status: "unavailable" },
    unserved: () => ({ status: "ignored" }),
  });
  const routing = composeManagedClaudeRouting({
    routing: q,
    suspended: p,
    projects: ["p"],
  });

  assert.deepEqual(routing.status("p"), {
    status: "suspended",
    code: "claude_handover_without_route",
    fenced: true,
  });
  assert.deepEqual(routing.status("q"), { status: "active" });
  assert.equal(routing.claims("p", "oc_anchor", "om_p_new"), true);
  assert.equal(routing.claims("p", "oc_anchor", "om_p_old"), true);
  assert.equal(routing.claims("q", "oc_q", "om_q_new"), true);
  assert.equal(
    routing.claims("q", "oc_q", "om_q_old"),
    true,
    "a retained old claim stays protected",
  );
  assert.equal(
    routing.claims("p", "oc_other", "om_p_other"),
    false,
    "only the anchor chat is fenced",
  );
  assert.equal(
    routing.claims("r", "oc_r", "om_r_new"),
    false,
    "an unrelated project is not claimed",
  );

  assert.deepEqual(await routing.receive("p", { messageId: "om_p_new" }), {
    status: "p-suspended",
  });
  assert.deepEqual(await routing.receive("q", { messageId: "om_q_new" }), {
    status: "q",
  });
  assert.deepEqual(routing.unserved("p", { messageId: "om_p_wait" }), {
    status: "ignored",
  });

  assert.deepEqual(await routing.withdraw("p"), {
    route: "p-suspended",
    projectId: "p",
  });
  assert.deepEqual(await routing.withdraw("q"), { route: "q", projectId: "q" });
  routing.assertLedger();
  await routing.close();
  assert.deepEqual(
    seen
      .filter(([name, action]) => action === "close")
      .map(([name]) => name)
      .sort(),
    ["p-suspended", "q"],
  );
});

test("a released or never-recorded anchor is not kept suspended by the composition", () => {
  const seen = [];
  const q = route("q", seen, {
    status: (projectId) =>
      projectId === "q" ? { status: "active" } : { status: "unavailable" },
  });
  const p = route("p-residual", seen, {
    claims: (projectId, chatId, messageId) =>
      projectId === "p" && chatId === "oc_anchor" && messageId === "om_p_old",
    status: (projectId) =>
      projectId === "p"
        ? { status: "suspended", fenced: false }
        : { status: "unavailable" },
  });
  const routing = composeManagedClaudeRouting({
    routing: q,
    suspended: p,
    projects: ["p"],
  });

  assert.equal(
    routing.claims("p", "oc_anchor", "om_p_after_withdrawal"),
    false,
  );
  assert.equal(
    routing.claims("p", "oc_anchor", "om_p_old"),
    true,
    "the old claim remains deduplicated",
  );
  assert.deepEqual(routing.status("q"), { status: "active" });
});
