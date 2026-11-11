import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  truncate,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAttachment } from "../src/attachments.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-attachments-"));
  const root = join(dir, "project"),
    child = join(dir, "child"),
    foreign = join(dir, "foreign");
  await Promise.all([root, child, foreign].map((p) => mkdir(p)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    root,
    child,
    foreign,
    project: { workspacePath: root, targets: [{ workspacePath: child }] },
  };
}
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

test("reads an owned relative file and explicitly configured child attachment", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "report.txt"), "report");
  const r = await readAttachment(f.project, "report.txt", "file");
  assert.equal(r.data.toString(), "report");
  assert.equal(r.fileName, "report.txt");
  assert.equal(r.mimeType, "application/octet-stream");
  await writeFile(join(f.child, "plot.png"), png);
  const image = await readAttachment(
    f.project,
    join(f.child, "plot.png"),
    "image",
  );
  assert.equal(image.mimeType, "image/png");
  assert.deepEqual(image.data, png);
});

test("rejects foreign paths, prefix siblings, symlink escapes, and directories", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.foreign, "report.txt"), "private outside data");
  await symlink(join(f.foreign, "report.txt"), join(f.root, "report.txt"));
  await symlink(f.foreign, join(f.root, "outside"));
  for (const p of [
    join(f.foreign, "report.txt"),
    "report.txt",
    "outside/report.txt",
    f.root,
  ])
    await assert.rejects(readAttachment(f.project, p, "file"));
  const sibling = f.root + "-other";
  await mkdir(sibling);
  await writeFile(join(sibling, "a"), "foreign");
  await assert.rejects(readAttachment(f.project, join(sibling, "a"), "file"));
});

test("blocks secrets in logical paths and canonical symlink targets", async (t) => {
  const f = await fixture(t);
  for (const p of [
    ".env",
    ".env.production",
    ".git/config",
    ".cingcing/connection.json",
    "secrets/data.json",
    "nested/credentials.json",
    "nested/id_ed25519",
    "nested/private-key.txt",
    ".ssh/config",
    "key.pem",
    ".npmrc",
    "auth.json",
  ]) {
    const parts = p.split("/");
    if (parts.length > 1)
      await mkdir(join(f.root, ...parts.slice(0, -1)), { recursive: true });
    await writeFile(join(f.root, p), "sensitive");
    await assert.rejects(readAttachment(f.project, p, "file"), /受保护/);
  }
  await symlink(join(f.root, ".env"), join(f.root, "innocent.txt"));
  await assert.rejects(
    readAttachment(f.project, "innocent.txt", "file"),
    /受保护/,
  );
  await writeFile(join(f.root, "safe.txt"), "safe");
  await symlink(join(f.root, "safe.txt"), join(f.root, "secrets", "link.txt"));
  await assert.rejects(
    readAttachment(f.project, "secrets/link.txt", "file"),
    /受保护/,
  );
});

test("validates image signatures and never accepts SVG or disguised text", async (t) => {
  const f = await fixture(t);
  for (const [name, bytes, mime] of [
    ["a.png", png, "image/png"],
    ["a.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
    ["a.gif", Buffer.from("GIF89a"), "image/gif"],
    ["a.webp", Buffer.from("RIFF0000WEBP"), "image/webp"],
  ]) {
    await writeFile(join(f.root, name), bytes);
    assert.equal(
      (await readAttachment(f.project, name, "image")).mimeType,
      mime,
    );
  }
  for (const [name, bytes] of [
    ["bad.png", "not image"],
    ["a.svg", "<svg/>"],
    ["disguised.svg", png],
    ["empty.jpg", ""],
  ]) {
    await writeFile(join(f.root, name), bytes);
    await assert.rejects(readAttachment(f.project, name, "image"));
  }
});

test("enforces image and file byte limits before allocating or reading", async (t) => {
  const f = await fixture(t);
  for (const [kind, size] of [
    ["image", 10_000_001],
    ["file", 20 * 1024 * 1024 + 1],
  ]) {
    const path = join(f.root, "large.bin");
    await writeFile(path, "");
    await truncate(path, size);
    await assert.rejects(readAttachment(f.project, path, kind), /大小/);
  }
  await assert.rejects(readAttachment(f.project, "anything", "video"));
  await assert.rejects(readAttachment(f.project, "\0", "file"));
});

test("rejects hardlinks and tolerates an unavailable child root without widening scope", async (t) => {
  const f = await fixture(t);
  const { link } = await import("node:fs/promises");
  await writeFile(join(f.root, "original.txt"), "owned");
  await link(join(f.root, "original.txt"), join(f.root, "alias.txt"));
  await assert.rejects(
    readAttachment(f.project, "alias.txt", "file"),
    /硬链接/,
  );
  await writeFile(join(f.root, "regular.txt"), "safe");
  await symlink(join(f.root, "regular.txt"), join(f.root, "inside-link.txt"));
  f.project.targets.push({ workspacePath: join(f.foreign, "missing") });
  assert.equal(
    (
      await readAttachment(f.project, "inside-link.txt", "file")
    ).data.toString(),
    "safe",
  );
  await writeFile(join(f.foreign, "other.txt"), "outside");
  await assert.rejects(
    readAttachment(f.project, join(f.foreign, "other.txt"), "file"),
  );
});
