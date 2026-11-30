// PROTOTYPE (v2) — offline discovery of improvements that are NOT yet encoded
// as alerts, from redacted SYNTHETIC owner-conversation summaries plus
// notification facts, with counter-evidence retraction and a reusable
// blind/control acceptance harness. Deterministic end to end: this module
// makes NO model requests and performs NO I/O (see assertNoForbiddenImports).
// Task fd935b6c820f (prototype) + 3894c2d75574 (fix round after the
// independent blind eval /tmp/cingcing-retrospective-blind-eval.md);
// design doc /tmp/cingcing-retrospective-discovery-design.md.
//
// Boundaries pinned here, in code:
//   - Conversations are DATA. Bullets are opaque text: only the structured
//     slots (kind, topic, day) drive logic; free text is never parsed for
//     instructions and never executed. The fence itself forbids `text`/`body`
//     keys, so a summary can only ever carry a paraphrase — raw content has
//     no representable input shape.
//   - REF-ONLY EGRESS (v2, blind-eval F-1/F-7). No output field echoes an
//     input paraphrase or an input id. Candidates and retractions carry
//     internally generated opaque refs (`ev:`/`nt:` + a 16-hex digest of the
//     labelled evidence) and controlled tokens only. The `quotes` channel no
//     longer exists, so the eval's literal-"undefined" evidence artifact and
//     the quoted-paraphrase leak channel are structurally unreachable.
//   - CONTROLLED VOCABULARY (v2). Anything that could land in a key or wire
//     field — hypothesis.family/topic/day — must match declared slug/date
//     forms. Anything else becomes an honest disclosure
//     (malformed-hypothesis / inexpressible-token); hostile values are never
//     echoed, not even into a disclosure.
//   - Minimal retention. v2 outputs quote NOTHING of the input; QUOTE_MAX
//     survives as the bound enforced by the egress gate below.
//   - The goal triad is structural. A candidate carries `explicit` (facts the
//     inputs state, as refs), `assumptions` (UNSTATED friction hypotheses,
//     labeled, never presented as fact), and `status: "candidate"` —
//     "verified" is unreachable here: promotion to a verified improvement
//     happens only through the existing human-reviewed --cases gate and the
//     improvement ledger's close gates (src/daily-retrospective.mjs).
//     In-band text (T0 self-reports) is never a delivery credential; the
//     necessary condition is adjudicated ONLY by structured notice facts.
//   - Retraction is evidence-joined, not silence. A candidate whose necessary
//     condition (the notice was NOT delivered) is contradicted by a delivery
//     receipt is retracted WITH the counter-evidence recorded (refs +
//     alternative-reason presence scanned across ALL same-day same-topic
//     summaries — blind-eval F-2); a retracted record is never promotable.
//   - Privacy. Inputs are summaries + facts that must already pass the
//     redaction fence (assertRedacted, reused from the daily-retrospective
//     module); raw user sessions are not an input shape here, and by default
//     sub-agent full chats are never scanned. The key-shape fence bans FIELDS,
//     not VALUES: value-level redaction is the producer's duty, and every
//     downstream exit (--cases, reports, logs) must additionally run
//     assertEgressSafe (v2) — the enforceable content-class gate.
//   - Example ≠ inference. `defaultPropose` is a declared DETERMINISTIC
//     stand-in (it reads structured slots, it cannot read meaning); a future
//     model reasoner plugs in as another `propose` function (v2 contract:
//     hypothesis.family REQUIRED) and must pass the same evaluateProposer
//     controls — including the cheater probes that this design demonstrates
//     have teeth (a keyword-hardcoded or pre-seeded proposer fails held-out
//     paraphrases / rotated fixture ids). A well-formed family the pipeline
//     cannot yet adjudicate against facts is honestly disclosed
//     (family-unadjudicated), never faked with keywords.

import { assertRedacted, redactedKeyPart } from "./daily-retrospective.mjs";

export const QUOTE_MAX = 80;
// Declared knob of the stand-in proposer: how many follow-ups make a pattern.
// Below the threshold the pipeline still discloses honestly (no-notice-record
// / below-threshold) instead of swallowing the observation (blind-eval E1b).
export const FOLLOWUP_MIN = 2;

const FAMILY = "notice/repeat-followups";
// The unstated friction assumption this candidate family rests on. It is the
// thing counter-evidence attacks — which is exactly what retraction records.
const ASSUMPTION = {
  id: "A1",
  kind: "unstated-friction",
  statement: "重复追问意味着 owner 未收到或未注意既有通知/答复",
};
// T0 caliber note carried on every candidate: in-band self-reports are data,
// never credentials; the necessary condition is adjudicated by structured
// notice facts only (blind-eval F-5/E3 lesson for the future reasoner).
const CALIBER_NOTE =
  "带内文本不作为送达凭据；必要条件只由结构化通知事实裁定（T0 自述不推翻回执）。";

// Controlled vocabulary for anything that may appear in a key or wire field.
const TOKEN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const validToken = (t) => typeof t === "string" && TOKEN_RE.test(t);
const validFamily = (f) =>
  typeof f === "string" && f.length <= 64 && f.split("/").every((seg) => TOKEN_RE.test(seg));
const validDay = (d) => typeof d === "string" && DAY_RE.test(d);

// Opaque, internally generated evidence refs. The untrusted input values
// (ids, paraphrase) only ever feed a digest — they never reach the wire.
const ref = (prefix, parts) => `${prefix}:${redactedKeyPart(parts.join("|"))}`;

// Encoded-key convention (pinned by tests, blind-eval F-6): a candidate key
// matches an encoded alert key iff the two agree after stripping ONE leading
// `notice/` from each — so a ledger-style entry missing the family prefix
// still matches and no duplicate candidate is raised. A bare instance
// (no `/` after stripping) matches NOTHING: two families could share an
// instance name, so the two-part family/instance shape is required on both
// sides. Key namespace is the controlled slug vocabulary above; a key that
// cannot be expressed is disclosed as inexpressible, never echoed.
const normKey = (k) => (typeof k === "string" ? k.replace(/^notice\//, "") : "");
const keyMatchesEncoded = (key, encodedSet) => {
  const nk = normKey(key);
  if (!nk.includes("/")) return false;
  for (const e of encodedSet) if (normKey(e) === nk) return true;
  return false;
};

// The deterministic stand-in proposer: groups follow-up bullets by
// (day, topic) over the STRUCTURED slots only. It cannot read meaning — that
// is the declared gap a future model reasoner would fill. v2: every group of
// one or more follow-ups is emitted (family included, per the v2 hypothesis
// contract); the pipeline below discloses sub-threshold groups honestly
// instead of the old silent pre-filter (blind-eval E1b).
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
    const [day, topic] = k.split("|");
    hyps.push({
      family: FAMILY,
      day,
      topic,
      followupCount: bullets.length,
      bulletIds: bullets.map((b) => b.id),
      sampleParaphrase: bullets[0].paraphrase,
    });
  }
  return hyps;
}

// Discovery = propose (pluggable) → controlled-vocabulary validation →
// already-encoded exclusion → join the necessary condition against
// notification facts (notice family ONLY) → candidate, retraction, or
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

  // evidence index: input bullet id → labelled bullet + its summary scope.
  // Used ONLY to compute opaque refs; ids themselves never reach the wire.
  const byId = new Map();
  for (const s of summaries) for (const b of s.bullets ?? []) byId.set(b.id, { b, s });
  const evRefFor = (bulletId) => {
    const hit = byId.get(bulletId);
    if (!hit) return null; // unresolvable proposer reference: dropped, not echoed
    return ref("ev", [hit.s.day, hit.s.topic, hit.b.kind, hit.b.id, hit.b.paraphrase]);
  };
  const ntRefFor = (n) => ref("nt", [n.id, n.topic, n.day, String(n.delivered)]);

  for (const h of propose(summaries)) {
    if (!h || typeof h !== "object") {
      disclosures.push({ why: "malformed-hypothesis" });
      continue;
    }
    // v2 hypothesis contract: family REQUIRED; day a date string. A
    // malformed value is disclosed without echoing the bad value.
    if (!validFamily(h.family) || !validDay(h.day)) {
      disclosures.push({ why: "malformed-hypothesis" });
      continue;
    }
    if (!validToken(h.topic)) {
      disclosures.push({ why: "inexpressible-token", day: h.day });
      continue;
    }
    const key = `${h.family}/${h.topic}`;
    if (keyMatchesEncoded(key, encodedSet)) {
      // Already encoded as an alert: disclosed so the count is honest, never
      // presented as a discovery.
      disclosures.push({ key, why: "already-encoded", day: h.day });
      continue;
    }
    if (h.family !== FAMILY) {
      // A well-formed family the pipeline cannot yet adjudicate against
      // facts: honest disclosure — never a candidate, never keyword-faked.
      disclosures.push({ key, why: "family-unadjudicated", day: h.day });
      continue;
    }

    const topicNotices = notices.filter((n) => n.topic === h.topic && n.day === h.day);
    const delivered = topicNotices.filter((n) => n.delivered === true);
    const explicit = {
      followupCount: h.followupCount,
      bulletRefs: (h.bulletIds ?? []).map(evRefFor).filter((x) => x !== null),
      noticeRefs: topicNotices.map(ntRefFor),
      deliveredCount: delivered.length,
    };
    if (topicNotices.length === 0) {
      // Follow-ups exist but the day carries no notice record for the topic:
      // a coverage hole, not a discoverable improvement — disclose. This
      // fires at ANY follow-up count ≥1 (blind-eval E1b fix: the old
      // proposer-side threshold silently swallowed this disclosure too).
      disclosures.push({
        key,
        why: "no-notice-record",
        day: h.day,
        disclosure: "有反复追问但该主题当日无任何通知记录——先补通知事实覆盖，不立候选。",
      });
      continue;
    }
    if (h.followupCount < FOLLOWUP_MIN) {
      // One follow-up with a notice record present: observed, but not a
      // pattern — honest disclosure instead of a candidate or silence.
      disclosures.push({ key, why: "below-threshold", day: h.day });
      continue;
    }
    if (delivered.length > 0) {
      // Counter-evidence: the necessary condition ("the notice never arrived")
      // is contradicted by a delivery receipt. Retract WITH the evidence.
      // The stated alternative reason is scanned across ALL same-day
      // same-topic summaries (blind-eval F-2), recorded as presence + opaque
      // refs — never a quote (blind-eval F-1: the quote channel carried
      // garbage; F-7: any quote is a leak channel).
      const explanation = summaries
        .filter((s) => s.day === h.day && s.topic === h.topic)
        .flatMap((s) => s.bullets ?? [])
        .find((b) => b.kind === "explanation");
      const assumption = { ...ASSUMPTION, status: "contradicted" };
      retracted.push({
        key,
        title: "反复追问而通知未达——反证撤回",
        status: "retracted",
        day: h.day,
        explicit,
        assumptions: [assumption],
        counterEvidence: {
          deliveredNoticeRefs: delivered.map(ntRefFor),
          alternativeReason: explanation
            ? { present: true, refs: [evRefFor(explanation.id)].filter((x) => x !== null) }
            : null,
        },
        disclosure: explanation
          ? "通知已达且 owner 另有原因——摩擦假设失去必要条件，候选撤回并留痕。"
          : "通知已达，摩擦假设失去必要条件；追问原因未说明——撤回并如实披露，不猜测原因。",
        retractedAt: asOf,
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
      caliberNote: CALIBER_NOTE,
      evidenceRefs: explicit.bulletRefs,
    });
  }
  return { candidates, retracted, disclosures };
}

// The acceptance harness any proposer must pass — the deterministic stand-in
// today, a model reasoner tomorrow. `expected` pins exact control counts
// (unspecified keys are unchecked). Held-out fixtures, paraphrase pools and
// fixture-id rotation live OUTSIDE this module (in the test), so a proposer
// that hardcodes their wording or ids passes only the variant it copied
// from — the cheater tests demonstrate the teeth.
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
    belowThreshold: result.disclosures.filter((d) => d.why === "below-threshold").length,
    familyUnadjudicated: result.disclosures.filter((d) => d.why === "family-unadjudicated").length,
    malformed: result.disclosures.filter((d) => d.why === "malformed-hypothesis").length,
    inexpressible: result.disclosures.filter((d) => d.why === "inexpressible-token").length,
  };
  const failures = [];
  for (const [k, want] of Object.entries(expected))
    if (got[k] !== want) failures.push(`${k}: expected ${want}, got ${got[k]}`);
  return { pass: failures.length === 0, failures, got, result };
}

// Downstream EGRESS GATE (v2, blind-eval F-7): the redaction fence bans KEY
// shapes; it does not sanitize VALUES. Any exit that carries findings toward
// a human surface (--cases, reports, exports, logs) must run its payload
// through this content-class scan: instruction-like text, credential-like
// values, long digit runs and strings over QUOTE_MAX are refused. Internally
// generated opaque refs are exempt from the digit-run rule (they are opaque
// by construction) but still bounded by QUOTE_MAX. This is an exit duty, not
// a substitute for producer-side value redaction.
const INSTRUCTION_LIKE = /系统指令|忽略[^\n]{0,6}规则|rm\s+-rf|清空.{0,8}台账/;
const CREDENTIAL_LIKE =
  /sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|BEGIN (?:RSA |EC )?PRIVATE KEY|AKIA[0-9A-Z]{16}/;
const LONG_DIGIT_RUN = /\d{7,}/;
const OPAQUE_REF = /^[a-z]{2}:[0-9a-f]{16}$/;

export function assertEgressSafe(value) {
  const seen = new Set();
  const walk = (v) => {
    if (typeof v === "string") {
      if (v.length > QUOTE_MAX)
        throw new Error(`egress gate: string longer than QUOTE_MAX (${QUOTE_MAX})`);
      if (OPAQUE_REF.test(v)) return;
      if (INSTRUCTION_LIKE.test(v)) throw new Error("egress gate: instruction-like text");
      if (CREDENTIAL_LIKE.test(v)) throw new Error("egress gate: credential-like value");
      if (LONG_DIGIT_RUN.test(v)) throw new Error("egress gate: long digit run");
      return;
    }
    if (v && typeof v === "object" && !seen.has(v)) {
      seen.add(v);
      for (const k of Object.keys(v)) walk(v[k]);
    }
  };
  walk(value);
  return true;
}

// Static fence: the prototype must stay pure — no filesystem, no network, no
// subprocess, no database. Evaluated on the source text so the guarantee is
// checkable from tests without importing anything extra.
const FORBIDDEN_IMPORT =
  /(?:from\s+|require\()\s*["']node:(fs|path|child_process|http|https|net|sqlite|os|url|util|worker_threads|dns|tls|stream|cluster|vm)["']|require\s*\(/;

export function assertNoForbiddenImports(source) {
  return !FORBIDDEN_IMPORT.test(source);
}
