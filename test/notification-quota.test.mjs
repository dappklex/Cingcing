import test from "node:test";
import assert from "node:assert/strict";
import { canNotify, communicationPolicy } from "../src/core.mjs";
const now = Date.parse("2026-11-15T12:46:00Z");
function fixture() {
  const p = { id: "p", status: "active" };
  return {
    p,
    s: {
      projects: [p],
      messages: [],
      settings: { timezone: "Asia/Shanghai", quietStart: 22, quietEnd: 8 },
    },
  };
}
test("exhausted shared0/10 and own24 or other daily metadata never gates normal progress", () => {
  for (const dailyBudget of [0, 10, 24])
    for (const own of [undefined, 1, 24, 96]) {
      const { p, s } = fixture();
      s.settings.dailyBudget = dailyBudget;
      if (own !== undefined) p.progressDailyBudget = own;
      s.messages = Array.from({ length: 1000 }, (_, i) => ({
        projectId: i % 2 ? "p" : "other",
        direction: "outbound",
        status: "sent",
        purpose: "progress",
        urgency: "normal",
        sentAt: now,
      }));
      assert.equal(
        canNotify(s, p, "normal", now, "progress"),
        true,
        `legacy metadata ${dailyBudget}/${own} must be inert`,
      );
    }
});
test("normal notification policy no longer reads message history or quota project buckets", () => {
  const { p, s } = fixture();
  p.progressDailyBudget = 24;
  let reads = 0;
  for (const key of ["messages", "projects"])
    Object.defineProperty(s, key, {
      get() {
        reads++;
        throw Error("SYNTHETIC_HISTORY_MUST_NOT_BE_READ");
      },
    });
  assert.equal(canNotify(s, p, "normal", now), true);
  assert.equal(reads, 0);
});
test("removing quotas preserves active reply urgent snooze DND and quiet ordering", () => {
  const { p, s } = fixture();
  s.settings.dailyBudget = 0;
  p.progressDailyBudget = 24;
  p.snoozedUntil = now + 1;
  s.settings.dndUntil = now + 1;
  assert.equal(canNotify(s, p, "normal", now), false);
  assert.equal(canNotify(s, p, "urgent", now), false);
  assert.equal(canNotify(s, p, "normal", now, "reply"), true);
  p.snoozedUntil = null;
  assert.equal(canNotify(s, p, "urgent", now), true);
  assert.equal(canNotify(s, p, "normal", now), false);
  s.settings.dndUntil = now;
  assert.equal(canNotify(s, p, "normal", now), true);
  assert.equal(
    canNotify(s, p, "normal", Date.parse("2026-11-15T15:00:00Z")),
    false,
  );
  p.status = "paused";
  assert.equal(canNotify(s, p, "urgent", now, "reply"), false);
});
test("check report and remind durations remain independent and unchanged", () => {
  assert.deepEqual(communicationPolicy("focus"), {
    checkMs: 900000,
    reportMs: 7200000,
    remindMs: 14400000,
  });
  assert.deepEqual(communicationPolicy("standard"), {
    checkMs: 3600000,
    reportMs: 28800000,
    remindMs: 86400000,
  });
  assert.deepEqual(communicationPolicy("routine"), {
    checkMs: 21600000,
    reportMs: 604800000,
    remindMs: 604800000,
  });
});
