// Rehearsal real-workspace isolation (fixture composition layer).
//
// The CLI sequence rehearsal copies the production state.json verbatim into
// its synthetic site (scripts/rehearsal/cli-sequence-rehearsal.mjs, the two
// state-copy chains). A verbatim copy names the REAL projects'
// workspacePath / connectionWorkspacePath / targets[].workspacePath values,
// the nativeSessions[<key>].anchor.workspacePath session anchors (the anchor
// copies its project's workspace, src/native.mjs sessionAnchor; wrapper
// shape src/runtime.mjs:3857), the messages[].target.workspacePath
// routing targets (src/runtime.mjs targetProject builds the effective
// project from target.workspacePath) and the messages[].attachment.path
// file references (src/runtime.mjs:3356; the digest stays real, the file
// is not materialized) — and the candidate's Runtime writes
// connection files into exactly those paths at boot (src/runtime.mjs
// writeConnection → writeConnectionFile:
// <workspacePath>/.cingcing/.gitignore, git info/exclude, connection.json).
// The isolation boundary sits between "production state copied" and "first
// boot": rewrite every workspace the copied state resolves into
// rehearsal-private directories under the driver's work root, and refuse to
// boot any state that still resolves a production path. The rewrite is
// EQUALITY-PRESERVING (one global original→rewritten map): identical
// originals rewrite to identical paths, so every production path-equality —
// a target on its project's path, an anchor equal to its project, a message
// routed at a project's path — keeps holding after the rewrite and the
// rehearsal's routing/matching behavior is unchanged. After the enumerated
// surfaces, a GENERIC exact-match tier rewrites every other exact copy of a
// claimed original anywhere in the state (nativeAlert anchors, delivery
// targets/anchors, carriers not yet enumerated). The anchors'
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

// Every workspace path the state resolves, with the project index that owns
// it (null when only messages reference it): each project's workspacePath /
// connectionWorkspacePath / targets[].workspacePath / nativeSessions
// anchor, plus every messages[].target.workspacePath — regardless of
// project status (a retired project's path is still a real directory the
// Runtime could touch).
const workspacePathsOf = (state) => {
  const out = [];
  for (const [i, project] of (state?.projects ?? []).entries()) {
    if (!project || typeof project !== "object") continue;
    if (stringPath(project.workspacePath)) out.push({ at: `projects[${i}].workspacePath`, path: project.workspacePath, projectIndex: i });
    if (stringPath(project.connectionWorkspacePath)) out.push({ at: `projects[${i}].connectionWorkspacePath`, path: project.connectionWorkspacePath, projectIndex: i });
    for (const [t, target] of (project.targets ?? []).entries())
      if (target && stringPath(target.workspacePath)) out.push({ at: `projects[${i}].targets[${t}].workspacePath`, path: target.workspacePath, projectIndex: i });
    for (const [key, entry] of Object.entries(project.nativeSessions ?? {})) {
      const anchorPath = entry?.anchor?.workspacePath;
      if (stringPath(anchorPath)) out.push({ at: `projects[${i}].nativeSessions.${key}.anchor.workspacePath`, path: anchorPath, projectIndex: i });
    }
  }
  for (const [m, message] of (state?.messages ?? []).entries()) {
    if (message && stringPath(message.target?.workspacePath))
      out.push({ at: `messages[${m}].target.workspacePath`, path: message.target.workspacePath, projectIndex: null });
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

// Deep-copy `state` and rewrite every resolved workspace path into
// <workRoot>/projects/<index>-<safe-name>/<origName> through ONE global
// original→rewritten map, so identical originals land on identical paths
// (equalities preserved: a target on its project's path stays there; an
// anchor equal to its project stays equal; a message routed at a project's
// path follows the same rewritten path) and distinct originals stay
// distinct (a basename collision appends -2, -3, …). Paths referenced only
// by messages map to their owning project's entry when one matches,
// otherwise under <workRoot>/unclaimed/… The input state is never mutated;
// the returned copy is written back by the driver BEFORE the state.json
// write-back, so no booted state ever names a real workspace. Disclosed
// residue: nativeSessions[<key>].anchor.transcriptPath stays the verbatim
// production reference (read-only, outside the forbidden prefix set) so
// adoption behavior matches every previous rehearsal run.
export function rewriteRehearsalWorkspaces(state, { workRoot }) {
  assert.ok(state && typeof state === "object" && !Array.isArray(state), "state must be a plain object");
  assert.ok(typeof workRoot === "string" && workRoot.startsWith(sep), "workRoot must be an absolute path");
  const next = structuredClone(state);
  const occurrences = workspacePathsOf(next);
  const rewritten = new Map();
  const taken = new Set();
  const claim = (original, projectIndex, kind = null) => {
    if (rewritten.has(original)) return rewritten.get(original);
    let candidate;
    if (projectIndex === null || projectIndex === undefined || !next.projects?.[projectIndex]) {
      candidate = join(workRoot, "unclaimed", safeName(baseName(original)), baseName(original));
    } else {
      const dirName = `${String(projectIndex).padStart(3, "0")}-${safeName(baseName(next.projects[projectIndex].workspacePath ?? `project-${projectIndex}`))}`;
      candidate = join(workRoot, "projects", dirName, ...(kind ? [kind] : []), baseName(original));
    }
    for (let n = 2; taken.has(candidate); n++) candidate = `${candidate}-${n}`;
    taken.add(candidate);
    rewritten.set(original, candidate);
    return candidate;
  };
  // Project-owned surfaces claim their dirs first; message-only paths then
  // resolve against the same map (a message routed at a project's path
  // reuses that project's rewritten entry).
  for (const occurrence of occurrences) if (occurrence.projectIndex !== null) claim(occurrence.path, occurrence.projectIndex);
  for (const occurrence of occurrences) if (occurrence.projectIndex === null) claim(occurrence.path, null);
  for (const [i, project] of (Array.isArray(next.projects) ? next.projects : []).entries()) {
    if (!project || typeof project !== "object") continue;
    if (stringPath(project.workspacePath)) project.workspacePath = rewritten.get(project.workspacePath) ?? project.workspacePath;
    if (stringPath(project.connectionWorkspacePath)) project.connectionWorkspacePath = rewritten.get(project.connectionWorkspacePath) ?? project.connectionWorkspacePath;
    for (const target of (Array.isArray(project.targets) ? project.targets : []))
      if (target && stringPath(target.workspacePath)) target.workspacePath = rewritten.get(target.workspacePath) ?? target.workspacePath;
    if (project.nativeSessions && typeof project.nativeSessions === "object")
      for (const entry of Object.values(project.nativeSessions))
        if (entry?.anchor && stringPath(entry.anchor.workspacePath))
          entry.anchor.workspacePath = rewritten.get(entry.anchor.workspacePath) ?? entry.anchor.workspacePath;
  }
  for (const message of (Array.isArray(next.messages) ? next.messages : []))
    if (message?.target && stringPath(message.target.workspacePath))
      message.target.workspacePath = rewritten.get(message.target.workspacePath) ?? message.target.workspacePath;
  // Attachment file paths (src/runtime.mjs:3356 {path, fileName, sha256,
  // size}): rewritten under the OWNING project's dir (longest workspace
  // prefix among the ORIGINAL paths), never the real file path. The file
  // itself is not materialized and the digest in state stays the real one —
  // a re-delivery read in the rehearsal would ENOENT (disclosed distortion;
  // production bytes are never copied). Ownership is resolved against the
  // ORIGINAL state (the copy's paths are already rewritten); the write
  // lands on the clone.
  const originalMessages = Array.isArray(state?.messages) ? state.messages : [];
  for (const [m, message] of (Array.isArray(next.messages) ? next.messages : []).entries()) {
    const realPath = originalMessages[m]?.attachment?.path;
    if (!stringPath(realPath) || !stringPath(message?.attachment?.path)) continue;
    let owner = null;
    let best = "";
    for (const [i, project] of (Array.isArray(state?.projects) ? state.projects : []).entries()) {
      for (const candidate of [
        project?.workspacePath,
        ...(Array.isArray(project?.targets) ? project.targets : []).map((t) => t?.workspacePath),
      ]) {
        if (!stringPath(candidate) || !realPath.startsWith(candidate + sep)) continue;
        if (candidate.length > best.length) {
          best = candidate;
          owner = i;
        }
      }
    }
    message.attachment.path = claim(realPath, owner, "attachments");
  }
  // Generic exact-match tier: every OTHER exact copy of a claimed original
  // anywhere in the state (nativeAlert.sessionAnchor.workspacePath,
  // deliveries[].target/sessionAnchor, carriers not yet enumerated) is
  // rewritten through the same map — equalities survive by construction.
  // Strings that are not exact originals (transcript paths, digests, text)
  // stay untouched.
  const replaceExact = (node) => {
    if (Array.isArray(node)) {
      for (const [i, v] of node.entries()) {
        if (typeof v === "string" && rewritten.has(v)) node[i] = rewritten.get(v);
        else replaceExact(v);
      }
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === "string" && rewritten.has(v)) node[k] = rewritten.get(v);
        else replaceExact(v);
      }
    }
  };
  replaceExact(next);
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
