// The daily retrospective: a read-only projection of already-authorised,
// already-collected evidence into a per-day, per-project, per-environment,
// per-version account. Pure functions, no I/O, no timers, no scheduler — the
// daily run is deliberately not wired; the report says so on every render.
//
// Calibres this module enforces (P1 observability spec, /tmp/cingcing-observability-p1.md):
// - a claim is an ACTUALLY-TAKEN source (实际认领数), never a created or
//   delivered one; the SHOULD-be-taken side (eligible, 应接手) is defined
//   independently from credible pre-claim records and left-joined with claims
//   by source/project/time-window into exactly four dispositions: claimed
//   (已接), definitively missed (明确漏接), pending (待定), unobservable
//   (不可观测); where coverage is missing the takeover rate and the missed
//   count are UNKNOWN — a covered-nothing 0/0 is never rendered as zero missed;
// - a refused click (forwarded copy, stale/foreign card) is a refusal event,
//   NOT a confirmed misroute; misroute counts only confirmed wrong delivery;
// - send, delivered and business outcome are three separate evidence layers and
//   are never collapsed into one success;
// - only answer-required tasks enter an answer-rate denominator; user silence on
//   ordinary replies is neither failure nor unknown, and a pending card is
//   pending — never a fabricated failure;
// - duplicates are counted as duplicates, confirmed misroutes as misroutes,
//   refused clicks as refusals; none enters any denominator or masquerades
//   as success;
// - coverage gaps are disclosed, never counted as failures;
// - anomalies carry deterministic keys; a same-key recurrence on a later day
//   reopens the same candidate; closing needs a production same-calibre
//   retest, a proven recurrence-free window and no open coverage gap;
// - every projected record passes the redaction fence: no chat/message/owner/
//   actor/event/receipt ids, no bodies, project pseudonyms only.
import { createHash } from "node:crypto";

export const RETROSPECTIVE_SNAPSHOT_VERSION = 1;
export const EVIDENCE_TIERS = ["T0", "T1", "T2", "T3"];

export const EVENT_TYPES = {
  B: [
    "claim",
    "eligible-source",
    "eligibility-unobserved",
    "click-refused",
    "send-attempt",
    "delivered",
    "send-uncertain",
    "send-failed",
    "reply-pending",
    "turn-settled",
    "card-issued",
    "card-answered",
    "card-closed-unanswered",
    "notice-issued",
    "report-accepted",
    "report-started",
    "report-ack",
    "report-blocked",
    "report-uncertain",
    "misroute",
    "dispatch-refused",
    "unserved",
    "fenced",
    "coverage-gap",
  ],
  A: [
    "dispatch-registered",
    "dispatch-claimed",
    "worker-delivered",
    "dispatch-settled",
    "unmanaged-dispatch",
    "worker-fault-notice",
    "coverage-gap",
  ],
};

// Keys that must never appear on a projected record: they carry the identities
// the report is forbidden to hold (chat/message/owner/actor/event/receipt ids,
// bodies, endpoints). Values of allowed keys must already be redacted.
export const REDACT_FORBIDDEN_KEYS = new Set([
  "chatId",
  "chat_id",
  "messageId",
  "message_id",
  "ownerId",
  "owner_id",
  "actorId",
  "actor_id",
  "externalId",
  "external_id",
  "externalMessageId",
  "eventId",
  "event_id",
  "turnId",
  "turn_id",
  "receiptId",
  "receipt_id",
  "attemptId",
  "attempt_id",
  "sourceKey",
  "source_key",
  "outboxId",
  "outbox_id",
  "dispatchId",
  "dispatch_id",
  "token",
  "secret",
  "credential",
  "text",
  "body",
  "input_json",
  "pending_event",
  "choice",
  "terminalHandle",
  "workspacePath",
  "userId",
  "user_id",
  "openId",
  "open_id",
  "endpointId",
  "endpoint_id",
  "appId",
  "app_id",
]);

const PROJECT_ALIAS = /^project-\d+$/;
const aliasOrLine = (value) =>
  typeof value === "string" && (PROJECT_ALIAS.test(value) || value === "line");

// Deterministic, non-reversible stand-in for an internal identity inside a
// dedup key: the hash of a high-entropy id is not the id, and the rendered
// report never prints keys at all — only counts.
export const redactedKeyPart = (value) =>
  createHash("sha256").update(String(value)).digest("hex").slice(0, 16);

function assertPlainObject(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`Invalid ${name}`);
}

export function assertRedacted(record, where = "event") {
  assertPlainObject(record, where);
  const visit = (node, path) => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (REDACT_FORBIDDEN_KEYS.has(key))
        throw new TypeError(
          `${where} carries a forbidden field: ${path}${key} (redaction fence)`,
        );
      if (key === "project" && !aliasOrLine(value))
        throw new TypeError(
          `${where} project must be a pseudonym alias, got a raw value (redaction fence)`,
        );
      visit(value, `${path}${key}.`);
    }
  };
  visit(record, "");
  return record;
}

// ---------------------------------------------------------------- day math

function tzOffsetMs(ms, timezone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  const asUTC = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return asUTC - ms;
}

// [start, end) of a calendar day in a timezone, as UTC epoch ms.
export function dayRange(date, timezone) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new TypeError("Invalid date");
  if (!timezone) throw new TypeError("Invalid timezone");
  const naive = new Date(`${date}T00:00:00Z`).getTime();
  const offset = tzOffsetMs(naive, timezone);
  const candidate = naive - offset;
  const refined = tzOffsetMs(candidate, timezone);
  const start = refined === offset ? candidate : naive - refined;
  return [start, start + 86_400_000];
}

// ---------------------------------------------------------------- day projection

const attemptTypes = new Set(["send-attempt", "send-uncertain", "send-failed"]);
const outcomeCatalog = [
  "completed",
  "failed",
  "interrupted",
  "uncertain",
  "abandoned",
];

function distinct(events, predicate) {
  const keys = new Set();
  for (const event of events) if (predicate(event)) keys.add(event.dedupKey);
  return keys;
}

function newChainB() {
  return {
    _events: [],
    opportunityKeys: new Set(),
    eligibleKeys: new Set(),
    eligibleClosed: new Set(),
    unobservedKeys: new Set(),
    duplicates: 0,
    sends: new Set(),
    delivered: new Set(),
    sendUncertain: new Set(),
    sendFailed: new Set(),
    replyPending: new Set(),
    turnOutcomes: {},
    notices: 0,
    cards: {
      issued: new Set(),
      delivered: new Set(),
      answered: new Set(),
      unanswered: new Set(),
      closedWithoutAnswerOther: new Set(),
    },
    reportPipeline: { accepted: 0, started: 0, acknowledged: 0, blocked: 0, uncertain: 0 },
    misroutes: new Set(),
    refusals: new Set(),
    dispositions: { refused: 0, unserved: 0, fenced: 0 },
  };
}

function newChainA() {
  return {
    _events: [],
    registered: new Set(),
    claimed: new Set(),
    delivered: new Set(),
    settled: {},
    unmanaged: 0,
    notClaimed: 0,
    faultNotices: 0,
  };
}

function countOutcome(table, outcome) {
  table[outcome] = (table[outcome] ?? 0) + 1;
}

// Eligibility (应接手) view: credible pre-claim records left-joined with
// claims by source/project/window. `eligible-source` events use the same
// dedup-key shape as `claim` events, so the join is set intersection.
//   claimed   — eligible and a matching claim exists (已接)
//   missed    — eligible, window provably closed (windowClosed), no claim (明确漏接)
//   pending   — eligible, window not provably closed (待定)
//   unobserved— disclosed stretches with no credible pre-claim record (不可观测)
// No observation at all → `null`: the rate and the missed count are unknown,
// never a rendered zero.
function eligibilityView(raw) {
  if (raw.eligibleKeys.size === 0 && raw.unobservedKeys.size === 0) return null;
  const eligible = raw.eligibleKeys.size;
  const claimed = [...raw.eligibleKeys].filter((k) => raw.opportunityKeys.has(k)).length;
  const missed = [...raw.eligibleClosed].filter((k) => !raw.opportunityKeys.has(k)).length;
  const pending = eligible - claimed - missed;
  const unobserved = raw.unobservedKeys.size;
  const resolved = claimed + missed;
  return {
    eligible,
    claimed,
    missed,
    pending,
    unobserved,
    // Rate only when every observed source is resolved and nothing was
    // unobservable; otherwise unknown (null) — pending sources could still
    // be claimed, and unobservable stretches could hide misses.
    takeoverRate:
      pending === 0 && unobserved === 0 && resolved > 0 ? claimed / resolved : null,
  };
}

function chainBView(raw) {
  const answered = raw.cards.answered.size;
  const unanswered = raw.cards.unanswered.size;
  const denominator = answered + unanswered;
  return {
    claims: raw.opportunityKeys.size,
    duplicates: raw.duplicates,
    sends: raw.sends.size,
    delivered: raw.delivered.size,
    sendUncertain: raw.sendUncertain.size,
    sendFailed: raw.sendFailed.size,
    replyPending: raw.replyPending.size,
    turnOutcomes: raw.turnOutcomes,
    settledCompleted: raw.turnOutcomes.completed ?? 0,
    notices: raw.notices,
    cards: {
      issued: raw.cards.issued.size,
      delivered: raw.cards.delivered.size,
      answered,
      unanswered,
      closedWithoutAnswerOther: raw.cards.closedWithoutAnswerOther.size,
      pending: Math.max(
        0,
        raw.cards.issued.size -
          answered -
          unanswered -
          raw.cards.closedWithoutAnswerOther.size,
      ),
      // Only answer-required cards with a delivered closure enter the rate;
      // an empty denominator is `null` — never a fabricated 0% or a
      // fabricated unknown, and ordinary replies never enter it at all.
      responseRate: denominator > 0 ? answered / denominator : null,
    },
    reportPipeline: raw.reportPipeline,
    misroutes: raw.misroutes.size,
    refusals: raw.refusals.size,
    eligibility: eligibilityView(raw),
    dispositions: raw.dispositions,
  };
}

function chainAView(raw) {
  const claimed = raw.claimed.size;
  const registered = raw.registered.size;
  return {
    registered,
    claimed,
    delivered: raw.delivered.size,
    settled: raw.settled,
    unmanaged: raw.unmanaged,
    notClaimed: Math.max(0, registered - claimed),
    faultNotices: raw.faultNotices,
  };
}

const REPORT_PIPELINE_TYPES = {
  "report-accepted": "accepted",
  "report-started": "started",
  "report-ack": "acknowledged",
  "report-blocked": "blocked",
  "report-uncertain": "uncertain",
};

const VIOLATION_ORDER = ["delivered-without-attempt", "answered-without-issued-card"];

// Project one calendar day. Every event carries its own project, environment,
// version and evidence tier; the day only ever sees events inside its own
// [start, end) window in the report's timezone.
export function projectDay({ date, timezone, events }) {
  if (!Array.isArray(events)) throw new TypeError("Invalid events");
  const [start, end] = dayRange(date, timezone);
  const inDay = [];
  let excludedEvents = 0;
  for (const event of events) {
    assertRedacted(event);
    if (
      typeof event.at !== "number" ||
      !Number.isSafeInteger(event.at) ||
      !EVIDENCE_TIERS.includes(event.tier) ||
      !EVENT_TYPES[event.chain]?.includes(event.type)
    )
      throw new TypeError(`Invalid evidence record: ${JSON.stringify(event)}`);
    if (event.at >= start && event.at < end) inDay.push(event);
    else excludedEvents += 1;
  }
  const byBucket = new Map();
  for (const event of inDay) {
    const key = `${event.project}|${event.environment}|${event.version}`;
    if (!byBucket.has(key))
      byBucket.set(key, {
        project: event.project,
        environment: event.environment,
        version: event.version,
        chainB: newChainB(),
        chainA: newChainA(),
        coverage: [],
      });
    byBucket.get(key)[event.chain === "A" ? "chainA" : "chainB"]._events.push(event);
  }
  const seen = new Map();
  for (const bucket of byBucket.values()) {
    const b = bucket.chainB;
    const groups = new Map();
    for (const event of b._events) {
      const groupKey = `${event.type}\u0000${event.dedupKey}`;
      groups.set(groupKey, (groups.get(groupKey) ?? 0) + 1);
      switch (event.type) {
        case "claim":
          b.opportunityKeys.add(event.dedupKey);
          break;
        case "eligible-source":
          b.eligibleKeys.add(event.dedupKey);
          if (event.windowClosed === true) b.eligibleClosed.add(event.dedupKey);
          break;
        case "eligibility-unobserved":
          b.unobservedKeys.add(event.dedupKey);
          break;
        case "click-refused":
          // A refused click (forwarded copy, stale/foreign card) is evidence
          // the guard worked — never counted as a confirmed misroute.
          b.refusals.add(event.dedupKey);
          break;
        case "send-attempt":
          b.sends.add(event.dedupKey);
          break;
        case "delivered":
          if (event.answerRequired === true) b.cards.delivered.add(event.dedupKey);
          else b.delivered.add(event.dedupKey);
          b.sends.add(event.dedupKey);
          break;
        case "send-uncertain":
          b.sendUncertain.add(event.dedupKey);
          b.sends.add(event.dedupKey);
          break;
        case "send-failed":
          b.sendFailed.add(event.dedupKey);
          b.sends.add(event.dedupKey);
          break;
        case "reply-pending":
          b.replyPending.add(event.dedupKey);
          break;
        case "turn-settled":
          if (!outcomeCatalog.includes(event.outcome))
            throw new TypeError(`Invalid turn outcome: ${event.outcome}`);
          countOutcome(b.turnOutcomes, event.outcome);
          break;
        case "notice-issued":
          b.notices += 1;
          break;
        case "card-issued":
          if (event.answerRequired !== true)
            throw new TypeError("card-issued must be answerRequired");
          b.cards.issued.add(event.dedupKey);
          break;
        case "card-answered":
          if (event.answerRequired !== true)
            throw new TypeError("card-answered must be answerRequired");
          b.cards.answered.add(event.dedupKey);
          break;
        case "card-closed-unanswered":
          if (event.closure === "expired") {
            if (b.cards.delivered.has(event.dedupKey))
              b.cards.unanswered.add(event.dedupKey);
          } else b.cards.closedWithoutAnswerOther.add(event.dedupKey);
          break;
        case "misroute":
          // Confirmed wrong delivery only — refusals are click-refused above.
          b.misroutes.add(event.dedupKey);
          break;
        case "dispatch-refused":
          b.dispositions.refused += 1;
          break;
        case "unserved":
          b.dispositions.unserved += 1;
          break;
        case "fenced":
          b.dispositions.fenced += 1;
          break;
        case "coverage-gap":
          bucket.coverage.push({ note: String(event.note ?? "unspecified gap") });
          break;
        default:
          if (REPORT_PIPELINE_TYPES[event.type])
            b.reportPipeline[REPORT_PIPELINE_TYPES[event.type]] += 1;
      }
    }
    for (const n of groups.values()) if (n > 1) b.duplicates += n - 1;
    // Invariants: a receipt proves an attempt, an answer proves an issued
    // card. A violation means the evidence chain itself is broken — the day
    // flags it loudly instead of quoting the counts.
    const attempts = distinct(b._events, (e) => attemptTypes.has(e.type));
    b._violations = [];
    if (
      [...b.delivered, ...b.cards.delivered].some((k) => !attempts.has(k))
    )
      b._violations.push("delivered-without-attempt");
    if ([...b.cards.answered].some((k) => !b.cards.issued.has(k)))
      b._violations.push("answered-without-issued-card");
    const a = bucket.chainA;
    for (const event of a._events) {
      switch (event.type) {
        case "dispatch-registered":
          a.registered.add(event.dedupKey);
          break;
        case "dispatch-claimed":
          a.claimed.add(event.dedupKey);
          break;
        case "worker-delivered":
          a.delivered.add(event.dedupKey);
          break;
        case "dispatch-settled":
          countOutcome(a.settled, event.outcome);
          break;
        case "unmanaged-dispatch":
          a.unmanaged += 1;
          break;
        case "worker-fault-notice":
          a.faultNotices += 1;
          break;
        case "coverage-gap":
          bucket.coverage.push({ note: String(event.note ?? "unspecified gap") });
          break;
        default:
          throw new TypeError(`Invalid chain A event type: ${event.type}`);
      }
    }
  }
  const buckets = [...byBucket.values()]
    .map((bucket) => {
      const chainB = chainBView(bucket.chainB);
      return {
        project: bucket.project,
        environment: bucket.environment,
        version: bucket.version,
        chainB,
        chainA: chainAView(bucket.chainA),
        coverage: bucket.coverage,
        integrityViolations: bucket.chainB._violations ?? [],
      };
    })
    .sort((a, b) =>
      `${a.project}|${a.environment}|${a.version}`.localeCompare(
        `${b.project}|${b.environment}|${b.version}`,
      ),
    );
  const day = {
    date,
    timezone,
    buckets,
    excludedEvents,
    integrityViolations: [],
    totals: { chainB: chainBView(newChainB()), chainA: chainAView(newChainA()) },
  };
  // Totals aggregate the per-bucket views; dedup happened inside each bucket.
  for (const bucket of buckets) {
    day.totals.chainB.claims += bucket.chainB.claims;
    day.totals.chainB.duplicates += bucket.chainB.duplicates;
    day.totals.chainB.sends += bucket.chainB.sends;
    day.totals.chainB.delivered += bucket.chainB.delivered;
    day.totals.chainB.sendUncertain += bucket.chainB.sendUncertain;
    day.totals.chainB.sendFailed += bucket.chainB.sendFailed;
    day.totals.chainB.replyPending += bucket.chainB.replyPending;
    for (const [outcome, n] of Object.entries(bucket.chainB.turnOutcomes))
      countOutcome(day.totals.chainB.turnOutcomes, outcome);
    day.totals.chainB.settledCompleted += bucket.chainB.settledCompleted;
    day.totals.chainB.notices += bucket.chainB.notices;
    day.totals.chainB.cards.issued += bucket.chainB.cards.issued;
    day.totals.chainB.cards.delivered += bucket.chainB.cards.delivered;
    day.totals.chainB.cards.answered += bucket.chainB.cards.answered;
    day.totals.chainB.cards.unanswered += bucket.chainB.cards.unanswered;
    day.totals.chainB.cards.closedWithoutAnswerOther +=
      bucket.chainB.cards.closedWithoutAnswerOther;
    day.totals.chainB.cards.pending += bucket.chainB.cards.pending;
    day.totals.chainB.misroutes += bucket.chainB.misroutes;
    day.totals.chainB.refusals += bucket.chainB.refusals;
    for (const key of Object.keys(day.totals.chainB.dispositions))
      day.totals.chainB.dispositions[key] += bucket.chainB.dispositions[key];
    for (const key of Object.keys(day.totals.chainB.reportPipeline))
      day.totals.chainB.reportPipeline[key] += bucket.chainB.reportPipeline[key];
    day.totals.chainA.registered += bucket.chainA.registered;
    day.totals.chainA.claimed += bucket.chainA.claimed;
    day.totals.chainA.delivered += bucket.chainA.delivered;
    for (const [outcome, n] of Object.entries(bucket.chainA.settled))
      countOutcome(day.totals.chainA.settled, outcome);
    day.totals.chainA.unmanaged += bucket.chainA.unmanaged;
    day.totals.chainA.notClaimed += bucket.chainA.notClaimed;
    day.totals.chainA.faultNotices += bucket.chainA.faultNotices;
    for (const violation of bucket.integrityViolations)
      if (!day.integrityViolations.includes(violation))
        day.integrityViolations.push(violation);
  }
  day.integrityViolations.sort(
    (a, b) => VIOLATION_ORDER.indexOf(a) - VIOLATION_ORDER.indexOf(b),
  );
  // Takeover coverage across buckets: sums over observed buckets only. A
  // bucket holding claims/deliveries but no eligibility observation counts
  // as unobserved, so a day with partial coverage never quotes a rate, and a
  // day with no observation at all stays unknown — 0/0 is never rendered as
  // zero missed.
  const cov = {
    observedBuckets: 0,
    unobservedBuckets: 0,
    eligible: 0,
    claimed: 0,
    missed: 0,
    pending: 0,
    unobserved: 0,
    takeoverRate: null,
  };
  for (const bucket of buckets) {
    const e = bucket.chainB.eligibility;
    if (!e) {
      if (bucket.chainB.claims > 0 || bucket.chainB.sends > 0)
        cov.unobservedBuckets += 1;
      continue;
    }
    cov.observedBuckets += 1;
    cov.eligible += e.eligible;
    cov.claimed += e.claimed;
    cov.missed += e.missed;
    cov.pending += e.pending;
    cov.unobserved += e.unobserved;
  }
  if (
    cov.observedBuckets > 0 &&
    cov.unobservedBuckets === 0 &&
    cov.pending === 0 &&
    cov.unobserved === 0 &&
    cov.claimed + cov.missed > 0
  )
    cov.takeoverRate = cov.claimed / (cov.claimed + cov.missed);
  day.eligibility = cov;
  return day;
}

// ---------------------------------------------------------------- improvement ledger

const DAY_MS = 86_400_000;

function hasPassingRetest(retests, key, tree) {
  return retests.some((r) => r.key === key && r.tree === tree && r.result === "pass");
}

// Build the improvement ledger as of a moment. Deterministic: same inputs,
// same records, same close blockers. Closing needs ALL of:
//   a production same-calibre retest pass (candidate greens never close),
//   a red control behind the discovery (a self-report is never enough),
//   a proven recurrence-free window since that production retest,
//   no open coverage gap tied to the anomaly.
// Any same-key recurrence reopens the record, wherever it was.
export function buildImprovementLedger({
  anomalies,
  retests,
  recurrences,
  coverageGaps,
  asOf,
  windowDays = 7,
}) {
  if (!Array.isArray(anomalies) || !Array.isArray(retests) || !Array.isArray(recurrences))
    throw new TypeError("Invalid ledger inputs");
  const byKey = new Map();
  for (const anomaly of anomalies) {
    if (!byKey.has(anomaly.key)) byKey.set(anomaly.key, anomaly);
  }
  const records = [...byKey.values()]
    .map((anomaly) => {
      const key = anomaly.key;
      const mine = retests.filter((r) => r.key === key);
      const candidatePass = hasPassingRetest(mine, key, "candidate");
      const productionPasses = mine
        .filter((r) => r.tree === "production" && r.result === "pass")
        .sort((a, b) => a.at - b.at);
      const productionPass = productionPasses.length > 0;
      const lastProductionPass = productionPasses.at(-1);
      const recurrencesFor = recurrences
        .filter((r) => r.key === key)
        .map((r) => ({ at: r.at, evidence: r.evidence ?? [] }))
        .sort((a, b) => a.at - b.at);
      const closeBlocked = [];
      if (!productionPass) closeBlocked.push("production-retest-pending");
      if (anomaly.discovery === "self-report") closeBlocked.push("no-red-control");
      if (
        productionPass &&
        asOf - lastProductionPass.at < windowDays * DAY_MS
      )
        closeBlocked.push("recurrence-window-unproven");
      if (
        (coverageGaps ?? []).some((g) => g.key === key)
      )
        closeBlocked.push("coverage-open");
      if (recurrencesFor.length > 0) closeBlocked.push("recurrence-open");
      const status = recurrencesFor.length
        ? "reopened"
        : productionPass
          ? closeBlocked.length
            ? "fixed-production"
            : "closed"
          : candidatePass
            ? "fixed-candidate"
            : "open";
      return {
        key,
        title: anomaly.title,
        chain: anomaly.chain ?? "B",
        priority: anomaly.priority ?? "P1",
        discoveredAt: anomaly.discoveredAt,
        discovery: anomaly.discovery,
        versions: anomaly.versions ?? [],
        evidence: anomaly.evidence ?? [],
        retests: mine.sort((a, b) => a.at - b.at),
        recurrences: recurrencesFor,
        status,
        closeBlocked,
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key) || a.discoveredAt - b.discoveredAt);
  return { asOf, windowDays, records };
}

const CLOSE_BLOCKER_ITEMS = {
  "production-retest-pending":
    "缺少线上同口径复测（候选绿不关闭生产态）",
  "no-red-control": "发现凭据仅自报（T0），缺红对照，不立项关闭",
  "recurrence-window-unproven": "复测后无复发观察窗未满（默认 7 天）",
  "coverage-open": "存在与本异常相关的未覆盖缺口，缺覆盖不能关闭",
  "recurrence-open": "同键复发，记录已重开",
};

// ---------------------------------------------------------------- snapshot

export function assembleSnapshot({
  events,
  improvements = [],
  retests = [],
  recurrences = [],
  coverageGaps = [],
  stock = [],
  provenance,
  timezone,
}) {
  for (const event of events) assertRedacted(event);
  const projects = [...new Set(events.map((e) => e.project))].sort();
  return {
    snapshotVersion: RETROSPECTIVE_SNAPSHOT_VERSION,
    timezone,
    capturedAt: provenance?.capturedAt ?? null,
    provenance: provenance?.sources ?? [],
    declared: provenance?.declared ?? {},
    projects,
    events,
    improvements,
    retests,
    recurrences,
    coverageGaps,
    // Undated ledger stock: settlements the ledger cannot date. Disclosed in
    // the snapshot, never bucketed into a day — dating them would be a guess.
    stock,
  };
}

// ---------------------------------------------------------------- rendering

const fmtPct = (rate) => (rate === null ? "—" : `${Math.round(rate * 100)}%`);
const joinOr = (values, fallback) => (values.length ? values.join("、") : fallback);

export function renderDailyReport({ day, ledger, provenance, automatic = false }) {
  const lines = [];
  lines.push(`# 日复盘 · ${day.date}（${day.timezone}）`);
  lines.push("");
  lines.push(
    `**口径**：认领（claim）= 实际被接管，只数实际认领数；应接手（eligible）独立定义，凭可信前置记录与 claim 按源/项目/时窗左连接，分已接/明确漏接/待定/不可观测——数据不足时接管率与漏接显示未知，不把无覆盖渲染成零漏接；发送、送达、业务结果分列；只有需作答卡片计应答率；未知不是失败；被拒点击（转发副本/过期/越权卡）是拒绝事件，不是确认错投；未覆盖只披露；重复先去重再计数。`,
  );
  const declared = provenance?.declared ?? {};
  const versionLine = [
    declared.lineVersion ? `线上声明版 = ${declared.lineVersion}` : null,
    declared.candidateVersion ? `候选 = ${declared.candidateVersion}` : null,
  ]
    .filter(Boolean)
    .join("；");
  if (versionLine) {
    lines.push("");
    lines.push(`**版本口径**：${versionLine}。测试绿一律不算生产证据。`);
  }
  const sources = provenance?.sources ?? [];
  if (sources.length) {
    lines.push("");
    lines.push(
      `**证据来源**：${sources
        .map((s) => `${s.path}${s.environment ? `（${s.environment}${s.version ? `/${s.version}` : ""}）` : ""}`)
        .join("、")}；快照 ${provenance?.capturedAt ?? "无时间戳"}。`,
    );
  }
  lines.push("");
  lines.push(`## 计数（按 日期 × 项目 × 环境 × 版本 隔离）`);
  lines.push("");
  if (day.buckets.length === 0) {
    lines.push("本日无可投影事件。");
  } else {
    lines.push("| 桶（项目/环境/版本） | 链B实际认领 | 发送 | 送达 | 发送未知 | 回合结果 | 需作答卡（发/达/答/未答） | 应答率 | 重复 | 确认错投 | 拒绝 | 处置（拒/未服务/围栏） |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const bucket of day.buckets) {
      const b = bucket.chainB;
      const outcomes = Object.entries(b.turnOutcomes)
        .map(([k, n]) => `${k}×${n}`)
        .join("/") || "—";
      const cards = b.cards;
      lines.push(
        `| ${bucket.project}/${bucket.environment}/${bucket.version} | ${b.claims} | ${b.sends} | ${b.delivered} | ${b.sendUncertain} | ${outcomes} | ${cards.issued}/${cards.delivered}/${cards.answered}/${cards.unanswered} | ${fmtPct(cards.responseRate)} | ${b.duplicates} | ${b.misroutes} | ${b.refusals} | ${b.dispositions.refused}/${b.dispositions.unserved}/${b.dispositions.fenced} |`,
      );
    }
    lines.push("");
    const t = day.totals.chainB;
    lines.push(
      `合计：实际认领 ${t.claims}，发送 ${t.sends}，送达 ${t.delivered}，发送未知 ${t.sendUncertain}，回合完成 ${t.settledCompleted}，需作答卡 ${t.cards.issued}（达 ${t.cards.delivered}/答 ${t.cards.answered}/未答 ${t.cards.unanswered}/待答 ${t.cards.pending}），应答率 ${fmtPct(
        t.cards.answered + t.cards.unanswered > 0
          ? t.cards.answered / (t.cards.answered + t.cards.unanswered)
          : null,
      )}，重复 ${t.duplicates}，确认错投 ${t.misroutes}，拒绝 ${t.refusals}。`,
    );
    const g = day.eligibility;
    lines.push("");
    lines.push(
      g.observedBuckets === 0
        ? `接管覆盖：未知（无任何应接手资格观测${g.unobservedBuckets ? `；${g.unobservedBuckets} 桶仅有认领/投递而无上游分母` : ""}）——不将无覆盖渲染为零漏接。`
        : `接管覆盖：已接 ${g.claimed}，明确漏接 ${g.missed}，待定 ${g.pending}，不可观测 ${g.unobserved}（观察 ${g.observedBuckets} 桶${g.unobservedBuckets ? `，另有 ${g.unobservedBuckets} 桶无资格观测` : ""}）；接管率 ${
            g.takeoverRate === null ? "未知" : fmtPct(g.takeoverRate)
          }。`,
    );
    const a = day.totals.chainA;
    lines.push("");
    lines.push(
      `链A（派工）：登记 ${a.registered}，接手 ${a.claimed}，交付 ${a.delivered}，未接手 ${a.notClaimed}，未受管 ${a.unmanaged}，故障通知 ${a.faultNotices}；终态 ${joinOr(
        Object.entries(a.settled).map(([k, n]) => `${k}×${n}`),
        "—",
      )}；未覆盖派工 未知（无结构化派工登记，链 A 分母不成立）。`,
    );
  }
  if (day.integrityViolations.length) {
    lines.push("");
    lines.push(`**账目完整性警告**：${day.integrityViolations.join("、")}（凭据链断裂，须先修复账目再引用计数）。`);
  }
  const coverage = day.buckets.flatMap((b) =>
    b.coverage.map((g) => ({ bucket: `${b.project}/${b.environment}/${b.version}`, ...g })),
  );
  if (coverage.length) {
    lines.push("");
    lines.push(`## 未覆盖（只披露，不计失败）`);
    lines.push("");
    for (const gap of coverage) lines.push(`- ${gap.bucket}：${gap.note}`);
  }
  lines.push("");
  lines.push(`## 异常与改进账本（去重键 = 根因键，复发重开，缺覆盖不关闭）`);
  lines.push("");
  if (!ledger || ledger.records.length === 0) {
    lines.push("本日无在账异常。");
  } else {
    lines.push("| 键 | 状态 | 发现（日期/凭据强度） | 复测（同口径） | 复发 | 关闭受阻 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const record of ledger.records) {
      const retests = record.retests
        .map((r) => `${r.tree}/${r.result}${r.controlRed ? "（有红对照）" : ""}`)
        .join("、") || "—";
      const recurrences = record.recurrences.length
        ? record.recurrences.map((r) => new Date(r.at).toISOString().slice(0, 10)).join("、")
        : "—";
      const blockers = joinOr(record.closeBlocked.map((b) => CLOSE_BLOCKER_ITEMS[b] ?? b), "—");
      lines.push(
        `| ${record.key} | ${record.status} | ${new Date(record.discoveredAt).toISOString().slice(0, 10)} / ${record.discovery} | ${retests} | ${recurrences} | ${blockers} |`,
      );
    }
  }
  const candidates = [];
  for (const record of ledger?.records ?? [])
    if (record.closeBlocked.length)
      candidates.push(
        `${record.key}：${record.closeBlocked.map((b) => CLOSE_BLOCKER_ITEMS[b] ?? b).join("；")}。`,
      );
  candidates.push("业务「已应答」关联（回复/点卡与原 messageId 同源绑定）未接线：转发副本点击不得计应答，被拒只记拒绝事件——待派生关联落地。");
  candidates.push("应接手资格前置记录未接线（受管围栏行是拒绝记录，不是资格证据）：接管率与漏接保持未知，直到存在结构化的入站派工登记。");
  candidates.push("普通路由机会分母未定义（普通入站无 claim 行）：实际认领只统计受管链 B，普通链只披露。");
  candidates.push("派工链结构化派工登记缺失：链 A 分母不成立，未受管派工只计数不入分母。");
  candidates.push("决策卡关闭原因在状态里不可区分（到期 vs 撤销 vs 被顶替）：非到期关闭一律保守排除出应答率分母。");
  lines.push("");
  lines.push(`## 改进候选`);
  lines.push("");
  for (const candidate of candidates) lines.push(`- ${candidate}`);
  lines.push("");
  lines.push(
    `## 调度声明`,
  );
  lines.push("");
  lines.push(
    automatic
      ? `本地自动日结：复用宿主既有检查 tick，按配置时区处理已结束的自然日；产物仅落私有目录，未向飞书发送，本文件不要求用户发命令。`
      : `每日自动调度未接入：本报告由本地命令按需生成（\`scripts/daily-retrospective.mjs\`），无定时器、无新宿主轮询器；与管理线会合前不建轮询器、不部署、不写生产。`,
  );
  lines.push("");
  return lines.join("\n");
}
