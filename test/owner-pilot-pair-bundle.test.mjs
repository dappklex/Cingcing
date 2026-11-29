// The actual paired publisher output (bundleOwnerPair) for a synthetic site.
// Static facts of the formal entries that no fixture may contradict: the
// candidate's startup is one-time per stage, its trusted decision persists
// before it composes behind the runtime's boundary, and the fallback never
// inherits the candidate's attempt, its proposal, a trusted handover handler
// or a composition from a residual selection file.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleOwnerPair } from "../scripts/release/bundle-owner-pair.mjs";

const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));

async function pair(t) {
  const stage = realpathSync(mkdtempSync(join(tmpdir(), "cingcing-pair-bundle-")));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const candidate = join(stage, "candidate"),
    fallback = join(stage, "rollback");
  mkdirSync(candidate);
  mkdirSync(fallback);
  // No release lineage and no production seal: the site is synthetic.
  const site = {
    stage,
    candidate,
    fallback,
    home: join(stage, "home"),
    hostProfile: join(stage, "profile"),
    stateDir: join(stage, "home/.local/share/cingcing"),
    oldRoot: join(stage, "original"),
    retiredRoot: join(stage, "original-retired"),
    backup: join(stage, "stopped-backup"),
    retiredCandidate: join(stage, "candidate-retired"),
    initialSchema: 6,
    runtimeId: "offline-pair-bundle",
    managedClaudeRouting: {
      projects: [{ projectId: "p", ownerId: "o", appId: "a" }],
      profile: {
        id: "claude-loopback",
        provider: "claude",
        mode: "fixture",
        executable: "/opt/homebrew/bin/claude",
        model: "m",
        contractVersion: "claude-dm-v1",
        contract: "c",
        endpoint: "http://127.0.0.1:9",
      },
    },
  };
  await bundleOwnerPair(root, site);
  return {
    candidate: readFileSync(join(candidate, "main.mjs"), "utf8"),
    fallback: readFileSync(join(fallback, "main.mjs"), "utf8"),
  };
}

const positions = (text, needle) => {
  const found = [];
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1))
    found.push(i);
  return found;
};

test("the published candidate writes its one-time attempt before createAtomicPlugin and nothing in either entry removes it", async (t) => {
  const { candidate, fallback } = await pair(t);
  // The activation writes the attempt exclusively, before the plugin exists.
  const writes = positions(candidate, 'join7(site.stage, "candidate-attempt.json")');
  assert.equal(writes.length, 1);
  const gate = candidate.slice(writes[0], writes[0] + 400);
  assert.match(gate, /\{ flag: "wx", mode: 384 \}/);
  const composition = candidate.indexOf("plugin = createAtomicPlugin(publishedHost");
  assert.ok(composition > writes[0], "the attempt precedes the composition");
  // Every other mention reads the attempt (predecessor checks, the writer's own
  // generation and hashes); the only unlink in the entry is the interlock.
  for (const at of positions(candidate, "candidate-attempt.json"))
    assert.doesNotMatch(candidate.slice(at - 60, at), /unlink|rmSync|remove/);
  const [unlink] = positions(candidate, "unlinkSync(");
  const interlock = candidate.indexOf("function writerExclusion(stateDir)");
  assert.ok(interlock > 0 && unlink > interlock);
  assert.ok(unlink < candidate.indexOf("function auditBalances(", interlock));
  assert.deepEqual(positions(candidate, "rmSync("), []);
  assert.match(candidate, /function writerExclusion\(stateDir\) \{\n  const path = join6\(stateDir, "worker\.lock"\)/);
  // A failed activation releases the interlock only: the attempt stays, so the
  // stage cannot be activated again ("Do not turn a lost loader ACK or reload
  // into another live startup").
  const release = candidate.indexOf("if (!plugin) interlock.release()");
  assert.ok(release > composition);
  // The fallback only reads the attempt to prove whether one was made.
  const mentions = positions(fallback, "candidate-attempt.json");
  assert.equal(mentions.length, 1);
  // Re-pinned (事实已变, fallback credential gate): the gate module's
  // `node:path` static import shifts the esbuild alias for `join` in the
  // fallback bundle from join6 to join7. The exact alias stays pinned (not
  // widened to join\d+) — the fact guarded is unchanged: the candidate's
  // one-time attempt is only ever read, never removed, by either entry.
  assert.match(fallback.slice(mentions[0] - 60, mentions[0] + 40), /absent\(join7\(site\.stage, "candidate-attempt\.json"\)\)/);
  assert.match(fallback, /receipt\.attempted === true/);
});

test("the published candidate's trusted decision handler persists first and composes in the same instance behind the runtime's boundary; the fallback registers no trusted handler and never composes from a residual selection file", async (t) => {
  const { candidate, fallback } = await pair(t);
  const start = candidate.indexOf('handle("decide-owner-pilot-claude-handover"');
  const withdraw = candidate.indexOf('handle("withdraw-owner-pilot-claude-handover"', start);
  const end = candidate.indexOf('handle("owner-pilot-input"', withdraw);
  assert.ok(start > 0 && withdraw > start && end > withdraw);
  const handler = candidate.slice(start, withdraw);
  // The decision is appended once, inside the transaction; a resumption of the
  // same decision composes again and never appends.
  assert.match(handler, /if \(!resuming\) \{\s*const decidedAt = Date\.now\(\);\s*entry = await conflictOf\(\s*ownerPilotHandoverDecisionRefusal,\s*input,\s*\(state\) =>\s*decideOwnerPilotHandover\(state, \{\s*projectId,\s*decidedAt,\s*notBefore: decidedAt\s*\}\)\s*\);\s*\}/);
  assert.equal(positions(handler, "decideOwnerPilotHandover(").length, 1);
  // The boundary of the async window, in order: the target's private-chat
  // sources are held, the decision is persisted, the route is composed
  // against it, attached to the instance, and only then are the sources
  // resumed through it.
  const order = [
    'if (resuming && claudeRoutingStatus.status === "composed")',
    "runtime.holdClaudeTarget(projectId)",
    "decideOwnerPilotHandover(",
    "composeClaudeRoute({ resuming })",
    "atomic.attachClaudeRouting(composed.route)",
    "runtime.releaseClaudeTarget(projectId, composed.route)",
  ].map((needle) => {
    const at = handler.indexOf(needle);
    assert.ok(at > 0, needle);
    return at;
  });
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // A refusal or a failed persistence releases the boundary with the previous
  // route: the held sources take the path they had.
  assert.match(handler, /catch \(error\d*\) \{\s*runtime\.releaseClaudeTarget\(projectId, null\);\s*throw error\d*;\s*\}/);
  // A resumed decision that failed again keeps its suspended route: the
  // previous route is closed only when it is another one (closing it would
  // close the residual claims the attached route still answers with).
  assert.match(handler, /runtime\.releaseClaudeTarget\(projectId, composed\.route\);\s*if \((previous\w*) !== composed\.route\) await \1\?\.close\?\.\(\);/);
  // The handler's composition (the helper defined beside it) is the route
  // module's own start, with the carried proposal, the Core store and the one
  // trusted secrets reader (a live Claude profile's credential, read by the
  // CLI adapter at launch — never here); a failure leaves a suspended route,
  // and a resumed failure keeps it.
  assert.match(candidate, /const route = await claude\.startManagedClaudeRouting\(\{\s*projects,\s*profile,\s*file: claudeLedger,\s*core: store,\s*credentials: claudeCredentials\s*\}\)/);
  assert.match(candidate, /const claudeCredentials = \{ get: \(key\) => secrets\.get\(key\) \};/);
  // Every composition passes that same reader; nothing else reads a secret
  // for the route.
  assert.equal(positions(candidate, "credentials: claudeCredentials").length, 3);
  assert.match(candidate, /route: suspendedClaudeRouting\(named, code, claude\)/);
  // Every residual reader is handed the Core store beside the ledger path —
  // a ledger is trusted by Core's record alone, never opened for reading
  // without it — at all three sites (the suspended route, the ordinary
  // residual, the activation residual).
  assert.equal(positions(candidate, "openManagedClaudeClaims({ file: claudeLedger, core: store })").length, 3);
  assert.match(candidate, /if \(resuming && claudeRoutingStatus\.status === "suspended" && claudeRouting\)\s*return \{ route: claudeRouting, routing: claudeRoutingStatus \};/);
  // Exactly three compositions exist in the entry: the ordinary selection, the
  // activation, and the decision's own — none anywhere else.
  assert.equal(positions(candidate, "startManagedClaudeRouting(").length, 3);
  const activation = candidate.indexOf("claude.startManagedClaudeRouting(selection)");
  assert.ok(activation > 0 && activation < start);
  // The runtime holds the target's private-chat sources at both entries (the
  // ingress descriptor and incoming) and resumes them through the attached
  // route; the atomic composition attaches once at activation.
  assert.equal(positions(candidate, "this.claudeTargetHeld(id").length, 2);
  assert.match(candidate, /holdClaudeTarget\(projectId\) \{\s*if \(this\.#claudeHandover\.has\(projectId\)\)\s*throw Object\.assign\(new Error\("Claude handover already in progress"\), \{\s*code: "claude_handover_busy"\s*\}\);/);
  assert.match(candidate, /attachClaudeRouting\(route\) \{\n      claudeRouting = route;\n    \}/);
  // The trusted withdrawal takes the same per-project boundary before it
  // touches the route or the record (a withdrawal and a decision of one
  // project never cross), and releases a suspended route's fence in the same
  // instance: residual claims only, visible as unavailable; the held sources
  // resume through the route the withdrawal left. A suspended route settles
  // its drain from the readable original ledger before the record is touched
  // — only the residual it opened, of the same ledger, with nothing in
  // flight and every reply sent or provably never attempted; without a
  // residual (a ledger it could not open, or no ledger at all: an absent
  // path is no evidence) it refuses — and refuses otherwise; the residual it
  // confirmed is the route left for the swap (nothing is reopened between
  // the proof and the swap). The handler keeps the route's answer: a
  // settlement is one diagnostic line, a refusal one line and the boundary
  // released with the route and the record as they were.
  const release = candidate.slice(withdraw, end);
  assert.match(release, /runtime\.holdClaudeTarget\(projectId\);\s*let withdrawn, drained\d*;\s*try \{\s*drained\d* = await claudeRouting\?\.withdraw\?\.\(projectId\);/);
  assert.equal(positions(candidate, "runtime.holdClaudeTarget(").length, 2);
  assert.match(release, /if \(claudeRoutingStatus\.status === "suspended"\) \{/);
  assert.match(release, /const previous\w* = claudeRouting;\s*claudeRouting = previous\w*\.takeResidual\(\);\s*claudeRoutingStatus = \{ status: "unavailable" \};\s*atomic\.attachClaudeRouting\(claudeRouting\);\s*await previous\w*\.close\(\);/);
  assert.doesNotMatch(release, /openManagedClaudeClaims\(/);
  assert.match(release, /if \(drained\d*\?\.abandoned\)\s*console\.error\(\s*`\[Cingcing\] Claude [^`]*\$\{projectId\}[^`]*\$\{drained\d*\.abandoned\}[^`]*claude_withdrawn_turns[^`]*`\s*\);/);
  // The suspended route's own withdrawal settles before the record: without
  // a residual — an unopenable or an absent ledger, or a path Core registered
  // but does not let a reader trust (a blocked path, a pending intent, a file
  // that is not the one Core fixed) — a ledger that was replaced, a launch in
  // flight, a turn holding its writer, or a reply whose send ended unknown,
  // refuses; a registered path names Core's own refusal code and phase. An
  // absent path is pinned as a refusal explicitly: nothing may reintroduce a
  // release on path existence alone, and nothing may read a launch count in
  // place of the settlement.
  const suspendedWithdraw = candidate.indexOf("withdraw(projectId) {", candidate.indexOf("const suspendedClaudeRouting = ("));
  assert.ok(suspendedWithdraw > 0);
  assert.match(
    candidate.slice(suspendedWithdraw, suspendedWithdraw + 1800),
    /withdraw\(projectId\) \{\s*const unconfirmed = \(cause\) =>\s*Object\.assign\(\s*new Error\("Claude private-chat drain unconfirmed", cause \? \{ cause \} : (?:undefined|void 0)\),\s*\{ code: "claude_handover_drain_unconfirmed" \},?\s*\);\s*if \(!residual \|\| !residual\.trust\.fileId\) \{\s*(?:\/\/[^\n]*\n\s*)*const trust = claude\.claudeLedgerTrust\(store\.snapshot\(\), claudeLedger\);\s*const code\d* = residual\d*\?\.trust\.code \?\? trust\.code \?\? \(residual \? "claude_handover_ledger_untrusted" : "claude_handover_drain_unconfirmed"\);\s*throw Object\.assign\(new Error\("Claude private-chat drain unconfirmed"\), \{\s*code: code\d*,\s*(?:\/\/[^\n]*\n\s*)*detail: residual\d*\?\.trust\.code \|\| trust\.code \? \{ phase: trust\.phase \} : (?:undefined|void 0),?\s*\}\);\s*\}\s*let drained\d*;\s*try \{\s*residual\.assertLedgerFile\(\);\s*drained\d* = residual\.settle\(projectId\);\s*\} catch \(error\d*\) \{\s*if \(claude\.isClaudeLedgerRefusal\(error\d*\)\) throw error\d*;\s*throw unconfirmed\(error\d*\);\s*\}\s*if \(drained\d*\.refused\)\s*throw Object\.assign\(\s*new Error\(\s*drained\d*\.refused\.code === "claude_handover_send_unconfirmed"\s*\? "Claude private-chat send unconfirmed"\s*: "Claude private-chat drain unconfirmed",?\s*\),\s*drained\d*\.refused,?\s*\);\s*return \{ abandoned: drained\d*\.settled\.length \};\s*\},/,
  );
  assert.doesNotMatch(candidate.slice(suspendedWithdraw, suspendedWithdraw + 1800), /existsSync\(|notStopped\(/);
  assert.match(
    candidate.slice(suspendedWithdraw, suspendedWithdraw + 2600),
    /takeResidual\(\) \{\s*const kept = residual;\s*residual = null;\s*return kept;\s*\},/,
  );
  // A refusal names what it refuses on — the unknown deliveries one by one
  // (source, attempt, state) and the turns left unsettled with their status —
  // with the operator's only exit stated: an authoritative receipt for that
  // very source and delivery, never a resend, a forced status or a deleted
  // ledger.
  const refusalDetail = candidate.indexOf("const claudeWithdrawalRefusalDetail = (");
  assert.ok(refusalDetail > 0);
  // Re-pinned (事实已变, merge cc85236): the merged main carries the W9 rewrite
  // — an expression arrow opening with the Number.isFinite-gated stop counts
  // (本次停止：切断/其后拒答/经排空送达/累计标为未服务), the unknown-delivery and
  // unsettled-turn enumerations inlined as chained conditionals. The two
  // enumeration sentences are pinned verbatim: this is strictly stronger than
  // the old two-line prefix pin and carries exactly the semantics the comment
  // above promises (the operator's only exit — authoritative receipt, never a
  // resend, a forced status or a deleted ledger; protection held until
  // reconciliation).
  // The bundled candidate serialises CJK as literal \uXXXX escape text, so
  // each sentence is written here in its original characters and rendered
  // into that stored form by cjk() — the pin stays verbatim in content and
  // matches the file's actual bytes. The function outgrew the old 900-char
  // window (保持保护直到对账 ends at offset ~1275), so this slice is wider.
  const cjk = (s) =>
    s
      .replace(
        /[^\x00-\x7F]/g,
        (ch) => `\\u${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`,
      )
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(
    candidate.slice(refusalDetail, refusalDetail + 1300),
    new RegExp(
      "const claudeWithdrawalRefusalDetail = \\(error\\d*\\) => \\(Number\\.isFinite\\(error\\d*\\?\\.interrupted\\) \\? `" +
        cjk("；本次停止：切断") +
        " \\$\\{error\\d*\\.interrupted\\} " +
        cjk("回合，其后拒答") +
        " \\$\\{error\\d*\\.refused\\} " +
        cjk("来源，经排空送达") +
        " \\$\\{error\\d*\\.drained\\}" +
        cjk("；累计标为未服务") +
        " \\$\\{error\\d*\\.neverServed\\} " +
        cjk("来源（含此前撤回）") +
        "` : \"\"\\) \\+",
    ),
  );
  assert.match(
    candidate.slice(refusalDetail, refusalDetail + 1300),
    new RegExp(
      "\\(Array\\.isArray\\(error\\d*\\?\\.unconfirmed\\) && error\\d*\\.unconfirmed\\.length \\? `" +
        cjk("；未知投递") +
        " \\$\\{error\\d*\\.unconfirmed\\.length\\}" +
        cjk("：") +
        "\\$\\{error\\d*\\.unconfirmed\\.map\\(\\(r\\) => `" +
        cjk("来源") +
        " \\$\\{r\\.sourceKey \\?\\? r\\.turnId\\}" +
        cjk("（尝试") +
        " \\$\\{r\\.attemptId \\?\\? \"" +
        cjk("无") +
        "\"\\}" +
        cjk("，状态") +
        " \\$\\{r\\.state\\}" +
        cjk("）") +
        "`\\)\\.join\\(\"" +
        cjk("、") +
        "\"\\)\\}" +
        cjk("；仅接受可关联该来源与投递的权威回执，禁止重发、强标状态或删除账本"),
    ),
  );
  assert.match(
    candidate.slice(refusalDetail, refusalDetail + 1300),
    new RegExp(
      "\\(Array\\.isArray\\(error\\d*\\?\\.unsettled\\) && error\\d*\\.unsettled\\.length \\? `" +
        cjk("；本次未结清轮次") +
        " \\$\\{error\\d*\\.unsettled\\.length\\}" +
        cjk("：") +
        "\\$\\{error\\d*\\.unsettled\\.map\\(\\(t\\) => `" +
        "\\$\\{t\\.sourceKey \\?\\? t\\.turnId\\}" +
        cjk("（轮次状态") +
        " \\$\\{t\\.status \\?\\? \"" +
        cjk("未知") +
        "\"\\}" +
        cjk("）") +
        "`\\)\\.join\\(\"" +
        cjk("、") +
        "\"\\)\\}" +
        cjk("，保持保护直到对账"),
    ),
  );
  assert.match(release, /\$\{claudeWithdrawalRefusalDetail\(error\d*\)\}/);
  assert.match(release, /catch \(error\d*\) \{\s*console\.error\(\s*drained\d*\s*\?\s*`\[Cingcing\] Claude [^`]*\$\{projectId\}[^`]*\$\{error\d*\?\.code \?\? error\d*\?\.message \?\? "unknown"\}[^`]*`\s*:\s*`\[Cingcing\] Claude [^`]*\$\{error\d*\?\.code \?\? error\d*\?\.message \?\? "unknown"\}[^`]*\$\{projectId\}[^`]*`\s*\);\s*runtime\.releaseClaudeTarget\(projectId, null\);\s*throw error\d*;\s*\}\s*runtime\.attachClaudeRouting\(claudeRouting\);\s*runtime\.releaseClaudeTarget\(projectId\);\s*return withdrawn;/);
  // The fallback (ordinary entry) carries the handler source but registers it
  // under `if (atomic)` only; it never carries the site's proposal, and its
  // activation calls the options-receiving entry with a scope the staged
  // record decides: this round's returned target is dropped, other routes
  // the record attributes survive, and an empty remainder disables the
  // composition explicitly. The ledger is verified against the staged
  // identity or the qualified seal receipt before anything serves.
  assert.doesNotMatch(fallback, /managedClaudeRouting:\s*\w+\.managedClaudeRouting/);
  assert.match(fallback, /claude-routing\.json/);
  // Re-pinned (事实已变, fallback credential gate): the schema-6 branch now
  // hands activatePlugin the gated host copy. The gate argument is pinned
  // exactly — { stateDir: site.stateDir } — because a gate without it would
  // fail closed on every string-key secrets call (all credentials dead on
  // the fallback), a regression the module-level tests cannot see. The fact
  // guarded is unchanged: the fallback registers no trusted handler and its
  // composition scope is the staged record's alone. Count pin (R-r2-1): the
  // gated wiring above is the ONLY activatePlugin entry in the fallback
  // SOURCE — the existence pin reads the bundle and cannot see a second
  // ungated activatePlugin appended after the gated call in the source
  // (review mutation M1); the bundle carries one more occurrence from an
  // inlined sibling, so the count is taken on the source file itself.
  assert.equal(
    positions(
      readFileSync(
        fileURLToPath(
          new URL("../scripts/release/owner-pilot-fallback.mjs", import.meta.url),
        ),
        "utf8",
      ),
      "activatePlugin(",
    ).length,
    1,
  );
  assert.match(
    fallback,
    /await activatePlugin\(\s*withCredentialJournalGate\(host, \{ stateDir: site\.stateDir \}\),\s*\{\s*claudeRouting: await rollbackClaudeRouting\(site\),?\s*\}\s*\)/,
  );
  assert.match(fallback, /selection\.projects\.filter\(\s*\(entry\) => entry\.projectId !== site\d*\.projectId,?\s*\)/);
  assert.match(fallback, /Fallback Claude selection is not attributable to the staged scope/);
  assert.match(fallback, /Fallback Claude ledger lacks qualified evidence/);
  assert.match(fallback, /Fallback Claude ledger identity changed/);
  assert.match(fallback, /Fallback Claude ledger was never staged/);
  // The vanished-ledger refusal and the read-only physical verification of
  // whatever file the record does qualify.
  assert.match(fallback, /Fallback Claude ledger is gone while Core still records it/);
  assert.match(fallback, /Fallback Claude ledger cannot be read as a database/);
  assert.match(fallback, /Fallback Claude ledger integrity failed/);
  assert.match(fallback, /Fallback Claude ledger structure is not this route's ledger/);
  assert.match(fallback, /PRAGMA quick_check/);
  assert.match(fallback, /PRAGMA foreign_key_check/);
  assert.match(fallback, /options\.claudeRouting \?\? \(options\.claudeSelectionFile === false \? null : await readClaudeRoutingSelection\(directory\)\)/);
  // The candidate's ordinary entry keeps the same explicit switch.
  assert.match(candidate, /options\.claudeSelectionFile === false \? null : await readClaudeRoutingSelection\(directory\d*\)/);
  // Both published entries carry the ordinary path, where a decision in effect
  // without a composed route (the rollback switch, or a composition that
  // failed) fences the anchor project through the suspended route alone: the
  // route opens the ledger itself (old claims stay denied when it is readable)
  // and the record is its visible state on the panel. The route module is what
  // the suspended route is given — its residual reader decides by Core's
  // ledger record what at the path may be read (the file Core fixed, read-only;
  // anything else at a registered path nothing) — and the ordinary entry hands
  // the same reader Core for the same decision.
  for (const [name, bundle] of [["candidate", candidate], ["fallback", fallback]]) {
    const ordinary = bundle.indexOf("const anchorProject = store.snapshot().ownerPilotLedger?.projectId;");
    assert.ok(ordinary > 0, name);
    assert.match(
      bundle.slice(ordinary, ordinary + 2500),
      /const anchorHandedOver =\s*anchorProject &&\s*ownerPilotHandoverInEffect\(store\.snapshot\(\), anchorProject\);/,
    );
    // A retained route is kept, but the anchor project's record fence is
    // assembled beside it instead of disappearing with the selection entry.
    assert.match(
      bundle.slice(ordinary, ordinary + 2500),
      /if \(\s*anchorHandedOver &&\s*!selection\.projects\.some\(\s*\(entry\) => entry\?\.projectId === anchorProject,?\s*\)\s*\) \{\s*claudeRouting = claude\.composeManagedClaudeRouting\(\{\s*routing: claudeRouting,\s*suspended: suspendedClaudeRouting\(\s*\[anchorProject\],\s*"claude_handover_without_route",\s*claude,?\s*\),\s*projects: \[anchorProject\],?\s*\}\)/,
    );
    assert.match(
      bundle.slice(ordinary, ordinary + 2500),
      /else if \(anchorHandedOver\) \{\s*const claudeModule = new URL\("\.\/managed-claude-routing\.mjs", import\.meta\.url\);\s*const claude = await import\(claudeModule\.href\);\s*claudeRouting = suspendedClaudeRouting\(\s*\[anchorProject\],\s*"claude_handover_without_route",\s*claude,?\s*\);\s*claudeRoutingStatus = \{ status: "suspended", code: "claude_handover_without_route" \};/,
    );
    // The ordinary entry opens the path only as the module's reader trusts it,
    // and says once, with Core's own code and the projects its record names,
    // when it opened nothing (their private sources then stay off the
    // ordinary path on the record alone). The reader is asked whenever there
    // is a file at the path or Core's record of one — never on path existence
    // alone: a registered path left empty is fenced on the record, not read
    // as a site that never had a ledger.
    assert.match(
      bundle.slice(ordinary, ordinary + 3500),
      /else if \(claudeLedgerGuarded\(\)\) \{\s*(?:\/\/[^\n]*\n\s*)*const claudeModule = new URL\("\.\/managed-claude-routing\.mjs", import\.meta\.url\);\s*const claude\d* = await import\(claudeModule\.href\);\s*claudeRouting = claude\d*\.openManagedClaudeClaims\(\{ file: claudeLedger, core: store \}\);\s*if \(claudeRouting\?\.trust\.phase === "record-only"\)\s*console\.error\(\s*`\[Cingcing\] Claude [^`]*\$\{claudeRouting\.trust\.code\}[^`]*\$\{claudeRouting\.projects\(\)\.join\(", "\)\}[^`]*`,?\s*\);\s*\}/,
    );
    assert.match(bundle, /const claudeLedgerGuarded = \(\) =>\s*existsSync\(claudeLedger\) \|\| claudeLedgerPhase\(store\.snapshot\(\)\) !== "unregistered";/);
    assert.equal(positions(bundle, "else if (claudeLedgerGuarded()) {").length, 2);
    assert.doesNotMatch(bundle, /existsSync\(claudeLedger\)\) \{/);
    // A ledger that cannot be opened or read never fails the route: the
    // residue is absent (logged) and the fence stands on the record — the
    // occupation is asked of the durable facts on every claim, receive and
    // status, never fixed at composition. The suspended route asks the reader
    // whatever is at the path: the module's reader decides on Core's record
    // first (an absent path under a record is a record-only residual), and
    // nothing at an unregistered site is null.
    assert.match(bundle, /let residual = null;\s*try \{\s*residual = claude\.openManagedClaudeClaims\(\{ file: claudeLedger, core: store \}\);\s*\} catch \(error\d*\) \{\s*console\.error\([^;]*\);\s*\}\s*const occupied = \(projectId\) => \{/);
    // The fallback's residual entry: the same reader, the same diagnostic.
    assert.match(bundle, /const claude\d* = await import\(claudeModule\.href\);\s*claudeRouting = claude\d*\.openManagedClaudeClaims\(\{ file: claudeLedger, core: store \}\);\s*if \(claudeRouting\?\.trust\.phase === "record-only"\)\s*console\.error\(\s*`\[Cingcing\] Claude [^`]*\$\{claudeRouting\.trust\.code\}[^`]*\$\{claudeRouting\.projects\(\)\.join\(", "\)\}[^`]*`,?\s*\);\s*\}\s*if \(atomic\) atomic\.attachClaudeRouting\(claudeRouting\);/);
    assert.match(bundle, /let retained\w* = false;\s*try \{\s*retained\w* = residual\?\.retained\(projectId\) === true;\s*\} catch \(error\d*\) \{\s*console\.error\([^;]*\);\s*\}\s*return retained\w* \|\| Boolean\(ownerPilotHandoverInEffect\(store\.snapshot\(\), projectId\)\);/);
    assert.match(bundle, /return listed\.has\(projectId\) \? \{ status: "suspended", code, fenced: occupied\(projectId\) \} : \{ status: "unavailable" \};/);
    // The suspension fences the anchor's own private chat alone where the
    // project has the trusted anchor (read from the anchor, never the
    // proposal), and the owner's private chat where it has none — an occupied
    // target without an anchor stays fenced, with its once-per-target
    // diagnostic beside the owner's notice. The published entries may not
    // widen an anchored project back to the whole project, nor drop a target
    // that has no anchor.
    assert.match(bundle, /const anchorChat = \(projectId\) => \{\s*const anchor = store\.snapshot\(\)\.ownerPilotLedger;\s*return anchor\?\.projectId === projectId \? anchor\.chatId : void 0;\s*\};/);
    assert.match(bundle, /if \(claimed\) return true;\s*const anchor\d* = anchorChat\(projectId\);\s*return occupied\(projectId\) && \(anchor\d* === void 0 \|\| chatId === anchor\d*\) && !ownerPilotCommand\(text\d*\);/);
    assert.match(bundle, /notified\.add\(projectId\);\s*console\.error\(\s*`\[Cingcing\] Claude [^`]*?\$\{code\}[^`]*?\$\{projectId\}[^`]*?anchorChat\(projectId\) === void 0[^`]*?`\s*\);/);
    assert.match(bundle, /if \(!atomic\)\s*return claudeRoutingStatus\.status === "suspended" && state\.ownerPilotLedger \? \{\s*\.\.\.snapshot\d*,\s*ownerPilotClaudeRouting: \{\s*projectId: state\.ownerPilotLedger\.projectId,\s*\.\.\.claudeRoutingStatus,\s*fenced: claudeRouting\?\.status\?\.\(state\.ownerPilotLedger\.projectId\)\?\.fenced === true\s*\}\s*\} : snapshot\d*;/);
  }
});
