// The daily retrospective's first slice as pure facts: the day projection over
// already-authorised, already-redacted evidence (opportunity denominators,
// send/deliver/outcome layers, answer-rate only over answer-required tasks,
// duplicates and misroutes counted separately, never merged into success or
// failure), the improvement ledger (deterministic keys, cross-day recurrence,
// same-calibre retests, recurrence reopen, coverage gaps block closing), the
// redaction fence, and the read-only adapters that project the existing
// surfaces (state snapshot + managed-claude ledger) into that shape.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  EVIDENCE_TIERS,
  assertRedacted,
  assembleSnapshot,
  buildImprovementLedger,
  dayRange,
  projectDay,
  renderDailyReport,
} from "../src/daily-retrospective.mjs";
import { privateWrite } from "../scripts/daily-retrospective.mjs";
import {
  buildAliases,
  buildLiveSnapshot,
  readLedgerEvents,
  readStateEvents,
} from "../src/daily-retrospective-live.mjs";

const TZ = "Asia/Shanghai";
// 2026-11-29 in Shanghai: a day that starts 2026-11-28T16:00Z and ends
// 2026-11-29T16:00Z. Events near both edges pin the timezone isolation.
const at = (iso) => new Date(iso).getTime();
const DAY = "2026-11-29";
const base = (overrides = {}) => ({
  chain: "B",
  type: "claim",
  project: "project-1",
  environment: "production",
  version: "p2-43ff618",
  at: at("2026-11-29T03:00:00+08:00"),
  tier: "T1",
  dedupKey: "k1",
  ...overrides,
});

// ---------------------------------------------------------------- day projection

test("a claim is an actually-taken source; a redelivered duplicate is counted, not a new claim", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ dedupKey: "claim:a" }),
      base({ at: at("2026-11-29T09:00:00+08:00"), dedupKey: "claim:a" }),
      base({ dedupKey: "claim:b" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.claims, 2);
  assert.equal(bucket.chainB.duplicates, 1);
  assert.deepEqual(day.totals.chainB.claims, 2);
});

test("send, delivered and outcome are separate layers: a delivered reply whose turn ended uncertain is not a success", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "send-attempt", dedupKey: "s1", tier: "T1" }),
      base({ type: "delivered", dedupKey: "s1", tier: "T2" }),
      base({ type: "turn-settled", dedupKey: "t1", outcome: "uncertain", tier: "T1" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.sends, 1);
  assert.equal(bucket.chainB.delivered, 1);
  assert.deepEqual(bucket.chainB.turnOutcomes, { uncertain: 1 });
  assert.equal(bucket.chainB.settledCompleted, 0);
});

test("a send attempt without a receipt is never delivered; an uncertain send is unknown, not failed", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "send-attempt", dedupKey: "s1" }),
      base({ type: "send-uncertain", dedupKey: "s1", tier: "T1" }),
      base({ type: "send-attempt", dedupKey: "s2" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.sends, 2);
  assert.equal(bucket.chainB.delivered, 0);
  assert.equal(bucket.chainB.sendUncertain, 1);
  assert.equal(bucket.chainB.sendFailed, 0);
});

test("a duplicate delivery receipt is counted, not a second delivery", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "send-attempt", dedupKey: "s1" }),
      base({ type: "delivered", dedupKey: "s1", tier: "T2" }),
      base({ type: "delivered", dedupKey: "s1", tier: "T2" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.delivered, 1);
  assert.equal(bucket.chainB.duplicates, 1);
});

test("user silence on ordinary replies is neither failure nor unknown: no answer denominator exists for them", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "send-attempt", dedupKey: "s1" }),
      base({ type: "delivered", dedupKey: "s1", tier: "T2" }),
      base({ type: "turn-settled", dedupKey: "t1", outcome: "completed", tier: "T2" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.cards.issued, 0);
  assert.equal(bucket.chainB.cards.responseRate, null);
  assert.equal(bucket.chainB.cards.unanswered, 0);
  assert.deepEqual(bucket.chainB.turnOutcomes, { completed: 1 });
});

test("the answer rate counts only answer-required cards that were delivered; silence until expiry is unanswered, not failure", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "card-issued", dedupKey: "c1", answerRequired: true, tier: "T1" }),
      base({ type: "delivered", dedupKey: "c1", tier: "T2", answerRequired: true }),
      base({ type: "card-answered", dedupKey: "c1", tier: "T2", answerRequired: true }),
      base({ type: "card-issued", dedupKey: "c2", answerRequired: true, tier: "T1" }),
      base({ type: "delivered", dedupKey: "c2", tier: "T2", answerRequired: true }),
      base({
        type: "card-closed-unanswered",
        dedupKey: "c2",
        tier: "T1",
        answerRequired: true,
        closure: "expired",
      }),
      base({ type: "card-issued", dedupKey: "c3", answerRequired: true, tier: "T1" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.deepEqual(bucket.chainB.cards, {
    issued: 3,
    delivered: 2,
    answered: 1,
    unanswered: 1,
    closedWithoutAnswerOther: 0,
    pending: 1,
    responseRate: 0.5,
  });
});

test("a card that was never delivered is outside the answer-rate denominator", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "card-issued", dedupKey: "c1", answerRequired: true }),
      base({
        type: "card-closed-unanswered",
        dedupKey: "c1",
        answerRequired: true,
        closure: "expired",
      }),
    ],
  });
  assert.equal(day.buckets[0].chainB.cards.responseRate, null);
  assert.equal(day.buckets[0].chainB.cards.unanswered, 0);
});

test("a refused forwarded-copy click is a refusal event, not a confirmed misroute and never an answer", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "card-issued", dedupKey: "c1", answerRequired: true }),
      base({ type: "delivered", dedupKey: "c1", tier: "T2", answerRequired: true }),
      base({
        type: "click-refused",
        dedupKey: "c1",
        tier: "T1",
        detail: "forwarded-copy-click",
      }),
      base({ type: "card-answered", dedupKey: "c1", tier: "T2", answerRequired: true }),
    ],
  });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.refusals, 1);
  assert.equal(bucket.chainB.misroutes, 0);
  assert.equal(bucket.chainB.cards.answered, 1);
});

test("a confirmed misroute counts only with misroute evidence; refusals stay refusals", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "send-attempt", dedupKey: "s1" }),
      base({ type: "delivered", dedupKey: "s1", tier: "T2" }),
      base({ type: "misroute", dedupKey: "s1", tier: "T2", detail: "delivered-wrong-chat" }),
      base({ type: "click-refused", dedupKey: "r1", tier: "T1" }),
      base({ type: "click-refused", dedupKey: "r1", tier: "T1" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.misroutes, 1);
  assert.equal(bucket.chainB.refusals, 1);
  assert.equal(day.totals.chainB.misroutes, 1);
  assert.equal(day.totals.chainB.refusals, 1);
});

test("a misroute never enters the claim denominator; fenced and refused stay disclosed dispositions", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ dedupKey: "claim:a" }),
      base({ type: "misroute", dedupKey: "m1", tier: "T1" }),
      base({ type: "dispatch-refused", dedupKey: "r1", reason: "session_conflict" }),
      base({ type: "unserved", dedupKey: "u1", reason: "transport_terminated" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.claims, 1);
  assert.equal(bucket.chainB.misroutes, 1);
  assert.deepEqual(bucket.chainB.dispositions, { refused: 1, unserved: 1, fenced: 0 });
});

test("eligible sources left-join claims by source key: claimed, definitively missed, pending", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      // 已接: eligible with a matching claim.
      base({ type: "eligible-source", dedupKey: "src:a", windowClosed: true }),
      base({ dedupKey: "src:a" }),
      // 明确漏接: eligible, window provably closed, never claimed.
      base({ type: "eligible-source", dedupKey: "src:b", windowClosed: true }),
      // 待定: eligible, window not provably closed.
      base({ type: "eligible-source", dedupKey: "src:c" }),
    ],
  });
  assert.deepEqual(day.buckets[0].chainB.eligibility, {
    eligible: 3,
    claimed: 1,
    missed: 1,
    pending: 1,
    unobserved: 0,
    takeoverRate: null, // pending sources could still be claimed → unknown
  });
});

test("counter-example: an eligible input with no claim is a definitively missed source, rate 0% is real here", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [base({ type: "eligible-source", dedupKey: "src:x", windowClosed: true })],
  });
  const eligibility = day.buckets[0].chainB.eligibility;
  assert.equal(eligibility.missed, 1);
  assert.equal(eligibility.claimed, 0);
  assert.equal(eligibility.takeoverRate, 0);
  assert.deepEqual(day.eligibility, {
    observedBuckets: 1,
    unobservedBuckets: 0,
    eligible: 1,
    claimed: 0,
    missed: 1,
    pending: 0,
    unobserved: 0,
    takeoverRate: 0,
  });
});

test("counter-example: a claim with no upstream denominator stays unknown — never rendered as zero missed", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [base({ dedupKey: "claim:only" })],
  });
  assert.equal(day.buckets[0].chainB.eligibility, null);
  assert.equal(day.buckets[0].chainB.claims, 1);
  assert.deepEqual(day.eligibility, {
    observedBuckets: 0,
    unobservedBuckets: 1,
    eligible: 0,
    claimed: 0,
    missed: 0,
    pending: 0,
    unobserved: 0,
    takeoverRate: null,
  });
  const report = renderDailyReport({
    day,
    ledger: { records: [] },
    provenance: {},
  });
  assert.ok(report.includes("接管覆盖：未知"));
  assert.ok(!report.includes("明确漏接 0"));
});

test("an eligibility-unobserved disclosure keeps the rate unknown even when observed sources resolved", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "eligible-source", dedupKey: "src:a", windowClosed: true }),
      base({ dedupKey: "src:a" }),
      base({ type: "eligibility-unobserved", dedupKey: "gap:night", note: "no upstream rows" }),
    ],
  });
  assert.deepEqual(day.buckets[0].chainB.eligibility, {
    eligible: 1,
    claimed: 1,
    missed: 0,
    pending: 0,
    unobserved: 1,
    takeoverRate: null, // unobservable stretches could hide misses → unknown
  });
  assert.equal(day.eligibility.takeoverRate, null);
  assert.equal(day.eligibility.unobserved, 1);
});

test("a fully resolved observed day yields a real takeover rate", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "eligible-source", dedupKey: "src:a", windowClosed: true }),
      base({ dedupKey: "src:a" }),
      base({ type: "eligible-source", dedupKey: "src:b", windowClosed: true }),
    ],
  });
  const eligibility = day.buckets[0].chainB.eligibility;
  assert.equal(eligibility.takeoverRate, 0.5);
  assert.equal(day.eligibility.takeoverRate, 0.5);
});

test("buckets are isolated by date, project, environment and version; a neighbouring-day event is excluded", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ dedupKey: "in-day" }),
      base({ at: at("2026-11-29T23:30:00+08:00"), dedupKey: "late-edge" }),
      base({ at: at("2026-11-28T16:00:00+08:00"), dedupKey: "early-edge" }),
      base({ project: "project-2", dedupKey: "other-project" }),
      base({ environment: "candidate", version: "candidate-8e84572", dedupKey: "other-env" }),
      base({ version: "p2-43ff619", dedupKey: "other-version" }),
      base({ at: at("2026-11-30T01:00:00+08:00"), dedupKey: "next-day" }),
    ],
  });
  assert.equal(day.buckets.length, 4);
  const main = day.buckets.find(
    (b) => b.project === "project-1" && b.version === "p2-43ff618",
  );
  assert.equal(main.chainB.claims, 2);
  assert.equal(day.excludedEvents, 2);
});

test("coverage gaps are disclosed, never counted as failures", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [base({ type: "coverage-gap", dedupKey: "g1", note: "worker list unavailable" })],
  });
  assert.equal(day.buckets[0].chainB.claims, 0);
  assert.deepEqual(day.buckets[0].coverage.map((g) => g.note), [
    "worker list unavailable",
  ]);
  assert.deepEqual(day.buckets[0].chainB.turnOutcomes, {});
});

test("chain A counts dispatch evidence separately and discloses unmanaged dispatches", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ chain: "A", type: "dispatch-registered", dedupKey: "d1" }),
      base({ chain: "A", type: "dispatch-claimed", dedupKey: "d1" }),
      base({ chain: "A", type: "worker-delivered", dedupKey: "d1", tier: "T2" }),
      base({ chain: "A", type: "dispatch-settled", dedupKey: "d1", outcome: "original_task_completed" }),
      base({ chain: "A", type: "unmanaged-dispatch", dedupKey: "d2" }),
    ],
  });
  const bucket = day.buckets[0];
  assert.deepEqual(bucket.chainA, {
    registered: 1,
    claimed: 1,
    delivered: 1,
    settled: { original_task_completed: 1 },
    unmanaged: 1,
    notClaimed: 0,
    faultNotices: 0,
  });
});

test("layer invariants hold: receipts cannot exceed attempts, answers cannot exceed issued cards", () => {
  const day = projectDay({
    date: DAY,
    timezone: TZ,
    events: [
      base({ type: "delivered", dedupKey: "s1", tier: "T2" }),
      base({ type: "card-answered", dedupKey: "c9", answerRequired: true, tier: "T2" }),
    ],
  });
  assert.deepEqual(day.integrityViolations, [
    "delivered-without-attempt",
    "answered-without-issued-card",
  ]);
});

// ---------------------------------------------------------------- improvement ledger

test("a candidate retest never closes an anomaly: production same-calibre retest is required", () => {
  const ledger = buildImprovementLedger({
    anomalies: [
      {
        key: "notice/uncertain-claimed-not-executed",
        title: "失败通知在结果未知时给出错误确定陈述",
        discoveredAt: at("2026-11-29T10:00:00+08:00"),
        discovery: "independent-review",
        versions: ["e7e702c", "0332a14"],
        evidence: ["e7e702c", "0332a14"],
      },
    ],
    retests: [
      {
        key: "notice/uncertain-claimed-not-executed",
        at: at("2026-11-29T23:25:00+08:00"),
        caliber: "notice-table-pins",
        tree: "candidate",
        result: "pass",
        controlRed: true,
      },
    ],
    recurrences: [],
    coverageGaps: [],
    asOf: at("2026-11-30T09:08:00+08:00"),
  });
  const record = ledger.records[0];
  assert.equal(record.status, "fixed-candidate");
  assert.deepEqual(record.closeBlocked, ["production-retest-pending"]);
});

test("an anomaly closes only with a production same-calibre retest, a proven recurrence-free window and no open coverage gap", () => {
  const key = "transport/heartbeat-disconnect-attribution";
  const productionPass = at("2026-11-27T23:30:00+08:00");
  const ledger = buildImprovementLedger({
    anomalies: [
      {
        key,
        title: "SDK 心跳掉线无法归因",
        discoveredAt: at("2026-11-27T22:53:00+08:00"),
        discovery: "production-observation",
        versions: ["r12-772e40f"],
        evidence: ["docs/superpowers/reports/2026-11-27-r12-sdk-heartbeat.md"],
      },
    ],
    retests: [
      { key, at: productionPass, caliber: "serial-suite-set", tree: "production", result: "pass", controlRed: true },
    ],
    recurrences: [],
    coverageGaps: [{ key, note: "无逐 socket 关闭分类", since: productionPass }],
    asOf: at("2026-11-30T09:08:00+08:00"),
  });
  const record = ledger.records[0];
  assert.equal(record.status, "fixed-production");
  assert.ok(record.closeBlocked.includes("recurrence-window-unproven"));
  assert.ok(record.closeBlocked.includes("coverage-open"));
});

test("a fully gated anomaly closes", () => {
  const key = "k/fully-gated";
  const passAt = at("2026-11-20T00:00:00+08:00");
  const ledger = buildImprovementLedger({
    anomalies: [{ key, title: "t", discoveredAt: passAt - 1, discovery: "red-test", versions: ["x"], evidence: [] }],
    retests: [
      { key, at: passAt, caliber: "c", tree: "candidate", result: "pass", controlRed: true },
      { key, at: passAt + 1, caliber: "c", tree: "production", result: "pass", controlRed: true },
    ],
    recurrences: [],
    coverageGaps: [],
    asOf: passAt + 8 * 24 * 3600 * 1000,
  });
  assert.deepEqual(ledger.records[0].status, "closed");
  assert.deepEqual(ledger.records[0].closeBlocked, []);
});

test("a same-key recurrence on a later day reopens and stays one candidate, not a new one", () => {
  const key = "notice/uncertain-claimed-not-executed";
  const ledger = buildImprovementLedger({
    anomalies: [
      { key, title: "t", discoveredAt: at("2026-11-28T10:00:00+08:00"), discovery: "red-test", versions: ["a"], evidence: [] },
    ],
    retests: [
      { key, at: at("2026-11-28T12:00:00+08:00"), caliber: "c", tree: "candidate", result: "pass", controlRed: true },
      { key, at: at("2026-11-28T12:01:00+08:00"), caliber: "c", tree: "production", result: "pass", controlRed: true },
    ],
    recurrences: [{ key, at: at("2026-11-30T08:00:00+08:00"), evidence: ["ptr"] }],
    coverageGaps: [],
    asOf: at("2026-11-30T09:08:00+08:00"),
  });
  const record = ledger.records[0];
  assert.equal(record.status, "reopened");
  assert.deepEqual(record.recurrences, [
    { at: at("2026-11-30T08:00:00+08:00"), evidence: ["ptr"] },
  ]);
  assert.equal(ledger.records.length, 1);
});

test("a production retest with no red control and a self-reported discovery cannot close", () => {
  const key = "k/self-reported";
  const passAt = at("2026-11-20T00:00:00+08:00");
  const ledger = buildImprovementLedger({
    anomalies: [{ key, title: "t", discoveredAt: passAt - 1, discovery: "self-report", versions: ["x"], evidence: [] }],
    retests: [
      { key, at: passAt, caliber: "c", tree: "candidate", result: "pass", controlRed: false },
      { key, at: passAt + 1, caliber: "c", tree: "production", result: "pass", controlRed: false },
    ],
    recurrences: [],
    coverageGaps: [],
    asOf: passAt + 8 * 24 * 3600 * 1000,
  });
  assert.ok(ledger.records[0].closeBlocked.includes("no-red-control"));
});

// ---------------------------------------------------------------- redaction fence

test("the redaction fence refuses evidence that carries ids, text or unpseudonymised projects", () => {
  assert.throws(() => assertRedacted(base({ chatId: "oc_x" })), /chatId/);
  assert.throws(() => assertRedacted(base({ text: "正文" })), /text/);
  assert.throws(() => assertRedacted(base({ project: "王语嫣-2ccf287c" })), /project/);
  assert.throws(() => assertRedacted(base({ externalMessageId: "om_x" })), /externalMessageId/);
  for (const ok of [base(), base({ type: "delivered", tier: "T2" })]) assertRedacted(ok);
  assert.deepEqual(EVIDENCE_TIERS, ["T0", "T1", "T2", "T3"]);
});

// ---------------------------------------------------------------- snapshot + render determinism

test("the rendered report is byte-deterministic from the same snapshot inputs", () => {
  const events = [
    base({ dedupKey: "claim:a" }),
    base({ type: "delivered", dedupKey: "s1", tier: "T2" }),
    base({ project: "project-2", dedupKey: "claim:b", at: at("2026-11-29T05:00:00+08:00") }),
  ];
  const day = projectDay({ date: DAY, timezone: TZ, events });
  const ledger = buildImprovementLedger({
    anomalies: [
      { key: "notice/uncertain-claimed-not-executed", title: "t1", discoveredAt: at("2026-11-29T10:00:00+08:00"), discovery: "independent-review", versions: ["e7e702c"], evidence: [] },
    ],
    retests: [],
    recurrences: [],
    coverageGaps: [],
    asOf: at("2026-11-30T09:08:00+08:00"),
  });
  const provenance = {
    capturedAt: "2026-11-30T09:30:00+08:00",
    sources: [{ path: "state.json", environment: "production", version: "p2-43ff618" }],
    declared: { lineVersion: "p2-43ff618", candidateVersion: "candidate-8e84572" },
  };
  const one = renderDailyReport({ day, ledger, provenance });
  const two = renderDailyReport({ day, ledger, provenance });
  assert.equal(one, two);
  assert.ok(one.includes("每日自动调度未接入"));
  assert.ok(!/oc_|om_|session-|usr-/.test(one));
});

test("the snapshot assembly passes the redaction fence and round-trips projectDay", () => {
  const events = [base({ dedupKey: "claim:a" })];
  const snapshot = assembleSnapshot({
    events,
    improvements: [],
    retests: [],
    recurrences: [],
    coverageGaps: [],
    provenance: {
      capturedAt: "2026-11-30T09:30:00+08:00",
      sources: [],
      declared: {},
    },
    timezone: TZ,
  });
  assert.equal(snapshot.snapshotVersion, 1);
  assert.deepEqual(snapshot.projects, ["project-1"]);
  const day = projectDay({ date: DAY, timezone: snapshot.timezone, events: snapshot.events });
  assert.equal(day.buckets[0].chainB.claims, 1);
});

// ---------------------------------------------------------------- day range

test("dayRange bounds a Shanghai day against UTC timestamps", () => {
  const [start, end] = dayRange(DAY, TZ);
  assert.equal(start, at("2026-11-28T16:00:00Z"));
  assert.equal(end, at("2026-11-29T16:00:00Z"));
});

// ---------------------------------------------------------------- adapters

test("state adapter projects outbound sends, cards and report deliveries with pseudonyms and no raw ids", async () => {
  const state = {
    version: 1,
    settings: { timezone: TZ },
    projects: [{ id: "王语嫣-2ccf287c" }],
    messages: [
      {
        id: "m1",
        projectId: "王语嫣-2ccf287c",
        direction: "outbound",
        kind: "message",
        text: "secret body",
        status: "sent",
        createdAt: at("2026-11-29T10:00:00+08:00"),
        sentAt: at("2026-11-29T10:00:01+08:00"),
        externalId: "om-real-message-id",
      },
      {
        id: "m2",
        projectId: "王语嫣-2ccf287c",
        direction: "outbound",
        kind: "decision",
        status: "sent",
        createdAt: at("2026-11-29T11:00:00+08:00"),
        sentAt: at("2026-11-29T11:00:01+08:00"),
        externalId: "om-card-id",
      },
      {
        id: "m3",
        projectId: "王语嫣-2ccf287c",
        direction: "outbound",
        kind: "message",
        status: "uncertain",
        createdAt: at("2026-11-29T12:00:00+08:00"),
        attemptedAt: at("2026-11-29T12:00:05+08:00"),
      },
    ],
    decisions: [
      {
        id: "d1",
        status: "resolved",
        choice: { label: "选项一" },
        createdAt: at("2026-11-29T11:00:00+08:00"),
        expiresAt: at("2026-11-30T11:00:00+08:00"),
        messageId: "om-card-id",
      },
    ],
    deliveries: [
      {
        id: "dl1",
        projectId: "王语嫣-2ccf287c",
        kind: "report",
        status: "turn_started",
        createdAt: at("2026-11-29T06:00:00+08:00"),
        updatedAt: at("2026-11-29T06:01:00+08:00"),
      },
    ],
    workerWatches: [],
  };
  const aliases = buildAliases(["王语嫣-2ccf287c"]);
  const events = readStateEvents(state, {
    environment: "production",
    version: "p2-43ff618",
    aliasOf: aliases,
  });
  for (const event of events) assertRedacted(event);
  assert.ok(!JSON.stringify(events).includes("om-real-message-id"));
  assert.ok(!JSON.stringify(events).includes("secret body"));
  assert.ok(!JSON.stringify(events).includes("王语嫣"));
  const day = projectDay({ date: DAY, timezone: TZ, events });
  const bucket = day.buckets[0];
  assert.equal(bucket.chainB.delivered, 1); // ordinary reply
  assert.deepEqual(bucket.chainB.cards, {
    issued: 1,
    delivered: 1,
    answered: 1,
    unanswered: 0,
    closedWithoutAnswerOther: 0,
    pending: 0,
    responseRate: 1,
  });
  assert.equal(bucket.chainB.sendUncertain, 1);
  assert.deepEqual(bucket.chainB.reportPipeline, { accepted: 0, started: 1, acknowledged: 0, blocked: 0, uncertain: 0 });
});

test("ledger adapter projects claims, deliveries, turns and fences from a real-shape sqlite fixture", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-daily-retro-"));
  try {
    const db = new DatabaseSync(join(dir, "managed-claude.sqlite"));
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, project TEXT NOT NULL, channel TEXT NOT NULL, agent TEXT NOT NULL);
      CREATE TABLE owned_sessions (id TEXT PRIMARY KEY, conversation TEXT NOT NULL);
      CREATE TABLE managed_turns (id TEXT PRIMARY KEY, session TEXT NOT NULL, task TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE managed_outbox (id TEXT PRIMARY KEY, turn_id TEXT NOT NULL);
      CREATE TABLE managed_dispatches (id TEXT PRIMARY KEY, task TEXT, message TEXT, source_key TEXT, code TEXT, launch TEXT, session TEXT);
      CREATE TABLE managed_deliveries (outbox_id TEXT PRIMARY KEY, state TEXT NOT NULL, attempt_id TEXT, attempted_at INTEGER, blocked_code TEXT, external_message_id TEXT);
      CREATE TABLE claude_dm_sources (project TEXT NOT NULL, channel TEXT NOT NULL, message_id TEXT NOT NULL, event_id TEXT NOT NULL, actor_id TEXT NOT NULL, claimed_at INTEGER NOT NULL, pending_event TEXT);
      CREATE TABLE claude_fenced_sources (project TEXT NOT NULL, channel TEXT NOT NULL, message_id TEXT NOT NULL, event_id TEXT NOT NULL, reason TEXT NOT NULL, fenced_at INTEGER NOT NULL);
      CREATE TABLE claude_withdrawn_turns (project TEXT NOT NULL, turn_id TEXT NOT NULL, kind TEXT NOT NULL, source_key TEXT, settled_at INTEGER NOT NULL);
    `);
    db.prepare("INSERT INTO conversations VALUES ('cv1','proj-real-a','ch','claude')").run();
    db.prepare("INSERT INTO owned_sessions VALUES ('s1','cv1')").run();
    db.prepare("INSERT INTO managed_turns VALUES ('t1','s1','k1','completed')").run();
    db.prepare("INSERT INTO managed_outbox VALUES ('o1','t1')").run();
    db.prepare("INSERT INTO managed_dispatches VALUES ('dp1','k1','msg-real-1','msg-real-1',NULL,'l1','s1')").run();
    db.prepare(
      "INSERT INTO managed_deliveries VALUES ('o1','sent','a1',?,NULL,'om-real-reply')",
    ).run(at("2026-11-29T10:05:00+08:00"));
    db.prepare(
      "INSERT INTO claude_dm_sources VALUES ('proj-real-a','ch','msg-real-1','ev-real-1','usr-real',?,NULL)",
    ).run(at("2026-11-29T10:00:00+08:00"));
    db.prepare(
      "INSERT INTO claude_dm_sources VALUES ('proj-real-a','ch','msg-real-2','ev-real-2','usr-real',?,NULL)",
    ).run(at("2026-11-28T10:00:00+08:00"));
    // Fenced sources are REFUSAL records, never eligibility evidence: a
    // refused/should-not-be-served source must not be listed as
    // eligible-then-missed. Both reasons stay dispositions only.
    db.prepare(
      "INSERT INTO claude_fenced_sources VALUES ('proj-real-a','ch','msg-real-9','ev-real-9','cooldown',?)",
    ).run(at("2026-11-29T09:00:00+08:00"));
    db.prepare(
      "INSERT INTO claude_fenced_sources VALUES ('proj-real-a','ch','msg-real-10','ev-real-10','session_conflict',?)",
    ).run(at("2026-11-29T09:30:00+08:00"));
    db.close();

    const aliases = buildAliases(["proj-real-a", "proj-real-b"]);
    assert.deepEqual(aliases.mapping.get("proj-real-a"), "project-1");
    assert.deepEqual(aliases.mapping.get("proj-real-b"), "project-2");
    const { events } = await readLedgerEvents(join(dir, "managed-claude.sqlite"), {
      environment: "production",
      version: "p2-43ff618",
      aliasOf: aliases,
    });
    for (const event of events) assertRedacted(event);
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes("msg-real-1"));
    assert.ok(!serialized.includes("msg-real-9"));
    assert.ok(!serialized.includes("msg-real-10"));
    assert.ok(!serialized.includes("proj-real-a"));
    assert.ok(!serialized.includes("eligible-source")); // refusals are not eligibility records
    const day = projectDay({ date: DAY, timezone: TZ, events });
    const bucket = day.buckets[0];
    assert.equal(bucket.chainB.claims, 1); // one claim in-day, one the previous day
    assert.equal(bucket.chainB.delivered, 1);
    assert.deepEqual(bucket.chainB.turnOutcomes, { completed: 1 });
    // No credible eligibility observation is wired: eligibility stays
    // unknown — the fenced rows are dispositions, never eligible-then-missed.
    assert.equal(bucket.chainB.eligibility, null);
    assert.equal(day.eligibility.unobservedBuckets, 1);
    assert.equal(day.eligibility.takeoverRate, null);
    assert.equal(bucket.chainB.dispositions.fenced, 1); // cooldown fence kept
    assert.equal(bucket.chainB.dispositions.refused, 1); // session_conflict kept
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing ledger file is a disclosed coverage gap, not a failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-daily-retro-missing-"));
  try {
    const result = await readLedgerEvents(join(dir, "absent.sqlite"), {
      environment: "production",
      version: "v",
      aliasOf: buildAliases([]),
    });
    assert.deepEqual(result.events, []);
    assert.match(result.coverageNote, /managed-claude ledger absent/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the live snapshot builder includes an unknown ledger coverage gap in the report day", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-live-snapshot-"));
  try {
    await writeFile(
      join(dir, "state.json"),
      JSON.stringify({
        settings: { timezone: TZ },
        projects: [{ id: "project-real" }],
        messages: [],
      }),
    );
    const snapshot = await buildLiveSnapshot({
      stateDir: dir,
      environment: "production",
      version: "v1",
      now: at("2026-11-29T12:00:00+08:00"),
    });
    const day = projectDay({
      date: DAY,
      timezone: TZ,
      events: snapshot.events,
    });
    assert.ok(
      day.buckets.some((bucket) =>
        bucket.coverage.some((gap) => /ledger absent/.test(gap.note)),
      ),
    );
    assert.equal(day.eligibility.takeoverRate, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unreadable live ledger becomes unknown coverage instead of aborting the report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-live-ledger-corrupt-"));
  try {
    await writeFile(
      join(dir, "state.json"),
      JSON.stringify({
        settings: { timezone: TZ },
        projects: [{ id: "project-real" }],
        messages: [],
      }),
    );
    await writeFile(join(dir, "managed-claude.sqlite"), "not sqlite");
    const snapshot = await buildLiveSnapshot({
      stateDir: dir,
      environment: "production",
      version: "v1",
      now: at("2026-11-29T12:00:00+08:00"),
    });
    const day = projectDay({
      date: DAY,
      timezone: TZ,
      events: snapshot.events,
    });
    assert.ok(
      day.buckets.some((bucket) =>
        bucket.coverage.some((gap) => /ledger unreadable/.test(gap.note)),
      ),
    );
    assert.equal(day.eligibility.takeoverRate, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("private export writes land 0600, create private dirs 0700, and replace wide files without inheriting their mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-daily-retro-priv-"));
  try {
    // New nested directory is created private; the file lands 0600.
    const nested = join(dir, "made", "up");
    privateWrite(join(nested, "evidence.json"), "{}\n");
    const made = await stat(nested);
    const fresh = await stat(join(nested, "evidence.json"));
    assert.equal(made.mode & 0o777, 0o700);
    assert.equal(fresh.mode & 0o777, 0o600);

    // A pre-existing wide-permission file is REPLACED, not truncated in
    // place: it must end up 0600, never inheriting the old loose mode.
    const wide = join(dir, "wide.json");
    await writeFile(wide, "stale", { mode: 0o644 });
    privateWrite(wide, "{}\n");
    assert.equal((await stat(wide)).mode & 0o777, 0o600);
    assert.equal(await readFile(wide, "utf8"), "{}\n");

    // A directory that already existed keeps exactly the mode the user had.
    const existing = join(dir, "existing");
    await mkdir(existing, { mode: 0o755 });
    privateWrite(join(existing, "evidence.json"), "{}\n");
    assert.equal((await stat(existing)).mode & 0o777, 0o755);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 集成复核发现的回归钉：运行时代码（daily-retrospective-job）会导入本 CLI
// 模块。在没有可用脚本路径的进程里（--eval 子进程、worker 内导入，argv[1]
// 缺失或不存在），入口判定必须在导入期安静返回 false，绝不能抛错——否则任
// 何导入主模块的 eval 子进程都会在模块加载时崩溃。
test("importing the CLI module never runs main() nor throws in a process without a script path", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const moduleUrl = new URL("../scripts/daily-retrospective.mjs", import.meta.url).href;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `await import(${JSON.stringify(moduleUrl)}); console.log("IMPORT_OK");`,
      "--",
      "task5-child",
    ],
    { env: {}, timeout: 20000, maxBuffer: 65536 },
  );
  assert.equal(stdout.trim().split("\n").at(-1), "IMPORT_OK");
});
