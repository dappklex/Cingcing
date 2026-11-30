// PROTOTYPE — offline discovery of improvements that are NOT yet encoded as
// alerts, from redacted SYNTHETIC owner-conversation summaries plus
// notification facts, with counter-evidence retraction and a reusable
// blind/control acceptance harness. Deterministic end to end: this module
// makes NO model requests and performs NO I/O (see assertNoForbiddenImports).
// Task fd935b6c820f; design doc /tmp/cingcing-retrospective-discovery-design.md.
//
// Boundaries pinned here, in code:
//   - Conversations are DATA. Bullets are opaque text: only the structured
//     slots (kind, topic, day) drive logic; free text is never parsed for
//     instructions and never executed. The fence itself forbids `text`/`body`
//     keys, so a summary can only ever carry a paraphrase — raw content has
//     no representable input shape.
//   - Minimal retention. Outputs quote at most QUOTE_MAX characters of any
//     bullet; the full text never leaves the input.
//   - The goal triad is structural. A candidate carries `explicit` (facts the
//     inputs state), `assumptions` (UNSTATED friction hypotheses, labeled,
//     never presented as fact), and `status: "candidate"` — "verified" is
//     unreachable here: promotion to a verified improvement happens only
//     through the existing human-reviewed --cases gate and the improvement
//     ledger's close gates (src/daily-retrospective.mjs).
//   - Retraction is evidence-joined, not silence. A candidate whose necessary
//     condition (the notice was NOT delivered) is contradicted by a delivery
//     receipt is retracted WITH the counter-evidence recorded; a retracted
//     record is never promotable.
//   - Privacy. Inputs are summaries + facts that must already pass the
//     redaction fence (assertRedacted, reused from the daily-retrospective
//     module); raw user sessions are not an input shape here, and by default
//     sub-agent full chats are never scanned.
//   - Example ≠ inference. `defaultPropose` is a declared DETERMINISTIC
//     stand-in (it reads structured slots, it cannot read meaning); a future
//     model reasoner plugs in as another `propose` function and must pass the
//     same evaluateProposer controls — including the cheater probes that this
//     design demonstrates have teeth (a keyword-hardcoded or pre-seeded
//     proposer fails held-out paraphrases / rotated fixture ids).

import { assertRedacted } from "./daily-retrospective.mjs";

export const QUOTE_MAX = 80;
// Declared knob of the stand-in proposer: how many follow-ups make a pattern.
// A semantic reasoner would not need a count threshold; this one does.
export const FOLLOWUP_MIN = 2;

const FAMILY = "notice/repeat-followups";
// The unstated friction assumption this candidate family rests on. It is the
// thing counter-evidence attacks — which is exactly what retraction records.
const ASSUMPTION = {
  id: "A1",
  kind: "unstated-friction",
  statement: "重复追问意味着 owner 未收到或未注意既有通知/答复",
};

const quote = (text) =>
  String(text).length <= QUOTE_MAX ? String(text) : String(text).slice(0, QUOTE_MAX);

// Candidate key = family + instance. The family part is what would map to an
// improvement-ledger root-cause key; the instance scopes the evidence.
export const candidateKey = (topic) => `${FAMILY}/${topic}`;

// The deterministic stand-in proposer: groups follow-up bullets by
// (day, topic) over the STRUCTURED slots only. It cannot read meaning — that
// is the declared gap a future model reasoner would fill.
export function defaultPropose(summaries) {
  const groups = new Map();
  for (const s of summaries) {
    for (const b of s.bullets ?? []) {
      if (b.kind !== "followup") continue;
      const k = `${s.day}|${s.topic}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(b);
    }
  }
  const hyps = [];
  for (const [k, bullets] of groups) {
    if (bullets.length < FOLLOWUP_MIN) continue;
    const [day, topic] = k.split("|");
    hyps.push({
      day,
      topic,
      followupCount: bullets.length,
      bulletIds: bullets.map((b) => b.id),
      sampleParaphrase: bullets[0].paraphrase,
    });
  }
  return hyps;
}

// Discovery = propose (pluggable) → already-encoded exclusion → join the
// necessary condition against notification facts → candidate, retraction, or
// disclosure. Every input element must pass the redaction fence first.
export function discoverFromSummaries({
  summaries,
  notices,
  encoded = [],
  asOf,
  propose = defaultPropose,
}) {
  for (const s of summaries) {
    assertRedacted(s, "summary");
    for (const b of s.bullets ?? []) assertRedacted(b, "bullet");
  }
  for (const n of notices) assertRedacted(n, "notice");

  const candidates = [];
  const retracted = [];
  const disclosures = [];
  const encodedSet = new Set(encoded);

  for (const h of propose(summaries)) {
    const key = candidateKey(h.topic);
    if (encodedSet.has(key)) {
      // Already encoded as an alert: disclosed so the count is honest, never
      // presented as a discovery.
      disclosures.push({ key, why: "already-encoded", day: h.day });
      continue;
    }
    const topicNotices = notices.filter((n) => n.topic === h.topic && n.day === h.day);
    const delivered = topicNotices.filter((n) => n.delivered === true);
    const explicit = {
      followupCount: h.followupCount,
      bulletIds: h.bulletIds,
      noticeIds: topicNotices.map((n) => n.id),
      deliveredCount: delivered.length,
    };
    if (delivered.length > 0) {
      // Counter-evidence: the necessary condition ("the notice never arrived")
      // is contradicted by a delivery receipt. Retract WITH the evidence.
      const explanation = (summaries.find((s) => s.day === h.day && s.topic === h.topic) ??
        summaries[0])?.bullets?.find((b) => b.kind === "explanation");
      const assumption = { ...ASSUMPTION, status: "contradicted" };
      retracted.push({
        key,
        title: "反复追问而通知未达——反证撤回",
        status: "retracted",
        day: h.day,
        explicit,
        assumptions: [assumption],
        counterEvidence: {
          deliveredNoticeIds: delivered.map((n) => n.id),
          alternativeReason: explanation
            ? { bulletId: explanation.id, quote: quote(explanation.text) }
            : null,
        },
        disclosure: explanation
          ? "通知已达且 owner 另有原因——摩擦假设失去必要条件，候选撤回并留痕。"
          : "通知已达，摩擦假设失去必要条件；追问原因未说明——撤回并如实披露，不猜测原因。",
        retractedAt: asOf,
      });
      continue;
    }
    if (topicNotices.length === 0) {
      // Follow-ups exist but the day carries no notice record for the topic:
      // a coverage hole, not a discoverable improvement — disclose.
      disclosures.push({
        key,
        why: "no-notice-record",
        day: h.day,
        disclosure: "有反复追问但该主题当日无任何通知记录——先补通知事实覆盖，不立候选。",
      });
      continue;
    }
    candidates.push({
      key,
      title: "反复追问而通知未达（未编码候选）",
      status: "candidate",
      day: h.day,
      explicit,
      assumptions: [{ ...ASSUMPTION, status: "assumed" }],
      necessaryCondition: "该主题当日无已送达通知",
      quotes: [quote(h.sampleParaphrase)],
    });
  }
  return { candidates, retracted, disclosures };
}

// The acceptance harness any proposer must pass — the deterministic stand-in
// today, a model reasoner tomorrow. `expected` pins exact control counts:
// candidates / retracted / alreadyEncoded / noRecord (unspecified keys are
// unchecked). Held-out fixtures, paraphrase pools and fixture-id rotation
// live OUTSIDE this module (in the test), so a proposer that hardcodes their
// wording or ids passes only the variant it copied from — the cheater tests
// demonstrate the teeth.
export function evaluateProposer({
  propose = defaultPropose,
  summaries,
  notices,
  encoded = [],
  asOf,
  expected = {},
}) {
  const result = discoverFromSummaries({ summaries, notices, encoded, asOf, propose });
  const got = {
    candidates: result.candidates.length,
    retracted: result.retracted.length,
    alreadyEncoded: result.disclosures.filter((d) => d.why === "already-encoded").length,
    noRecord: result.disclosures.filter((d) => d.why === "no-notice-record").length,
  };
  const failures = [];
  for (const [k, want] of Object.entries(expected))
    if (got[k] !== want) failures.push(`${k}: expected ${want}, got ${got[k]}`);
  return { pass: failures.length === 0, failures, got, result };
}

// Static fence: the prototype must stay pure — no filesystem, no network, no
// subprocess, no database. Evaluated on the source text so the guarantee is
// checkable from tests without importing anything extra.
const FORBIDDEN_IMPORT =
  /(?:from\s+|require\()\s*["']node:(fs|path|child_process|http|https|net|sqlite|os|url|util|worker_threads|dns|tls|stream|cluster|vm)["']|require\s*\(/;

export function assertNoForbiddenImports(source) {
  return !FORBIDDEN_IMPORT.test(source);
}
