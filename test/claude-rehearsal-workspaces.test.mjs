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
      // sessionAnchor copies project.workspacePath into the anchor; the
      // wrapper is { anchor, terminalHandle }, src/runtime.mjs:3857).
      nativeSessions: {
        owner: {
          anchor: {
            version: 1,
            worktreeId: "wt-alpha",
            workspacePath: "/Users/real/proj-alpha",
            harness: "claude",
            providerId: "pi-1",
            providerKey: "session_id",
            transcriptPath: "/Users/real/.claude/transcripts/alpha.jsonl",
          },
          terminalHandle: "th-alpha",
        },
        t2: {
          anchor: {
            version: 1,
            worktreeId: "wt-alpha",
            workspacePath: "/Users/real/proj-alpha",
            harness: "codex",
            providerId: "pi-2",
            providerKey: "conversation_id",
            transcriptPath: "/Users/real/.codex/transcripts/alpha2.jsonl",
          },
          terminalHandle: "th-alpha-2",
        },
      },
    },
    {
      id: "p-retired",
      status: "retired",
      workspacePath: "/Users/real/old-gamma",
      nativeSessions: {
        owner: {
          anchor: {
            version: 1,
            worktreeId: "wt-gamma",
            workspacePath: "/Users/real/old-gamma",
            harness: "pi",
            providerId: "pi-3",
            providerKey: "session_id",
            transcriptPath: "/Users/real/.pi/transcripts/gamma.jsonl",
          },
          terminalHandle: "th-gamma",
        },
      },
    },
    {
      id: "p-plain",
      status: "active",
      workspacePath: "/Users/real/plain-delta",
    },
  ],
  messages: [
    { id: "m1", text: "同意结清旧试点" },
    // Message routing targets carry the project's real workspace path
    // (src/runtime.mjs targetProject builds the effective project from
    // target.workspacePath); attachments reference real files under the
    // real project trees (the sha256 of the read bytes stays in state).
    {
      id: "m2",
      text: "检查构建",
      target: { id: "owner", workspacePath: "/Users/real/proj-alpha" },
      attachment: { path: "/Users/real/proj-alpha/output/report.pdf", fileName: "report.pdf", sha256: "aa".repeat(32), size: 3 },
    },
    {
      id: "m3",
      text: "部署",
      target: { id: "t2", workspacePath: "/Users/real/other-beta" },
      attachment: { path: "/Users/real/other-beta/artifacts/demo.png", fileName: "demo.png", sha256: "bb".repeat(32), size: 4 },
    },
    // Native alert occurrences carry the same session-anchor copy
    // (src/runtime.mjs:3725 nativeAlert: {occurrenceId, category,
    // sessionAnchor}).
    {
      id: "m4",
      nativeAlert: {
        occurrenceId: "occ-1",
        category: "native-exit",
        sessionAnchor: {
          version: 1,
          worktreeId: "wt-alpha",
          workspacePath: "/Users/real/proj-alpha",
          harness: "claude",
          providerId: "pi-1",
          providerKey: "session_id",
          transcriptPath: "/Users/real/.claude/transcripts/alpha.jsonl",
        },
      },
    },
  ],
  deliveries: [
    // Queued deliveries carry a pinned target and optionally the session
    // anchor proof (src/runtime.mjs:2498-2516, :4681).
    {
      id: "d1",
      projectId: "p-anchor",
      status: "queued",
      kind: "message",
      target: { id: "owner", workspacePath: "/Users/real/proj-alpha" },
      sessionAnchor: {
        version: 1,
        worktreeId: "wt-alpha",
        workspacePath: "/Users/real/proj-alpha",
        harness: "claude",
        providerId: "pi-1",
        providerKey: "session_id",
        transcriptPath: "/Users/real/.claude/transcripts/alpha.jsonl",
      },
      text: "报一下进度",
    },
  ],
});

const work = () => realpathSync(mkdtempSync(join(tmpdir(), "cingcing-rw-test-")));

test("rewriteRehearsalWorkspaces lands every resolved workspace under workRoot and preserves the production path equalities", () => {
  const root = work();
  try {
    const rewritten = rewriteRehearsalWorkspaces(prodLikeState(), { workRoot: root });
    const under = (s) => assert.match(s, new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + sep));
    // Equality preservation is the behavior contract: identical originals
    // rewrite to identical paths so every production path-equality (a
    // target equal to its project, an anchor equal to its project, a
    // message routed at a project's path) keeps holding after the rewrite.
    const [anchor, retired, plain] = rewritten.projects;
    under(anchor.workspacePath);
    under(anchor.connectionWorkspacePath);
    assert.equal(anchor.connectionWorkspacePath, anchor.workspacePath, "connectionWorkspacePath equal to the project's stays equal");
    assert.equal(anchor.targets[0].workspacePath, anchor.workspacePath, "a target on the project's own path stays on it");
    under(anchor.targets[1].workspacePath);
    assert.notEqual(anchor.targets[1].workspacePath, anchor.workspacePath, "a target on a different original lands on a different path");
    for (const [key, entry] of Object.entries(anchor.nativeSessions ?? {})) {
      assert.equal(entry.anchor.workspacePath, anchor.workspacePath, `native session ${key} anchor follows its project`);
      assert.doesNotMatch(
        entry.anchor.transcriptPath,
        new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        `native session ${key} transcriptPath stays the disclosed verbatim reference (read-only, outside the forbidden prefixes)`,
      );
    }
    under(retired.workspacePath);
    assert.equal(retired.nativeSessions.owner.anchor.workspacePath, retired.workspacePath, "the retired project's anchor follows it too");
    under(plain.workspacePath);
    assert.equal(
      rewritten.messages[1].target.workspacePath,
      anchor.workspacePath,
      "a message routed at the anchor project follows the same rewritten path",
    );
    assert.equal(
      rewritten.messages[2].target.workspacePath,
      anchor.targets[1].workspacePath,
      "a message routed at a target follows that target's rewritten path",
    );
    // Attachment file paths: rewritten under the OWNING project's dir
    // (longest workspace-path prefix), never the real file path; the file
    // itself is not materialized (content stays production-only; the
    // sha256 in state stays the real digest).
    under(rewritten.messages[1].attachment.path);
    assert.match(rewritten.messages[1].attachment.path, /projects\/000-[^/]+\/attachments\/report\.pdf$/, "attachment lands under its owning project");
    assert.equal(rewritten.messages[1].attachment.sha256, "aa".repeat(32), "the attachment digest stays the real one");
    under(rewritten.messages[2].attachment.path);
    assert.notEqual(rewritten.messages[1].attachment.path, rewritten.messages[2].attachment.path, "distinct attachment originals stay distinct");
    // The generic exact-match tier: every other exact copy of a claimed
    // original (native alert anchors, delivery targets/anchors) rewrites
    // through the same map — the equality with its project survives.
    assert.equal(rewritten.messages[3].nativeAlert.sessionAnchor.workspacePath, anchor.workspacePath, "nativeAlert sessionAnchor follows its project");
    assert.doesNotMatch(
      rewritten.messages[3].nativeAlert.sessionAnchor.transcriptPath,
      new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      "the nativeAlert anchor's transcriptPath stays the disclosed verbatim reference",
    );
    assert.equal(rewritten.deliveries[0].target.workspacePath, anchor.workspacePath, "a delivery target follows its project");
    assert.equal(rewritten.deliveries[0].sessionAnchor.workspacePath, anchor.workspacePath, "a delivery's sessionAnchor proof follows its project");
    assert.equal(rewritten.deliveries[0].text, "报一下进度", "non-path strings stay untouched");
    // Injectivity: distinct originals never collapse onto one rewritten path.
    const distinct = [anchor.workspacePath, anchor.targets[1].workspacePath, retired.workspacePath, plain.workspacePath];
    assert.equal(new Set(distinct).size, 4, "distinct originals stay mutually distinct: " + JSON.stringify(distinct));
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
        nativeSessions: { owner: { anchor: { workspacePath: "/Users/real/old-gamma" } } },
      },
    ],
    messages: [
      {
        id: "m",
        target: { id: "owner", workspacePath: "/Users/real/proj-alpha" },
        attachment: { path: "/Users/real/proj-alpha/output/report.pdf", fileName: "report.pdf", sha256: "cc".repeat(32), size: 5 },
        nativeAlert: { occurrenceId: "occ", category: "native-exit", sessionAnchor: { workspacePath: "/Users/real/proj-alpha" } },
      },
    ],
  };
  assert.throws(
    () => assertRehearsalIsolated(both, ["/Users/real/"]),
    (error) =>
      /Rehearsal state still resolves a production path/.test(error.message) &&
      error.message.includes("projects[0].workspacePath") &&
      error.message.includes("projects[0].nativeSessions.owner.anchor.workspacePath = /Users/real/old-gamma") &&
      error.message.includes("messages[0].target.workspacePath = /Users/real/proj-alpha") &&
      error.message.includes("messages[0].attachment.path = /Users/real/proj-alpha/output/report.pdf") &&
      error.message.includes("messages[0].nativeAlert.sessionAnchor.workspacePath = /Users/real/proj-alpha"),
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

// E3 (msg_14bc6fb21a95): the shared-fixture cases mask the dedicated
// enumeration/assignment loops — the fixture's anchors and message targets
// all EQUAL claimed project paths, so the generic exact-match tier rewrites
// them even with the loops gone (mutations M4/M12 survived). These two cases
// use paths distinct from every other surface, so the enumeration claim is
// what kills M4/M12: workspacePathsOf picks up nativeSessions anchors and
// message targets, making the path both a forbidden prefix and a claimed
// original — remove that and the path stays verbatim. The explicit
// assignment loops are NOT the resolver: once the path is claimed, the
// generic exact-match tier (replaceExact) rewrites the field even with the
// loop deleted (deleting the loop alone is an equivalent mutant), so the
// landing assertions below pin the exact path but cannot fail on their own.

test("a nativeSessions anchor that no project surface shares is claimed as its own project-owned path (kills M4)", () => {
  const root = work();
  try {
    const state = {
      projects: [
        {
          id: "p-solo",
          status: "active",
          workspacePath: "/Users/real/solo-one",
          nativeSessions: {
            side: {
              anchor: {
                version: 1,
                worktreeId: "wt-side",
                // Differs from every project/target/message path in this
                // state — the nativeSessions anchor enumeration claims it
                // (forbidden prefix + claimed original); the generic
                // exact-match tier then rewrites it, assignment loop or not.
                workspacePath: "/Users/real/anchor-only",
                harness: "claude",
                providerId: "pi-9",
                providerKey: "session_id",
                transcriptPath: "/Users/real/.claude/transcripts/side.jsonl",
              },
              terminalHandle: "th-side",
            },
          },
        },
      ],
    };
    const prefixes = collectRehearsalIsolationPrefixes(state, []);
    assert.ok(
      prefixes.includes("/Users/real/anchor-only/"),
      "the anchor-only path is a forbidden prefix (enumeration tooth)",
    );
    const rewritten = rewriteRehearsalWorkspaces(state, { workRoot: root });
    const anchor = rewritten.projects[0].nativeSessions.side.anchor;
    assert.equal(
      anchor.workspacePath,
      join(root, "projects", "000-solo-one", "anchor-only"),
      "the unique anchor lands under its owning project's claim dir (landing pin — the claim entry plus the generic exact-match tier already force it)",
    );
    // The transcript path (not an exact claimed original) stays verbatim.
    assert.equal(anchor.transcriptPath, "/Users/real/.claude/transcripts/side.jsonl");
    assert.doesNotThrow(() => assertRehearsalIsolated(rewritten, prefixes));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a message target whose path no project resolves lands under unclaimed/<safe>/<base> (kills M12)", () => {
  const root = work();
  try {
    const state = {
      projects: [{ id: "p-two", status: "active", workspacePath: "/Users/real/solo-two" }],
      messages: [{ id: "m9", target: { id: "lost", workspacePath: "/Users/real/msg-only" } }],
    };
    const prefixes = collectRehearsalIsolationPrefixes(state, []);
    assert.ok(prefixes.includes("/Users/real/msg-only/"), "the message-only path is a forbidden prefix (enumeration tooth)");
    const rewritten = rewriteRehearsalWorkspaces(state, { workRoot: root });
    assert.equal(
      rewritten.messages[0].target.workspacePath,
      join(root, "unclaimed", "msg-only", "msg-only"),
      "the message-only path claims its own unclaimed dir (landing pin — the claim entry plus the generic exact-match tier already force it)",
    );
    assert.equal(rewritten.projects[0].workspacePath, join(root, "projects", "000-solo-two", "solo-two"));
    assert.doesNotThrow(() => assertRehearsalIsolated(rewritten, prefixes));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
