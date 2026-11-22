import test from "node:test";
import assert from "node:assert/strict";
import { panelSnapshot } from "../src/panel-snapshot.mjs";

const project = (id) => ({
  id,
  name: "业务项目🙂" + id,
  status: "active",
  profile: "standard",
  harness: "codex",
  workspacePath: "/projects/" + id,
  worktreeId: "worktree-" + id,
  terminalHandle: "terminal-" + id,
  appId: "app-" + id,
  ownerId: "owner-" + id,
  allowedChatIds: ["chat-" + id],
  policy: { checkMs: 3600000, reportMs: 28800000, remindMs: 86400000 },
  snoozedUntil: null,
});
function fixture() {
  return {
    version: 1,
    projects: [project("a"), project("b")],
    messages: [],
    deliveries: [],
    decisions: [],
    events: [],
    settings: {
      timezone: "Asia/Shanghai",
      quietStart: 22,
      quietEnd: 8,
      dailyBudget: 10,
    },
  };
}

test("panel previews fit escaped multilingual history without splitting Unicode or changing full bindings", () => {
  const state = fixture();
  const text = '数据🙂\\"\u0000'.repeat(3000);
  for (let i = 0; i < 500; i++)
    state.messages.push({
      id: "m-" + i,
      projectId: i ? "a" : "b",
      direction: "outbound",
      kind: "document",
      status: "queued",
      text,
      markdown: text,
      source: { history: text },
      createdAt: i,
    });
  state.deliveries.push({
    id: "d",
    projectId: "a",
    kind: "message",
    status: "uncertain",
    text: text.repeat(10),
    error: "核对🙂".repeat(1000),
    createdAt: 1,
  });
  const original = structuredClone(state);
  const view = panelSnapshot(state, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(view)) <= 750000);
  assert.deepEqual(view.projects, state.projects);
  assert.deepEqual(view.settings, state.settings);
  assert.equal(view.panel.counts.messages, 500);
  assert.equal(view.panel.counts.queuedItems, 501);
  assert.equal(view.panel.omitted.messages, 500 - view.messages.length);
  assert.ok(view.panel.limited);
  assert.ok(view.messages.some((m) => m.projectId === "b"));
  assert.ok(view.messages.some((m) => m.id === "m-499"));
  assert.ok(
    view.messages.every(
      (m) => Buffer.byteLength(m.text) <= 4096 && m.text.isWellFormed(),
    ),
  );
  assert.ok(
    view.messages.every(
      (m) => m.markdown === undefined && m.source === undefined,
    ),
  );
  assert.equal(view.deliveries[0].text, undefined);
  assert.deepEqual(state, original);
});

test("current pending cards and unresolved deliveries take priority over old display history with complete counts", () => {
  const state = fixture();
  const long = "当前完整背景🙂".repeat(1000);
  for (let i = 0; i < 180; i++)
    state.decisions.push({
      id: "old-" + i,
      projectId: "a",
      status: "resolved",
      context: long,
      createdAt: i,
    });
  for (let i = 0; i < 80; i++)
    state.decisions.push({
      id: "pending-" + i,
      projectId: "b",
      title: "等待决定",
      status: "pending",
      context: long,
      recommendation: long,
      expiresAt: 200,
      createdAt: 180 + i,
    });
  state.decisions.push({
    id: "expired",
    projectId: "a",
    status: "pending",
    expiresAt: 50,
  });
  for (let i = 0; i < 25; i++)
    state.deliveries.push({
      id: "issue-" + i,
      projectId: "b",
      kind: "message",
      status: "blocked",
      error: "尚需确认",
      text: long,
    });
  for (let i = 0; i < 1000; i++)
    state.messages.push({
      id: "m-" + i,
      projectId: "a",
      direction: "inbound",
      status: "received",
      text: long,
    });
  const view = panelSnapshot(state, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(view)) <= 750000);
  assert.equal(view.panel.counts.pendingDecisions, 80);
  assert.equal(
    view.decisions.filter((d) => d.id.startsWith("pending-")).length,
    80,
  );
  assert.equal(
    view.deliveries.filter((d) => d.status === "blocked").length,
    25,
  );
  assert.equal(view.panel.counts.queuedItems, 25);
  assert.equal(view.panel.counts.decisions, 261);
});

test("oversized project configuration is omitted from the view with accurate totals rather than truncating binding IDs", () => {
  const state = fixture();
  state.projects.push({
    ...project("large"),
    terminalHandle: "t".repeat(800000),
  });
  const view = panelSnapshot(state, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(view)) <= 750000);
  assert.equal(view.panel.counts.projects, 3);
  assert.equal(view.panel.counts.activeProjects, 3);
  assert.equal(view.panel.omitted.projects, 1);
  assert.deepEqual(view.projects, state.projects.slice(0, 2));
  assert.equal(state.projects[2].terminalHandle.length, 800000);
});
