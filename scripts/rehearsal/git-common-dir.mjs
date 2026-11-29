// Resolve a directory's git common dir to an absolute, realpathed path.
// `git -C <dir> rev-parse --git-common-dir` prints a RELATIVE path (".git")
// when <dir> is a main worktree root and an absolute path otherwise, so the
// raw output must be resolved against <dir> — never against the caller's
// cwd — before any comparison. GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE /
// GIT_COMMON_DIR are stripped so environment variables cannot override -C
// (GIT_COMMON_DIR is echoed verbatim by --git-common-dir when set).
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export function commonDirFor(dir) {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"])
    delete env[name];
  const out = execFileSync("git", ["-C", dir, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
    env,
  }).trim();
  return realpathSync(resolve(dir, out));
}
