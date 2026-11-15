import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../src/core.mjs";
const at = Date.parse;
function fixture() {
  return {
    projects: [
      { id: "a", status: "active" },
      { id: "b", status: "active" },
      { id: "c", status: "active" },
      { id: "own", status: "active", progressDailyBudget: 24 },
    ],
    messages: [],
    settings: {
      timezone: "Asia/Shanghai",
      quietStart: 22,
      quietEnd: 8,
      dailyBudget: 10,
    },
  };
}
function sent(s, projectId, n, when) {
  for (let i = 0; i < n; i++)
    s.messages.push({
      projectId,
      direction: "outbound",
      status: "sent",
      purpose: "progress",
      urgency: "normal",
      sentAt: when,
    });
}
function decide(
  s,
  p = s.projects[0],
  now = at("2026-11-15T12:46:00Z"),
  urgency = "normal",
  purpose = "progress",
) {
  assert.equal(
    typeof core.notificationPolicyDecision,
    "function",
    "Core must expose the shared pure reason producer",
  );
  const result = core.notificationPolicyDecision(s, p, urgency, now, purpose);
  assert.equal(core.canNotify(s, p, urgency, now, purpose), result.eligible);
  return result;
}
test("legacy shared10 and own24 quotas are inert and do not delay policy eligibility", () => {
  const s = fixture(),
    now = at("2026-11-15T12:46:00Z");
  sent(s, "a", 4, now);
  sent(s, "b", 3, now);
  sent(s, "c", 3, now);
  sent(s, "own", 24, now);
  for (const p of s.projects)
    assert.deepEqual(decide(s, p, now), {
      eligible: true,
      reason: "eligible",
      nextPolicyEligibleAt: now,
    });
  s.messages = s.messages.filter((m) => m.projectId !== "own");
  assert.equal(decide(s, s.projects[3], now).reason, "eligible");
  assert.equal(decide(s).reason, "eligible");
  s.messages = s.messages.filter((m) => m.projectId !== "c");
  assert.equal(decide(s).reason, "eligible");
});
test("quiet timezone boundary is exact and not an actual scheduler promise", () => {
  const s = fixture(),
    now = at("2026-11-15T14:00:00Z");
  assert.deepEqual(decide(s, s.projects[0], now), {
    eligible: false,
    reason: "quiet_hours",
    nextPolicyEligibleAt: at("2026-11-16T00:00:00Z"),
  });
  assert.equal(
    decide(s, s.projects[0], at("2026-11-16T00:00:00Z")).eligible,
    true,
  );
  assert.equal(
    decide(s, s.projects[0], at("2026-11-15T13:59:59.999Z")).eligible,
    true,
  );
});
test("snooze and DND priority and combined future constraints use the same policy rules", () => {
  const s = fixture(),
    now = at("2026-11-15T12:46:00Z"),
    p = s.projects[0];
  p.snoozedUntil = now + 1000;
  s.settings.dndUntil = at("2026-11-15T15:00:00Z");
  assert.deepEqual(decide(s, p, now), {
    eligible: false,
    reason: "snoozed",
    nextPolicyEligibleAt: at("2026-11-16T00:00:00Z"),
  });
  p.snoozedUntil = now;
  assert.equal(decide(s, p, now).reason, "dnd");
  s.settings.dndUntil = now;
  assert.deepEqual(decide(s, p, now), {
    eligible: true,
    reason: "eligible",
    nextPolicyEligibleAt: now,
  });
});
test("reply exemption follows existing purpose policy, never infers a reply from text or replyTo", () => {
  const s = fixture(),
    now = at("2026-11-15T15:00:00Z"),
    p = s.projects[0];
  sent(s, "a", 10, now);
  p.snoozedUntil = now + 1000;
  s.settings.dndUntil = now + 1000;
  for (const purpose of ["reply", "decision", "introduction"])
    assert.equal(decide(s, p, now, "normal", purpose).eligible, true);
  s.messages.push({
    status: "queued",
    replyTo: "not-origin-proof",
    purpose: "progress",
  });
  assert.equal(decide(s, p, now).reason, "snoozed");
  assert.equal(decide(s, p, now, "urgent").reason, "snoozed");
  p.snoozedUntil = null;
  assert.equal(decide(s, p, now, "urgent").eligible, true);
  p.status = "paused";
  assert.deepEqual(decide(s, p, now, "urgent", "reply"), {
    eligible: false,
    reason: "inactive",
    nextPolicyEligibleAt: null,
  });
});
test("quiet opening follows actual DST transitions without any budget-day delay", () => {
  for (const [now, next] of [
    ["2026-03-08T06:30:00Z", "2026-03-08T12:00:00Z"],
    ["2026-11-01T05:30:00Z", "2026-11-01T13:00:00Z"],
  ]) {
    const s = fixture();
    s.settings = {
      timezone: "America/New_York",
      quietStart: 22,
      quietEnd: 8,
      dailyBudget: 1,
    };
    sent(s, "a", 1, at(now));
    assert.equal(
      decide(s, s.projects[0], at(now)).nextPolicyEligibleAt,
      at(next),
    );
  }
});
test("quiet interval within a day and non-hour timezone compute the next policy opening", () => {
  const s = fixture();
  s.settings = {
    timezone: "Asia/Kathmandu",
    quietStart: 9,
    quietEnd: 17,
    dailyBudget: 10,
  };
  assert.equal(
    decide(s, s.projects[0], at("2026-11-15T04:00:00Z")).nextPolicyEligibleAt,
    at("2026-11-15T11:15:00Z"),
  );
});
test("unknown timing and invalid policy cannot expose arbitrary policy strings or claim a deadline", () => {
  const s = fixture(),
    now = at("2026-11-15T12:46:00Z");
  s.settings.dndUntil = Infinity;
  assert.deepEqual(decide(s), {
    eligible: false,
    reason: "dnd",
    nextPolicyEligibleAt: null,
  });
  s.settings = { timezone: "PRIVATE_INVALID_ZONE" };
  assert.deepEqual(
    core.notificationPolicyDecision(s, s.projects[0], "normal", now),
    { eligible: false, reason: "policy_unknown", nextPolicyEligibleAt: null },
  );
  assert.throws(
    () => core.canNotify(s, s.projects[0], "normal", now),
    RangeError,
  );
});
test("history status and legacy quota metadata never gate eligibility or mutate the snapshot", () => {
  const s = fixture(),
    now = at("2026-11-15T12:46:00Z");
  sent(s, "a", 9, now);
  for (const status of ["queued", "uncertain", "sending"])
    s.messages.push({
      projectId: "a",
      status,
      direction: "outbound",
      sentAt: now,
    });
  for (const purpose of ["reply", "decision", "introduction"])
    s.messages.push({
      status: "sent",
      direction: "outbound",
      purpose,
      sentAt: now,
    });
  s.messages.push({
    status: "sent",
    direction: "outbound",
    urgency: "urgent",
    sentAt: now,
  });
  const before = structuredClone(s);
  assert.equal(decide(s).eligible, true);
  assert.deepEqual(s, before);
  s.messages.push({
    direction: "outbound",
    status: "sent",
    sentAt: now,
    createdAt: now - 864e5,
  });
  assert.equal(decide(s).reason, "eligible");
});
