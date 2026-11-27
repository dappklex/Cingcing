// The actual paired publisher output (bundleOwnerPair) for a synthetic site.
// Static facts of the formal entries that no fixture may contradict: the
// candidate's startup is one-time per stage, and the fallback never inherits
// the candidate's attempt, its proposal or a trusted handover handler.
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
  assert.match(fallback.slice(mentions[0] - 60, mentions[0] + 40), /absent\(join6\(site\.stage, "candidate-attempt\.json"\)\)/);
  assert.match(fallback, /receipt\.attempted === true/);
});

test("the published candidate's trusted decision handler appends only: a route is composed at activation alone, and the fallback registers no trusted handler", async (t) => {
  const { candidate, fallback } = await pair(t);
  const start = candidate.indexOf('handle("decide-owner-pilot-claude-handover"');
  const end = candidate.indexOf('handle("withdraw-owner-pilot-claude-handover"', start);
  assert.ok(start > 0 && end > start);
  const handler = candidate.slice(start, end);
  assert.match(handler, /decideOwnerPilotHandover\(state, \{ projectId: input\.projectId, decidedAt, notBefore: decidedAt \}\)/);
  // Composition-stage fact: the Claude route is started where the atomic plugin
  // composes, never inside the decision handler.
  const compositions = positions(candidate, "startManagedClaudeRouting(selection)");
  assert.equal(compositions.length, 1);
  assert.ok(compositions[0] < start);
  assert.match(candidate.slice(compositions[0] - 200, compositions[0] + 200), /claudeRouting = await claude\.startManagedClaudeRouting\(selection\)/);
  // The composition attaches once; the runtime keeps the route it was built with.
  assert.match(candidate, /attachClaudeRouting\(route\) \{\n      claudeRouting = route;\n    \}/);
  // The fallback (ordinary entry) carries the handler source but registers it
  // under `if (atomic)` only; it reads the state-directory selection file and
  // never the site's proposal.
  assert.doesNotMatch(fallback, /managedClaudeRouting:\s*\w+\.managedClaudeRouting/);
  assert.match(fallback, /claude-routing\.json/);
});
