// Read-only check for the release CLI, both before and after stopping writers.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { CODEX_RESTRICTED_170_LAUNCH } from "../../src/codex-restricted-app-server-profile.mjs";

function blocked(reason) {
  throw Error("STOP BLOCKED: " + reason);
}

export function verifyRestrictedArtifact(launch = CODEX_RESTRICTED_170_LAUNCH) {
  const { realpath: path, sha256 } = launch.executableIdentity;
  let fd;
  try {
    if (realpathSync.native(path) !== path)
      blocked("noncanonical restricted executable");
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      !(opened.mode & 0o111n) ||
      opened.size !== BigInt(launch.executableBytes)
    )
      blocked("restricted executable type, mode or size differs");
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(1024 * 1024);
    let bytes;
    while ((bytes = readSync(fd, chunk, 0, chunk.length, null)) > 0)
      hash.update(chunk.subarray(0, bytes));
    if (hash.digest("hex") !== sha256)
      blocked("restricted executable SHA-256 differs");
    const ro = execFileSync(
      "/usr/bin/python3",
      [
        "-c",
        "import os,sys;print(int(bool(os.statvfs(sys.argv[1]).f_flag & os.ST_RDONLY)))",
        path,
      ],
      { encoding: "utf8", timeout: 5000 },
    ).trim();
    if (ro !== "1")
      blocked("restricted executable requires its read-only filesystem");
    const named = lstatSync(path, { bigint: true });
    if (
      realpathSync.native(path) !== path ||
      !["dev", "ino", "ctimeNs", "mtimeNs", "size", "mode"].every(
        (key) => named[key] === opened[key],
      )
    )
      blocked("restricted executable changed during verification");
  } catch (error) {
    if (error.message?.startsWith("STOP BLOCKED:")) throw error;
    blocked(
      "cannot verify restricted executable at " +
        path +
        " (" +
        (error.code ?? "unknown") +
        ")",
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
