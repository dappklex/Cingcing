import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activatePlugin } from "../src/main.mjs";
import { completedDayAt } from "../src/daily-retrospective-job.mjs";

const TZ = "Asia/Shanghai";
const at = (iso) => Date.parse(iso);
const NOW = () => at("2026-11-30T01:00:00+08:00");

// 最小受支持接线 = 普通插件入口（默认 activate() → composePlugin 显式构造
// dailyRetrospective job）。本测试在等价入口（activatePlugin + 合成 host +
// 假时钟）证明：两次业务 tick 只日结一次、报告本地私有落盘、零飞书零网络。
test("the supported ordinary entry runs the daily close exactly once across ticks, with no Feishu send and no network", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-entry-proof-"));
  const reportDirectory = join(dir, "retrospective");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const handlers = new Map(),
    secrets = new Map();
  const host = {
    host: {
      has: () => true,
      call: async (name, args) => {
        if (name === "secrets.get")
          return { value: secrets.get(args.key) ?? null };
        if (name === "secrets.set") {
          secrets.set(args.key, args.value);
          return { ok: true };
        }
        return {};
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post() {},
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
  };
  let builds = 0;
  // 注入合成快照让证据覆盖 dueDay（假 host 下没有真实业务状态可读）。
  const buildSnapshot = async (args) => {
    builds += 1;
    return {
      timezone: TZ,
      capturedAt: "2026-11-30T00:00:00.000Z",
      sources: [
        { path: "synthetic-entry-proof", environment: "production", version: "proof" },
      ],
      declared: {},
      improvements: [],
      retests: [],
      recurrences: [],
      coverageGaps: [],
      events: [
        {
          chain: "B",
          type: "send-attempt",
          project: "project-1",
          environment: "production",
          version: "proof",
          at: at("2026-11-29T10:00:00+08:00"),
          tier: "T2",
          dedupKey: "proof:s1",
        },
      ],
      ...args,
    };
  };
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (...args) => {
    fetchCalls.push(String(args[0]));
    return origFetch(...args);
  };
  let instance;
  try {
    instance = await activatePlugin(host, {
      stateDirectory: dir,
      orca: { workspaces: async () => [] },
      dailyRetrospective: {
        reportDirectory,
        timezone: TZ,
        now: NOW,
        buildSnapshot,
      },
    });
    const dueDay = completedDayAt(NOW(), TZ);
    const reportPath = join(reportDirectory, `daily-${dueDay}.md`);
    await handlers.get("check")();
    let report;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        report = await readFile(reportPath, "utf8");
        break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert.ok(report, "the first tick must produce the due-day report");
    assert.match(report, /未向飞书发送/);
    assert.match(report, /# 日复盘/);
    await handlers.get("check")();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const files = (await readdir(reportDirectory)).sort();
    const dailyFiles = files.filter((n) => n.startsWith("daily-"));
    assert.deepEqual(dailyFiles, [`daily-${dueDay}.md`]);
    assert.equal(
      files.filter((n) => n.startsWith("candidates-")).length,
      1,
    );
    assert.equal(builds, 1, "the second tick must skip, not rebuild");
    const marker = JSON.parse(
      await readFile(join(reportDirectory, "run-state.json"), "utf8"),
    );
    assert.equal(marker.lastCompletedDay, dueDay);
    assert.deepEqual(marker.missing, []);
    assert.equal(fetchCalls.length, 0, "no network call may leave the process");
  } finally {
    globalThis.fetch = origFetch;
    await instance?.close();
  }
});
