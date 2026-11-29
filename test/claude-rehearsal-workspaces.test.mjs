import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertRehearsalIsolated,
  collectRehearsalIsolationPrefixes,
  createRehearsalWorkspaces,
  rewriteRehearsalWorkspaces,
} from "../scripts/rehearsal/rehearsal-workspaces.mjs";

// The rehearsal fixture's real-workspace isolation layer (scripts/rehearsal/
// rehearsal-workspaces.mjs): every workspace path a copied production state
// resolves must be rewritten into a rehearsal-private work root BEFORE the
// state write-back, and no state may boot while it still resolves a
// production path — the candidate's Runtime writes connection files into
// projects[].workspacePath (src/runtime.mjs writeConnection).

const prodLikeState = () => ({
  ownerPilotLedger: { projectId: "p-anchor", ledgerFileId: "dev-1-ino-2" },
  projects: [
    {
      id: "p-anchor",
      status: "active",
      workspacePath: "/Users/real/proj-alpha",
      connectionWorkspacePath: "/Users/real/proj-alpha",
      targets: [
        { id: "t1", workspacePath: "/Users/real/proj-alpha" },
        { id: "t2", workspacePath: "/Users/real/other-beta" },
      ],
      // Native session anchors carry the same real paths (src/native.mjs
      // sessionAnchor copies project.workspacePath into the anchor).
      nativeSessions: {
        owner: {
          version: 1,
          worktreeId: "wt-alpha",
          workspacePath: "/Users/real/proj-alpha",
          harness: "claude",
          providerId: "pi-1",
          providerKey: "session_id",
          transcriptPath: "/Users/real/.claude/transcripts/alpha.jsonl",
        },
        t2: {
          version: 1,
          worktreeId: "wt-alpha",
          workspacePath: "/Users/real/proj-alpha",
          harness: "codex",
          providerId: "pi-2",
          providerKey: "conversation_id",
          transcriptPath: "/Users/real/.codex/transcripts/alpha2.jsonl",
        },
      },
    },
    {
      id: "p-retired",
      status: "retired",
      workspacePath: "/Users/real/old-gamma",
      nativeSessions: {
        owner: {
          version: 1,
          worktreeId: "wt-gamma",
          workspacePath: "/Users/real/old-gamma",
          harness: "pi",
          providerId: "pi-3",
          providerKey: "session_id",
          transcriptPath: "/Users/real/.pi/transcripts/gamma.jsonl",
        },
      },
    },
    {
      id: "p-plain",
      status: "active",
      workspacePath: "/Users/real/plain-delta",
    },
  ],
  messages: [{ id: "m1", text: "同意结清旧试点" }],
});

const work = () => realpathSync(mkdtempSync(join(tmpdir(), "cingcing-rw-test-")));

test("rewriteRehearsalWorkspaces lands every project/target/connection path under workRoot and keeps them mutually distinct", () => {
  const root = work();
  try {
    const rewritten = rewriteRehearsalWorkspaces(prodLikeState(), { workRoot: root });
    const paths = [];
    for (const [i, p] of rewritten.projects.entries()) {
      assert.match(p.workspacePath, new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + sep), `project ${i} under workRoot`);
      paths.push(p.workspacePath);
      if (p.connectionWorkspacePath !== undefined) {
        assert.match(p.connectionWorkspacePath, new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + sep));
        paths.push(p.connectionWorkspacePath);
      }
      for (const t of p.targets ?? []) {
        assert.match(t.workspacePath, new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + sep));
        paths.push(t.workspacePath);
      }
      // Native session anchors: the anchor's workspacePath follows its own
      // project's rewritten workspace (the production anchor≡project
      // invariant, src/native.mjs sessionAnchor) — never the real path.
      for (const [key, anchor] of Object.entries(p.nativeSessions ?? {})) {
        if (anchor && typeof anchor.workspacePath === "string") {
          assert.equal(anchor.workspacePath, p.workspacePath, `project ${i} native session ${key} anchor follows its project`);
          assert.match(anchor.workspacePath, new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + sep));
        }
        if (anchor && typeof anchor.transcriptPath === "string") {
          assert.doesNotMatch(
            anchor.transcriptPath,
            new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
            `project ${i} native session ${key} transcriptPath stays the disclosed verbatim reference (read-only, outside the forbidden prefixes)`,
          );
        }
      }
    }
    assert.equal(new Set(paths).size, paths.length, "rewritten paths are mutually distinct");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rewriteRehearsalWorkspaces does not mutate the input state (deep copy)", () => {
  const root = work();
  try {
    const input = prodLikeState();
    const before = JSON.stringify(input);
    rewriteRehearsalWorkspaces(input, { workRoot: root });
    assert.equal(JSON.stringify(input), before, "the input state is unchanged");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("assertRehearsalIsolated throws naming the field path for a production workspacePath residue", () => {
  const state = prodLikeState();
  const prefixes = collectRehearsalIsolationPrefixes(state, ["/Users/real/.local/share/cingcing"]);
  assert.throws(
    () => assertRehearsalIsolated(state, prefixes),
    (error) =>
      /Rehearsal state still resolves a production path/.test(error.message) &&
      error.message.includes("projects[0].workspacePath") &&
      error.message.includes("/Users/real/proj-alpha"),
  );
});

test("assertRehearsalIsolated throws for a targets[].workspacePath residue and for a connectionWorkspacePath residue, each with its own field path", () => {
  const prefixes = ["/Users/real/"];
  const targetsOnly = { projects: [{ id: "p", status: "active", workspacePath: "/synthetic/ws", targets: [{ id: "t", workspacePath: "/synthetic/ws" }, { id: "u", workspacePath: "/Users/real/straggler" }] }] };
  assert.throws(
    () => assertRehearsalIsolated(targetsOnly, prefixes),
    (error) => error.message.includes("projects[0].targets[1].workspacePath"),
  );
  const connectionOnly = { projects: [{ id: "p", status: "active", workspacePath: "/synthetic/ws", connectionWorkspacePath: "/Users/real/conn-residue" }] };
  assert.throws(
    () => assertRehearsalIsolated(connectionOnly, prefixes),
    (error) => error.message.includes("projects[0].connectionWorkspacePath"),
  );
});

test("assertRehearsalIsolated lists every residue field path in one refusal, not just the first", () => {
  const both = {
    projects: [
      {
        id: "p",
        status: "active",
        workspacePath: "/Users/real/proj-alpha",
        nativeSessions: { owner: { workspacePath: "/Users/real/old-gamma" } },
      },
    ],
  };
  assert.throws(
    () => assertRehearsalIsolated(both, ["/Users/real/"]),
    (error) =>
      /Rehearsal state still resolves a production path/.test(error.message) &&
      error.message.includes("projects[0].workspacePath") &&
      error.message.includes("projects[0].nativeSessions.owner.workspacePath = /Users/real/old-gamma"),
  );
});

test("prefix boundary: /a/b does not catch /a/bc, but /a/b and /a/b/ deeper paths do", () => {
  const prefixes = ["/a/b"];
  assert.equal(assertRehearsalIsolated({ v: "/a/bc/x" }, prefixes), undefined);
  assert.equal(assertRehearsalIsolated({ v: "/a/b2" }, prefixes), undefined);
  assert.throws(() => assertRehearsalIsolated({ v: "/a/b/y" }, prefixes));
  assert.throws(() => assertRehearsalIsolated({ v: "/a/b" }, prefixes), undefined, "the prefix directory itself is refused too");
});

test("a rewritten state passes assertRehearsalIsolated", () => {
  const root = work();
  try {
    const state = prodLikeState();
    const prefixes = collectRehearsalIsolationPrefixes(state, ["/Users/real/.local/share/cingcing"]);
    const rewritten = rewriteRehearsalWorkspaces(state, { workRoot: root });
    assert.equal(assertRehearsalIsolated(rewritten, prefixes), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inactive (non-active-status) projects are rewritten too", () => {
  const root = work();
  try {
    const rewritten = rewriteRehearsalWorkspaces(prodLikeState(), { workRoot: root });
    const retired = rewritten.projects.find((p) => p.status === "retired");
    assert.ok(retired, "the retired project is present");
    assert.match(retired.workspacePath, new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + sep), "retired project rewritten");
    assert.doesNotMatch(retired.workspacePath, /^\/Users\/real\//);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectRehearsalIsolationPrefixes returns sep-terminated, realpath-normalized prefixes including the extras", () => {
  const root = work();
  try {
    const projDir = join(root, "real-proj");
    mkdirSync(projDir, { recursive: true });
    const extra = join(root, "extra-cingcing");
    mkdirSync(extra, { recursive: true });
    const state = { projects: [{ id: "p", status: "active", workspacePath: join(root, "real-proj") + "/", targets: [] }] };
    const prefixes = collectRehearsalIsolationPrefixes(state, [extra]);
    const expected = realpathSync(projDir) + sep;
    assert.ok(prefixes.includes(expected), "workspace prefix realpath'd and sep-terminated: " + JSON.stringify(prefixes));
    assert.ok(prefixes.includes(realpathSync(extra) + sep), "extra prefix realpath'd and sep-terminated");
    assert.ok(
      collectRehearsalIsolationPrefixes({ projects: [] }, ["/definitely/absent/path"]).includes("/definitely/absent/path" + sep),
      "an absent path still normalizes (resolve fallback) instead of throwing",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createRehearsalWorkspaces makes 0700 dirs with git repos, and a git failure is disclosed in the return value, not silent", () => {
  const root = work();
  try {
    const state = rewriteRehearsalWorkspaces(prodLikeState(), { workRoot: root });
    const created = createRehearsalWorkspaces(state, { workRoot: root });
    assert.ok(created.created >= 4, "one dir per distinct rewritten workspace: " + JSON.stringify(created));
    assert.equal(created.gitFailed.length, 0, "git init green: " + JSON.stringify(created.gitFailed));
    const first = state.projects[0].workspacePath;
    assert.equal(statSync(first).mode & 0o777, 0o700, "workspace dir is 0700");
    assert.ok(existsSync(join(first, ".git")), "each workspace is its own git repo");
    assert.ok(existsSync(join(state.projects[1].workspacePath, ".git")), "the retired project's workspace got its git repo too");
    const broken = createRehearsalWorkspaces(state, { workRoot: root, gitBin: "/nonexistent-dir-for-test/git" });
    assert.ok(broken.gitFailed.length >= 1, "git unavailability is disclosed: " + JSON.stringify(broken.gitFailed));
    for (const f of broken.gitFailed) {
      assert.ok(f.dir, "each disclosure names the dir");
      assert.ok(f.error, "each disclosure carries the error");
    }
    assert.ok(broken.created >= 4, "the dirs still exist when git fails (plain dirs, disclosed)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("module imports only node builtins (the driver's copy-out siblings must load without the repo)", async () => {
  // The rehearsal driver is copied out with its scripts/rehearsal siblings
  // (self-hosted guard test); the isolation module must therefore import only
  // node: builtins — no repo-relative import, no package import.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(join(fileURLToPath(new URL("..", import.meta.url)), "scripts/rehearsal/rehearsal-workspaces.mjs"), "utf8");
  const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(imports.length >= 1, "the module has imports");
  for (const spec of imports) assert.match(spec, /^node:/, "builtin-only import: " + spec);
});

test("git init is idempotent: re-running createRehearsalWorkspaces over the same workRoot stays green", () => {
  const root = work();
  try {
    const state = rewriteRehearsalWorkspaces(prodLikeState(), { workRoot: root });
    createRehearsalWorkspaces(state, { workRoot: root });
    const again = createRehearsalWorkspaces(state, { workRoot: root });
    assert.equal(again.gitFailed.length, 0, "re-init over existing repos is green: " + JSON.stringify(again.gitFailed));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
