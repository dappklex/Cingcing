// Rehearsal real-workspace isolation (fixture composition layer).
//
// The CLI sequence rehearsal copies the production state.json verbatim into
// its synthetic site (scripts/rehearsal/cli-sequence-rehearsal.mjs, the two
// state-copy chains). A verbatim copy names the REAL projects'
// workspacePath / connectionWorkspacePath / targets[].workspacePath values
// plus the nativeSessions[<key>].workspacePath session anchors (the anchor
// copies its project's workspace, src/native.mjs sessionAnchor) — and the
// candidate's Runtime writes connection files into exactly those paths at
// boot (src/runtime.mjs writeConnection → writeConnectionFile:
// <workspacePath>/.cingcing/.gitignore, git info/exclude, connection.json).
// The isolation boundary sits between "production state copied" and "first
// boot": rewrite every workspace the copied state resolves into
// rehearsal-private directories under the driver's work root, and refuse to
// boot any state that still resolves a production path. The anchors'
// transcriptPath stays the verbatim production reference (read-only,
// outside the forbidden prefix set) — disclosed below and in the driver's
// report.isolation.
//
// Honest distortion, disclosed in the driver's report.isolation: the
// rewritten workspaces are fresh empty git repos (created here), not the
// real project trees — the rehearsal's connection-file writes land in
// private dirs; routes/roster/ledger data stay real.
//
// Node builtins only: the driver is copied out together with its
// scripts/rehearsal siblings (self-hosted guard test), so this module must
// load without the repository beside it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

// Strip trailing separators, then canonicalize: realpath when the path
// exists (symlink-true), resolve otherwise (must not throw on absent
// paths). Returns the base WITHOUT a trailing separator.
const normalizeRehearsalPrefix = (raw) => {
  const trimmed = String(raw).replace(/[\\/]+$/, "");
  assert.ok(trimmed !== "", "an isolation prefix must be a non-empty path");
  return existsSync(trimmed) ? realpathSync(trimmed) : resolve(trimmed);
};

const baseName = (p) => {
  const parts = String(p).replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || "workspace";
};

const safeName = (s) => {
  const cleaned = String(s)
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned === "" ? "project" : cleaned.slice(0, 60);
};

const stringPath = (v) => typeof v === "string" && v !== "";

// Every workspace path the state resolves: for each project its
// workspacePath, connectionWorkspacePath (when present), every
// targets[].workspacePath, and every nativeSessions[<key>].workspacePath
// anchor (src/native.mjs sessionAnchor copies project.workspacePath into
// the anchor, so the anchors carry the same real paths) — regardless of
// project status (a retired project's path is still a real directory the
// Runtime could touch).
const workspacePathsOf = (state) => {
  const out = [];
  for (const [i, project] of (state?.projects ?? []).entries()) {
    if (!project || typeof project !== "object") continue;
    if (stringPath(project.workspacePath)) out.push({ at: `projects[${i}].workspacePath`, path: project.workspacePath });
    if (stringPath(project.connectionWorkspacePath)) out.push({ at: `projects[${i}].connectionWorkspacePath`, path: project.connectionWorkspacePath });
    for (const [t, target] of (project.targets ?? []).entries())
      if (target && stringPath(target.workspacePath)) out.push({ at: `projects[${i}].targets[${t}].workspacePath`, path: target.workspacePath });
    for (const [key, anchor] of Object.entries(project.nativeSessions ?? {}))
      if (anchor && stringPath(anchor.workspacePath)) out.push({ at: `projects[${i}].nativeSessions.${key}.workspacePath`, path: anchor.workspacePath });
  }
  return out;
};

// Production path prefixes boot() must refuse on: every workspace path the
// (pre-rewrite) state resolves, plus the caller's extras (the production
// stateDir, the real HOME's .local/share/cingcing). Each entry is
// realpath/resolve-normalized; assertRehearsalIsolated appends the
// separator itself so a prefix never matches a sibling directory's name
// (/a/b must not catch /a/bc).
export function collectRehearsalIsolationPrefixes(state, extraPrefixes = []) {
  const raw = [...workspacePathsOf(state).map((e) => e.path), ...extraPrefixes];
  return [...new Set(raw.map((p) => normalizeRehearsalPrefix(p) + sep))];
}

// Deep-copy `state` and rewrite every project / connection / target
// workspace into <workRoot>/projects/<index>-<safe-name>/…, one distinct
// directory per field (the index prefix guarantees uniqueness). Native
// session anchors follow their own project's rewritten workspacePath —
// production anchors equal their project's workspace by construction
// (src/native.mjs sessionAnchor), so the anchor≡project invariant is kept
// and rehearsal boot behavior is unchanged (an anchor with no project
// workspace beside it is rewritten on its own). The input state is never
// mutated; the returned copy is written back by the driver BEFORE the
// state.json write-back, so no booted state ever names a real workspace.
// Disclosed residue: nativeSessions[<key>].transcriptPath stays the
// verbatim production reference (read-only, outside the forbidden prefix
// set) so adoption behavior matches every previous rehearsal run.
export function rewriteRehearsalWorkspaces(state, { workRoot }) {
  assert.ok(state && typeof state === "object" && !Array.isArray(state), "state must be a plain object");
  assert.ok(typeof workRoot === "string" && workRoot.startsWith(sep), "workRoot must be an absolute path");
  const next = structuredClone(state);
  for (const [i, project] of (Array.isArray(next.projects) ? next.projects : []).entries()) {
    if (!project || typeof project !== "object") continue;
    const parent = join(workRoot, "projects", `${String(i).padStart(3, "0")}-${safeName(baseName(project.workspacePath ?? `project-${i}`))}`);
    if (stringPath(project.workspacePath)) project.workspacePath = join(parent, "ws", baseName(project.workspacePath));
    if (stringPath(project.connectionWorkspacePath)) project.connectionWorkspacePath = join(parent, "connection", baseName(project.connectionWorkspacePath));
    for (const [t, target] of (Array.isArray(project.targets) ? project.targets : []).entries())
      if (target && stringPath(target.workspacePath)) target.workspacePath = join(parent, "targets", String(t), baseName(target.workspacePath));
    if (project.nativeSessions && typeof project.nativeSessions === "object") {
      for (const anchor of Object.values(project.nativeSessions)) {
        if (!anchor || typeof anchor !== "object" || !stringPath(anchor.workspacePath)) continue;
        anchor.workspacePath = stringPath(project.workspacePath)
          ? project.workspacePath
          : join(parent, "native-sessions", safeName(baseName(anchor.workspacePath)), baseName(anchor.workspacePath));
      }
    }
  }
  return next;
}

// Recursive walk over every string value in `state`; throws listing EVERY
// string that resolves inside any forbidden prefix, each with its exact
// field path and value (one refusal discloses all residues — a gate that
// names only the first hit would need one run per residue to diagnose).
// Returns undefined when the state is clean. A string equal to a prefix
// directory itself is also refused.
export function assertRehearsalIsolated(state, forbiddenPrefixes) {
  const bases = (Array.isArray(forbiddenPrefixes) ? forbiddenPrefixes : [forbiddenPrefixes]).map(normalizeRehearsalPrefix);
  const hit = (s) => bases.some((b) => s === b || s.startsWith(b + sep));
  const violations = [];
  const walk = (node, at) => {
    if (typeof node === "string") {
      if (hit(node)) violations.push(`${at} = ${node}`);
      return;
    }
    if (Array.isArray(node)) {
      for (const [i, v] of node.entries()) walk(v, `${at}[${i}]`);
      return;
    }
    if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) walk(v, at === "" ? k : `${at}.${k}`);
  };
  walk(state, "");
  assert.ok(
    violations.length === 0,
    `Rehearsal state still resolves a production path: ${violations.join("; ")}`,
  );
  return undefined;
}

// Materialize the rewritten workspaces: one 0700 directory per distinct
// rewritten path, each `git init`-ed (production workspaces are git
// repositories, so the connection-file write's git exclusion path is part
// of the rehearsed behavior). Git unavailability or failure is DISCLOSED in
// the return value (gitFailed: [{dir, error}]) — the driver records it in
// report.isolation; the directory stays a plain dir. Never silent.
export function createRehearsalWorkspaces(state, { workRoot, gitBin = "git" }) {
  const dirs = [...new Set(workspacePathsOf(state).map((e) => e.path).filter((p) => p.startsWith(workRoot + sep)))].sort();
  const gitFailed = [];
  let gitInited = 0;
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const r = spawnSync(gitBin, ["init", "-q"], { cwd: dir });
    if (r.status === 0 && !r.error) gitInited += 1;
    else gitFailed.push({ dir, error: (r.stderr?.toString() ?? "").trim() || r.error?.message || "git init failed with status " + r.status });
  }
  return { created: dirs.length, gitInited, gitFailed };
}
