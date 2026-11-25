import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyRestrictedArtifact } from "../scripts/release/verify-restricted-artifact.mjs";
test("stop preflight refuses missing, substituted and writable artifacts without executing them", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cing-owner-prestop-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "file"),
    s = Buffer.from("synthetic");
  const spec = {
    executableBytes: s.length,
    executableIdentity: {
      realpath: path,
      sha256: createHash("sha256").update(s).digest("hex"),
    },
  };
  assert.throws(() => verifyRestrictedArtifact(spec), /STOP BLOCKED:.*ENOENT/);
  writeFileSync(path, s, { mode: 0o600 });
  assert.throws(() => verifyRestrictedArtifact(spec), /type, mode or size/);
  chmodSync(path, 0o700);
  assert.throws(
    () => verifyRestrictedArtifact({ ...spec, executableBytes: s.length + 1 }),
    /type, mode or size/,
  );
  writeFileSync(path, Buffer.alloc(s.length));
  assert.throws(() => verifyRestrictedArtifact(spec), /SHA-256 differs/);
  writeFileSync(path, s);
  assert.throws(() => verifyRestrictedArtifact(spec), /read-only filesystem/);
  symlinkSync(path, join(dir, "alias"));
  assert.throws(
    () =>
      verifyRestrictedArtifact({
        ...spec,
        executableIdentity: {
          ...spec.executableIdentity,
          realpath: join(dir, "alias"),
        },
      }),
    /noncanonical/,
  );
});
test(
  "a matching binary on the sealed macOS volume passes the verifier",
  { skip: process.platform !== "darwin" },
  () => {
    const path = realpathSync("/usr/bin/true");
    verifyRestrictedArtifact({
      executableBytes: statSync(path).size,
      executableIdentity: {
        realpath: path,
        sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
      },
    });
  },
);
