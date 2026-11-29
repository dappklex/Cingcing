// The 2026-11-29 10:11:47 Orca restart/upgrade moved the release host from
// 1.4.280 to 1.4.281: the frozen 3733179 candidate refused to start on it
// ("Unexpected production owner pilot loader" — the per-stage ppid pin, by
// design). The generation constants the ordinary/settled line pins — the
// app.asar sha and the prepare appVersion gate — must name the NEW host so
// the next prepare binds and admits on 1.4.281. The 1.4.280 asar hash is the
// OLD generation and is now rejected for the ordinary path; the older
// generations (reviewed, r8/r9/r10) keep their own constants untouched, and
// the per-stage guards (entry ppid pin, per-stage site loaderHash) are not
// generational and stay as they are. Rehearsal facts only: source-level pins
// by the prepare-after-settlement precedent, no production, no live host.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  ordinary281HostHash,
  reviewedHostHash,
} from "../scripts/release/owner-pilot-site.mjs";

const root = () => fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root(), path), "utf8");

// dd75b675… = sha256(app.asar) read back live on the 1.4.281 host
// (orca status appVersion 1.4.281, pid 66460, 2026-11-29).
const asar281 =
  "dd75b675e6f360d87d87f3ffcc9732b85e01bd85305f114581fbd2eab79d4a77";
// The retired 1.4.280 generation: must no longer be any export the
// ordinary/settled path can select.
const asar280 =
  "d31765857e93329a0d23fa63d0bced93ed1f94f3283a2e1f19fe5cf8e8102d5c";

test("H1 the site module exports the 1.4.281 generation asar hash and not the 1.4.280 one", () => {
  assert.equal(ordinary281HostHash, asar281);
  assert.notEqual(ordinary281HostHash, asar280);
  // The old name must be gone entirely: no dual-generation selection logic.
  const site = read("scripts/release/owner-pilot-site.mjs");
  assert.doesNotMatch(site, /ordinary280HostHash/);
  assert.doesNotMatch(site, new RegExp(asar280));
});

test("H2 assertHost selects the new hash for the ordinary, settled and handover paths", () => {
  const site = read("scripts/release/owner-pilot-site.mjs");
  // The prepare-after-handover line extended the ordinary-281 arm with the
  // handover predecessor (b7d057b): the 281 generation now covers all three
  // successor-of-P2 paths — pinned here as the full three-arm expression,
  // strictly more than the original two-arm pin.
  assert.match(
    site,
    /spec\.ordinaryR13 \|\| spec\.ownerPilotSettledCandidate \|\| spec\.ownerPilotHandoverPredecessor \? ordinary281HostHash/,
  );
});

test("H3 the prepare appVersion gate requires 1.4.281 for the ordinary and settled paths", () => {
  const stage = read("scripts/stage-owner-pilot.mjs");
  assert.match(stage, /ordinaryR13 \|\| settledPredecessor \? "1\.4\.281"/);
  // The other generations keep their own gates — untouched by this re-pin.
  assert.match(stage, /"1\.4\.278"/);
  assert.match(stage, /"1\.4\.267"/);
});

test("H4 the CLI-sequence rehearsal fixture simulates the 1.4.281 host", () => {
  const rehearsal = read("scripts/rehearsal/cli-sequence-rehearsal.mjs");
  assert.match(rehearsal, /appVersion: "1\.4\.281"/);
  assert.doesNotMatch(rehearsal, /appVersion: "1\.4\.280"/);
  assert.match(rehearsal, /ordinary281HostHash/);
  assert.doesNotMatch(rehearsal, /ordinary280HostHash/);
});

test("H5 the older generations and per-stage guards are untouched", () => {
  const site = read("scripts/release/owner-pilot-site.mjs");
  // reviewedHostHash and the r8/r9/r10 generation hash keep their values.
  assert.equal(
    reviewedHostHash,
    "0a779c1cb7dbd17fd231f84b575521dd4b56edd3fb24f9494967534ab7a35a9d",
  );
  assert.match(site, /a151f9da7aa65b0cce434e2bf605c9b3fedfed677aceca039fc40a912d616a44/);
  // The per-stage entry guard (ppid pin) is not generational: it still
  // compares process.ppid against the site's hostPid.
  const entry = read("scripts/release/owner-pilot-entry.mjs");
  assert.match(entry, /process\.ppid/);
  assert.match(entry, /Unexpected production owner pilot loader/);
});
