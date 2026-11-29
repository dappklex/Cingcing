// Resolve a directory's git common dir to an absolute, CANONICAL path, and
// answer whether a directory is a working-tree checkout at all.
// `git -C <dir> rev-parse --git-common-dir` prints a RELATIVE path (".git")
// when <dir> is a main worktree root and an absolute path otherwise, so the
// raw output must be resolved against <dir> — never against the caller's
// cwd — before any comparison. GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE /
// GIT_COMMON_DIR are stripped so environment variables cannot override -C
// (GIT_COMMON_DIR is echoed verbatim by --git-common-dir when set).
//
// The resolution must be realpathSync.NATIVE, not the JS realpathSync: the
// native call consults the filesystem and returns the TRUE case of every
// component, while the JS wrapper preserves the input's case — on this
// case-insensitive volume a --clone spelled with a different case would
// otherwise resolve to a case-variant string, and a string comparison
// against the canonical common dir would miss that both names are the same
// repository (letting the rehearsal overlay-commit into the owner's real
// checkout through a case-spelled path).
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const gitEnv = () => {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"])
    delete env[name];
  return env;
};

export function commonDirFor(dir) {
  const out = execFileSync("git", ["-C", dir, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
    env: gitEnv(),
  }).trim();
  return realpathSync.native(resolve(dir, out));
}

// Whether <dir> sits inside a working tree at all: false for a bare
// repository (whose directory IS the git dir) and for anything git cannot
// resolve. The rehearsal needs a checkout — it overlay-commits into --clone
// and reads tracked files through its working tree — so the driver refuses
// a bare clone before any write.
export function insideWorkTree(dir) {
  return (
    execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      env: gitEnv(),
    }).trim() === "true"
  );
}
