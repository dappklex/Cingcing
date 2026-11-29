// The neighbor scanner keeps every runtime URL import
// (`new URL("./x.mjs", import.meta.url)`) resolvable beside each shipped
// artifact: it scans the literal form and refuses, by name, anything the
// artifact names that the build did not put beside it. Pure-file tests:
// no build, no host, no plugin.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertBundleNeighbors,
  missingBundleNeighbors,
} from "../scripts/release/bundle-neighbors.mjs";

function stage() {
  const dir = mkdtempSync(join(tmpdir(), "cingcing-bundle-neighbors-"));
  writeFileSync(
    join(dir, "main.mjs"),
    [
      'export const a = new URL("./worker-a.mjs", import.meta.url);',
      "export const b = new URL('./worker-b.mjs', import.meta.url);",
    ].join("\n") + "\n",
  );
  writeFileSync(join(dir, "worker-a.mjs"), "export {};\n");
  writeFileSync(join(dir, "worker-b.mjs"), "export {};\n");
  return dir;
}

test("a complete artifact scans clean and reports every target it named", (t) => {
  const dir = stage();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { missing, scanned } = missingBundleNeighbors(dir, ["main.mjs"]);
  assert.deepEqual(missing, []);
  assert.deepEqual(scanned["main.mjs"], ["worker-a.mjs", "worker-b.mjs"]);
  const result = assertBundleNeighbors(dir, ["main.mjs"]);
  assert.deepEqual(result["main.mjs"], ["worker-a.mjs", "worker-b.mjs"]);
});

test("a missing neighbor is refused by name before anything ships", (t) => {
  const dir = stage();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  rmSync(join(dir, "worker-b.mjs"));
  const { missing } = missingBundleNeighbors(dir, ["main.mjs"]);
  assert.deepEqual(missing, ["main.mjs -> worker-b.mjs"]);
  assert.throws(
    () => assertBundleNeighbors(dir, ["main.mjs"]),
    (error) =>
      error.message.includes("worker-b.mjs") &&
      error.message.includes("main.mjs"),
  );
});

test("an explicitly optional absence is recorded, never silent, never refused", (t) => {
  const dir = stage();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  rmSync(join(dir, "worker-b.mjs"));
  const { missing, absentOptional } = missingBundleNeighbors(dir, ["main.mjs"], [
    "worker-b.mjs",
  ]);
  assert.deepEqual(missing, []);
  assert.deepEqual(absentOptional, ["main.mjs -> worker-b.mjs"]);
  const scanned = assertBundleNeighbors(dir, ["main.mjs"], ["worker-b.mjs"]);
  assert.deepEqual(absentOptional, ["main.mjs -> worker-b.mjs"]);
  assert.deepEqual(scanned["main.mjs"], ["worker-a.mjs", "worker-b.mjs"]);
  // The allowance is per-call: the same absence without the declaration
  // still refuses.
  assert.throws(
    () => assertBundleNeighbors(dir, ["main.mjs"]),
    (error) => error.message.includes("worker-b.mjs"),
  );
});
