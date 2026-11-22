// An offline dependency-controlled replay of the installed macOS dispatcher.
// No connection to Electron, plugin settings, audit files or real credentials.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const archive = readFileSync(
  "/Applications/Orca.app/Contents/Resources/app.asar",
);
const files = JSON.parse(
  archive.subarray(16, 16 + archive.readUInt32LE(12)),
).files;
const item = files.out.files.main.files["index.js"];
const start = 8 + archive.readUInt32LE(4) + Number(item.offset);
const source = archive.toString("utf8", start, start + item.size);
function original(first, next, hash) {
  const from = source.indexOf(first);
  assert.ok(from >= 0);
  const end = source.indexOf(next, from);
  assert.ok(end > from);
  const fn = source.slice(from, end);
  assert.equal(
    createHash("sha256").update(fn).digest("hex"),
    hash,
    "Unqualified host build",
  );
  return fn;
}
const dispatchSource = original(
  "async function xWi(",
  "function SWi(",
  "9f74ea3eee1c9a0624342cc3797a9fc4c02c37e5a743dedf75b926909a04b100",
);
const scopeSource = original(
  "function NWi(",
  "function PWi(",
  "8fcffca36965b99ff4f7bde4a66e3e3f9ffc1091104bfda0b84dc10d3a8c8c45",
);
const bindingSource = original(
  "function L7(",
  "function dHi(",
  "973512e4303f81e5e49eac06140f744fab10c0544c462d720802369b9d4682c8",
);
class Refused extends Error {
  code = "not_permitted";
}
let binding;
const realm = vm.createContext(
  {
    Hn: { Z: (key) => key === "local.cingcing" },
    H: { Z: class extends Error {} },
    t: {
      bl: () => new Refused("retired scope"),
      _l: Refused,
      vl: class extends Refused {},
    },
    yWi: () => ({ granted: true }),
    vWi: () => binding,
    bWi: () => null,
    SWi: () => "key=fixture-only",
  },
  { codeGeneration: { strings: false, wasm: false } },
);
const [dispatch, scopeFor, makeBinding] = vm.runInContext(
  `[${dispatchSource},${scopeSource},${bindingSource}]`,
  realm,
  { timeout: 1000 },
);
const schema = { safeParse: (data) => ({ success: true, data }) };
const keys = new Map();
binding = makeBinding(
  { mutation: true, params: schema, result: schema },
  ({ key, value }) => {
    keys.set(key, value); // Only RAM in this lab process.
    return { ok: true };
  },
);
const old = {
  pluginKey: "local.cingcing",
  rootDir: "/lab/old",
  manifest: { id: "cingcing" },
};
const candidate = { ...old, rootDir: "/lab/candidate" };
const fallback = { ...old, rootDir: "/lab/fallback" };
let approved = old;
async function transition(from, to) {
  const auditEntered = Promise.withResolvers(),
    releaseAudit = Promise.withResolvers();
  const controller = new AbortController(),
    trail = [];
  const req = (scope, audit, value) =>
    dispatch({
      pluginId: old.pluginKey,
      method: "secrets.set",
      params: { key: "fixture-only", value },
      surface: "worker",
      grantedCapabilities: ["secrets:own"],
      services: {},
      scope,
      audit,
    });
  const scope = scopeFor(from, () => approved, { signal: controller.signal });
  const pending = req(
    scope,
    {
      async record({ outcome }) {
        trail.push(outcome);
        if (outcome === "attempt") {
          auditEntered.resolve();
          await releaseAudit.promise;
        }
      },
    },
    "retired-generation",
  );
  await auditEntered.promise;
  approved = to; // Same plugin ID and manifest. This approved root is different.
  controller.abort();
  const newScope = scopeFor(to, () => approved, {});
  assert.equal(
    (await req(newScope, { async record() {} }, to.rootDir)).ok,
    true,
  );
  releaseAudit.resolve();
  assert.equal((await pending).ok, false);
  assert.deepEqual(trail, ["attempt", "error"]);
  assert.equal(keys.get("fixture-only"), to.rootDir);
}
await transition(old, candidate);
await transition(candidate, fallback);
console.log(
  JSON.stringify({
    hostFunctions: "1.4.267 dispatch, scope and prepared execution",
    auditAndSink: "in-memory fixture",
    oldScopeRefused: true,
    candidateScopeRefusedAfterRollback: true,
    newWritePreserved: true,
  }),
);
