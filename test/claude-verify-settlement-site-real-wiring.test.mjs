// E4 (msg_14bc6fb21a95): the I4 wiring pin for scripts/verify-settlement-site-real.mjs,
// committed as a node:test static pin (converted from the review round's
// probe-vss-pin.mjs, whose six facts this file asserts verbatim). The tool
// itself is NEVER executed here — this suite reads its source text only and
// pins the load-bearing isolation wiring: the isolation-module import, the
// rewrite → 0600 write-back ordering, exactly two loader start sites each
// immediately preceded by assertBootIsolated (with no state write between a
// gate and its start), the gate's disk re-read, and the forbidden-prefix
// list (the production state dir + the real HOME's cingcing dir). Mutation
// M11 (both assertBootIsolated calls removed) fails facts 4.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = readFileSync(join(root, "scripts/verify-settlement-site-real.mjs"), "utf8");

test("verify-settlement-site-real.mjs carries the real-workspace isolation wiring (six facts)", () => {
  // 1. The isolation module is the driver's ./rehearsal sibling.
  assert.match(src, /from "\.\/rehearsal\/rehearsal-workspaces\.mjs"/);
  // 2. The copied offline state is rewritten BEFORE the isolated state is
  //    written back (0600) — no reader between copy and rewrite sees
  //    production paths.
  const rewriteAt = src.indexOf("rewriteRehearsalWorkspaces(rawCopiedState, { workRoot: isolationWorkRoot })");
  const writeBackAt = src.indexOf('writeFileSync(join(stateDir, "state.json"), JSON.stringify(isolatedState), { mode: 0o600 })');
  assert.ok(rewriteAt > 0, "the rewrite call exists");
  assert.ok(writeBackAt > rewriteAt, "the 0600 write-back follows the rewrite");
  // 3. Exactly two loader starts: the candidate boot and the rollback boot.
  const starts = [...src.matchAll(/startInstalledLoader\(\{/g)].map((m) => m.index);
  assert.equal(starts.length, 2);
  // 4. Each start is IMMEDIATELY preceded by its assertBootIsolated — a
  //    newline between gate and start, and no state.json write sneaking in
  //    between them (mutation M11 removes both gates; this fact dies).
  const gates = [...src.matchAll(/assertBootIsolated\("(candidate|rollback) boot"\);/g)].map((m) => m.index);
  assert.equal(gates.length, 2);
  for (const [i, g] of gates.entries()) {
    const between = src.slice(g, starts[i]);
    assert.ok(g < starts[i], `gate ${i} precedes its start`);
    assert.ok(between.includes("\n"), `gate ${i} sits on its own line before the start`);
    assert.doesNotMatch(between, /writeFileSync\([\s\S]*?state\.json/, `no state.json write between gate ${i} and its start`);
  }
  // 5. The gate re-reads state.json FROM DISK — the runtime may have written
  //    between boots, so an in-memory object judges stale bytes.
  assert.match(
    src,
    /assertRehearsalIsolated\(JSON\.parse\(readFileSync\(join\(stateDir, "state\.json"\), "utf8"\)\), isolationPrefixes\)/,
  );
  // 6. The forbidden prefixes: every copied workspace path plus the
  //    production state dir and the real HOME's .local/share/cingcing.
  assert.match(
    src,
    /collectRehearsalIsolationPrefixes\(rawCopiedState, \[\s*prod,\s*join\(homedir\(\), "\.local\/share\/cingcing"\),?\s*\]\)/,
  );
});
