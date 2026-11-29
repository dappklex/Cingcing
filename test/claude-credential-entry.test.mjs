// The credential the live gateway launch reads (claude-managed.mjs's
// `claude:<projectId>:<profileId>` read point) has exactly one entry face:
// the `set-claude-credential` panel. This pins the face, not a model
// mapping. The acceptance test the write applies is byte-for-byte the one
// the launch read applies — a value the read would refuse is never written.
// The atomic entry writes through the journaled transport credentials (the
// credential-intents file acknowledges the write and stores no value); the
// ordinary entry writes through the plain host secrets channel. Every
// refusal happens before any host write, and no receipt or error ever
// carries the value. Fixture facts only: synthetic values, no production.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activatePlugin } from "../src/main.mjs";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";

const VALUE = "glm-test-key-0123456789abcdef-0001";
const THREE_KEYS = /set-claude-credential 需要恰好 projectId、profileId、value 三个字段。/;
const REF_KEYS = /projectId 与 profileId 必须是不含冒号的短标识符。/;
const VALUE_KEYS = /value 必须是至多 4096 字节、无空字符且格式完好的非空字符串。/;

// Records the host secrets channel without changing its answers.
function recordSecretSets(f) {
  const sets = [],
    raw = f.host.host.call;
  f.host.host.call = async function (name, args) {
    if (name === "secrets.set") sets.push({ key: args.key, value: args.value });
    return raw.call(this, name, args);
  };
  return sets;
}

const intentsPath = (f) => join(f.domain.namespaceRoot, "credential-intents.json");

// =====================================================================
// P1. Atomic entry, positive: one journaled host write under the exact
//     launch-read key, byte-equal value, receipt and journal carry no
//     value.
// =====================================================================

test("atomic entry writes the launch credential once, acknowledged, valueless in receipts", async (t) => {
  const f = await fixture(t);
  await f.seed();
  const sets = recordSecretSets(f);
  const h = f.start();
  const live = await h.ready;
  await live.recovery;
  const result = await f.handlers.get("set-claude-credential")({
    projectId: "p",
    profileId: "prof1",
    value: VALUE,
  });
  // The receipt names the key, never the value.
  assert.deepEqual(result, { ok: true, credentialRef: "claude:p:prof1" });
  assert.equal(JSON.stringify(result).includes(VALUE), false);
  // Exactly one host write, under exactly the key the launch reads, with
  // byte-equal bytes, and the stub host answers that read back.
  assert.equal(f.counts.set, 1);
  assert.equal(sets.length, 1);
  assert.equal(sets[0].key, "claude:p:prof1");
  assert.ok(
    Buffer.from(sets[0].value, "utf8").equals(Buffer.from(VALUE, "utf8")),
  );
  assert.equal(f.values.get("claude:p:prof1"), VALUE);
  // The journal acknowledged the write and persisted no value.
  const intents = JSON.parse(await readFile(intentsPath(f), "utf8"));
  assert.equal(intents.keys["claude:p:prof1"].phase, "acknowledged");
  assert.equal((await readFile(intentsPath(f), "utf8")).includes(VALUE), false);
});

// =====================================================================
// P2. Ordinary entry, positive: the same face writes through the plain
//     callHost secrets channel, once, under the same key.
// =====================================================================

test("ordinary entry writes through the plain host secrets channel", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "cingcing-credential-ordinary-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dispose = () => ({ dispose() {} }),
    panelHandlers = new Map(),
    sets = [];
  const host = {
    host: {
      has: () => true,
      call: async (name, args) => {
        if (name === "secrets.set")
          sets.push({ key: args.key, value: args.value });
        return { ok: true };
      },
    },
    panels: {
      handle(name, fn) {
        panelHandlers.set(name, fn);
        return dispose();
      },
      post() {},
    },
    commands: { register: dispose },
    events: { on: dispose },
  };
  const instance = await activatePlugin(host, {
    stateDirectory: join(base, "state"),
    orca: {
      async workspaces() {
        return [];
      },
      async send() {
        return { status: "turn_started" };
      },
    },
  });
  t.after(() => instance.close());
  await instance.recovery;
  const result = await panelHandlers.get("set-claude-credential")({
    projectId: "p",
    profileId: "prof1",
    value: VALUE,
  });
  assert.deepEqual(result, { ok: true, credentialRef: "claude:p:prof1" });
  assert.equal(JSON.stringify(result).includes(VALUE), false);
  assert.equal(sets.length, 1);
  assert.equal(sets[0].key, "claude:p:prof1");
  assert.ok(
    Buffer.from(sets[0].value, "utf8").equals(Buffer.from(VALUE, "utf8")),
  );
});

// =====================================================================
// N1. Refusals: each malformed input throws its one stable message
//     before any host write, and the message never carries the value.
// =====================================================================

test("malformed input refuses before any write, with the value nowhere in the error", async (t) => {
  const f = await fixture(t);
  await f.seed();
  const sets = recordSecretSets(f);
  const h = f.start();
  const live = await h.ready;
  await live.recovery;
  const call = (input) => f.handlers.get("set-claude-credential")(input);
  const whole = () => ({
    projectId: "p",
    profileId: "prof1",
    value: VALUE,
  });
  const cases = [
    ["missing projectId", { profileId: "prof1", value: VALUE }, THREE_KEYS],
    ["missing profileId", { projectId: "p", value: VALUE }, THREE_KEYS],
    ["missing value", { projectId: "p", profileId: "prof1" }, THREE_KEYS],
    [
      "extra key",
      { ...whole(), note: "extra" },
      THREE_KEYS,
    ],
    ["projectId with colon", { ...whole(), projectId: "p:q" }, REF_KEYS],
    ["profileId with colon", { ...whole(), profileId: ":x" }, REF_KEYS],
    ["non-string value", { ...whole(), value: 5 }, VALUE_KEYS],
    ["whitespace value", { ...whole(), value: "   " }, VALUE_KEYS],
    ["nul in value", { ...whole(), value: "a\0b" }, VALUE_KEYS],
    ["lone surrogate value", { ...whole(), value: "\ud800" }, VALUE_KEYS],
    [
      "4097-byte value",
      { ...whole(), value: "a".repeat(4097) },
      VALUE_KEYS,
    ],
  ];
  for (const [name, input, pattern] of cases) {
    const before = f.counts.set;
    await assert.rejects(call(input), (error) => {
      assert.match(error.message, pattern);
      // Each case's own input value — not the shared constant, which is
      // absent from several negative inputs entirely.
      assert.equal(error.message.includes(String(input.value)), false);
      return true;
    }, name);
    assert.equal(f.counts.set, before, `${name}: zero host writes`);
    assert.equal(sets.length, 0, `${name}: zero host writes`);
  }
});

// =====================================================================
// P3. The acceptance boundary is the launch read's own: 4096 bytes —
//     the exact cap — goes through; the write is still single and
//     acknowledged.
// =====================================================================

test("the 4096-byte boundary value is accepted and journaled like any other", async (t) => {
  const f = await fixture(t);
  await f.seed();
  const sets = recordSecretSets(f);
  const h = f.start();
  const live = await h.ready;
  await live.recovery;
  const boundary = "k".repeat(4096);
  const result = await f.handlers.get("set-claude-credential")({
    projectId: "p",
    profileId: "prof1",
    value: boundary,
  });
  assert.deepEqual(result, { ok: true, credentialRef: "claude:p:prof1" });
  assert.equal(f.counts.set, 1);
  assert.equal(sets.length, 1);
  assert.equal(sets[0].key, "claude:p:prof1");
  assert.ok(
    Buffer.from(sets[0].value, "utf8").equals(Buffer.from(boundary, "utf8")),
  );
  const intents = JSON.parse(await readFile(intentsPath(f), "utf8"));
  assert.equal(intents.keys["claude:p:prof1"].phase, "acknowledged");
});
