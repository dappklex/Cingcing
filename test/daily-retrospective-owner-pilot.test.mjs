// 私有日报在真实 owner-pilot 入口形状上的验收：与发布对同一 esbuild 配置
// 打包的 main.mjs 由隔离 loader（临时包目录 + file:// import）加载，合成
// host + 假时钟驱动。裁定钉住：
// 1. 候选未获接纳（candidatePending）时 check 拒绝，日报不启动；
// 2. 接纳后恰一次结算（重复 tick 不重建），跨日回补逐日推进 marker；
// 3. 日报失败被隔离：check 照常返回，业务不受影响，日子不丢（marker 不动，
//    下次 tick 如实补出），错误经 onError 响亮；
// 4. 全程零外发（fetch 金丝雀 0 次），报告本地私有（0700/0600）；
// 5. fallback 形状（不带 dailyRetrospective 选项的打包 activatePlugin）永不
//    构造任务——切换期只有一个执行者结算。
// 打包壳本身的站点钉（hostPid/electron/loader 路径）在生产入口源码里静态钉住。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { fixture } from "./fixtures/plugin-atomic-fixture.mjs";
import { bundleOwnerPair } from "../scripts/release/bundle-owner-pair.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
// The release pair's own bundling: same target, format and banner as
// scripts/release/bundle-owner-pair.mjs, so the packaged main.mjs is reached
// exactly as the staged candidate reaches it.
const release = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: "import { createRequire as _require } from 'node:module';import {fileURLToPath as _path} from 'node:url';import {dirname as _dir} from 'node:path';const require=_require(import.meta.url),__filename=_path(import.meta.url),__dirname=_dir(__filename);",
  },
};

async function packageEntry(stage) {
  const out = join(stage, "package");
  await mkdir(out);
  const entry = join(out, "main.mjs");
  await build({
    ...release,
    outfile: entry,
    stdin: {
      resolveDir: root,
      contents: `
      export { activatePlugin, createAtomicPlugin, createIsolatedFeishuAdapter } from "./src/main.mjs";
      export { createOwnerDomainResolver } from "./src/plugin-owner-domain.mjs";
      export { createCredentialBootstrapIssuer } from "./src/credential-bootstrap.mjs";
    `,
    },
  });
  return pathToFileURL(entry).href;
}

async function eventually(fn, label, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await fn();
    if (result) return result;
    assert.ok(Date.now() < end, "waiting for " + label);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const warmupRaw = {
  event_id: "warmup-event",
  sender: { sender_type: "user", sender_id: { open_id: "FAKE-OWNER" } },
  message: {
    message_id: "warmup-message", chat_id: "FAKE-ORIGINAL", chat_type: "p2p",
    message_type: "text", content: '{"text":"synthetic during maintenance"}',
  },
};

const syntheticEvent = (at) => ({
  chain: "B",
  type: "send-attempt",
  // 别名围栏：事件里的项目只能是 project-<n> 伪名（真 id 不进快照）。
  project: "project-1",
  environment: "production",
  version: "proof",
  at,
  tier: "T2",
  dedupKey: "proof:s1",
});

test("the packaged owner-pilot entry settles private days only after admission, exactly once across days, failures isolated, zero egress", async (t) => {
  const stage = await realpath(await mkdtemp(join(tmpdir(), "dr-owner-pilot-")));
  const bundle = await import(await packageEntry(stage));
  const canary = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (...args) => {
    canary.push(String(args[0]));
    return origFetch(...args);
  };
  let clock = Date.parse("2026-12-02T01:00:00Z");
  let builds = 0;
  let failNextBuild = false;
  const buildErrors = [];
  const buildSnapshot = async (args) => {
    builds += 1;
    if (failNextBuild) {
      failNextBuild = false;
      throw Object.assign(Error("synthetic snapshot failure"), { code: "dr_proof_boom" });
    }
    return {
      // 合成快照与真实 buildLiveSnapshot 一样自带时区（生产里同源 store 设置；
      // composePlugin 强制 job 时区为 store 设置 ?? "UTC"，两边一致）。
      timezone: "UTC",
      capturedAt: new Date(clock).toISOString(),
      sources: [{ path: "synthetic-owner-pilot", environment: "production", version: "proof" }],
      declared: {},
      improvements: [],
      retests: [],
      recurrences: [],
      coverageGaps: [],
      events: [syntheticEvent(Date.parse("2026-12-01T10:00:00Z"))],
      ...args,
    };
  };
  const gate = new Int32Array(new SharedArrayBuffer(64));
  const f = await fixture(t, {
    composition: bundle,
    wsFixture: () => ({ gate: gate.buffer, rawSteps: [warmupRaw, warmupRaw], countEventResponses: true }),
  });
  const store = await f.seed();
  let confirmed = false;
  f.config.confirmCandidateAdmission = (state, live) => {
    if (!confirmed) throw Error("candidate_identity_changed");
    assert.equal(live.projects[0].componentHealth.transport.state, "connected");
    assert.equal(state.projects[0].connectionStatus, "connected");
  };
  const plugin = bundle.createAtomicPlugin(f.host, f.config, {
    orca: {
      async workspaces() {
        return [];
      },
      async send() {
        return { status: "turn_started" };
      },
    },
    native: null,
    dailyRetrospective: {
      now: () => clock,
      buildSnapshot,
      onError: (error) => buildErrors.push(error),
    },
  });
  f.handle = plugin;
  const instance = await plugin.ready;
  await instance.recovery;
  const reportDirectory = join(f.base, "cingcing-retrospective");
  const markerPath = join(reportDirectory, "run-state.json");
  const marker = async () => JSON.parse(await readFile(markerPath, "utf8"));
  try {
    // 1. 未获接纳：check 拒绝，日报零启动。
    assert.equal((await f.handlers.get("snapshot")()).candidateAdmission.state, "pending");
    await assert.rejects(f.handlers.get("check")(), /candidate_admission_pending/);
    await assert.equal(builds, 0);
    await assert.rejects(stat(reportDirectory), (e) => e.code === "ENOENT");

    // 放行业务接纳（与生产 admit-candidate 面板同一入口）。
    for (const index of [1, 2]) {
      Atomics.store(gate, 0, index);
      Atomics.notify(gate, 0);
      await eventually(
        () => Atomics.load(gate, 4) >= index && Atomics.load(gate, 9) >= index,
        "the isolated worker acknowledged the ingress",
        20000,
      );
    }
    confirmed = true;
    await f.handlers.get("admit-candidate")();
    assert.equal((await f.handlers.get("snapshot")()).candidateAdmission.state, "open");

    // 2. 接纳后首次 check：恰一次结算，报告私有、零外发。
    let buildsBefore = builds;
    await f.handlers.get("check")();
    const firstReport = join(reportDirectory, "daily-2026-12-01.md");
    const report = await eventually(
      () => readFile(firstReport, "utf8").catch(() => null),
      "the due-day report",
    );
    assert.match(report, /# 日复盘/);
    assert.match(report, /未向飞书发送/);
    assert.equal(builds - buildsBefore, 1);
    let m = await eventually(
      () => readFile(markerPath, "utf8").then(JSON.parse).catch(() => null),
      "the marker",
    );
    assert.equal(m.version, 2);
    assert.equal(m.lastCompletedDay, "2026-12-01");
    assert.deepEqual(m.missing, []);
    assert.equal((await stat(reportDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(firstReport)).mode & 0o777, 0o600);
    assert.equal((await stat(markerPath)).mode & 0o777, 0o600);

    // 重复 tick：不重建（exactly-once）。
    await f.handlers.get("check")();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(builds - buildsBefore, 1);
    assert.equal((await readdir(reportDirectory)).filter((n) => n.startsWith("daily-")).length, 1);

    // 3. 跨午夜两天：逐日回补（每天各自构快照，gap 盖戳随日），marker 逐日
    //    推进，不静默跨过。
    clock = Date.parse("2026-12-04T01:00:00Z");
    buildsBefore = builds;
    await f.handlers.get("check")();
    await eventually(
      () =>
        readFile(join(reportDirectory, "daily-2026-12-03.md"), "utf8").catch(() => null),
      "the second backfilled day",
    );
    await eventually(
      () =>
        readFile(join(reportDirectory, "daily-2026-12-02.md"), "utf8").catch(() => null),
      "the first backfilled day",
    );
    assert.equal(builds - buildsBefore, 2);
    // marker 与产物同批次原子落盘，但产物可见与 marker 可见之间有一个小窗，
    // 断言以轮询为准（读一次会撞上未写完的窗口）。
    m = await eventually(
      () =>
        readFile(markerPath, "utf8")
          .then(JSON.parse)
          .then((x) => (x.lastCompletedDay === "2026-12-03" ? x : null))
          .catch(() => null),
      "the cross-day marker",
    );
    assert.deepEqual(m.missing, []);

    // 4. 失败恢复：日报失败被隔离——check 照常返回、业务不受影响；marker
    //    不动（日子不丢也不重复推进），下一次 tick 如实补出该日。
    clock = Date.parse("2026-12-05T01:00:00Z");
    failNextBuild = true;
    buildsBefore = builds;
    const checked = await f.handlers.get("check")();
    assert.equal(checked.ok, true);
    await eventually(() => builds > buildsBefore, "the failed run observed");
    assert.equal(buildErrors.some((e) => e?.code === "dr_proof_boom"), true);
    assert.equal((await readdir(reportDirectory)).some((n) => n === "daily-2026-12-04.md"), false);
    assert.equal((await marker()).lastCompletedDay, "2026-12-03");
    await f.handlers.get("check")();
    await eventually(
      () => readFile(join(reportDirectory, "daily-2026-12-04.md"), "utf8").catch(() => null),
      "the healed day",
    );
    assert.equal(builds - buildsBefore, 2);
    await eventually(
      () =>
        readFile(markerPath, "utf8")
          .then(JSON.parse)
          .then((x) => x.lastCompletedDay === "2026-12-04")
          .catch(() => false),
      "the healed marker",
    );
    assert.equal((await marker()).lastCompletedDay, "2026-12-04");

    // 5. 停止：close 后 marker 一致，无临时残留（不丢日、不重复推进）。
    await plugin.close();
    const files = (await readdir(reportDirectory)).sort();
    assert.ok(files.every((n) => !n.includes(".tmp")), JSON.stringify(files));
    assert.equal(
      files.filter((n) => n.startsWith("daily-")).length,
      4,
      JSON.stringify(files),
    );
    assert.equal((await marker()).lastCompletedDay, "2026-12-04");
    assert.equal(canary.length, 0, JSON.stringify(canary));
    f.handle = null; // already closed above; the fixture cleanup must not close twice
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("the packaged fallback shape (activatePlugin without the option) never constructs the job", async (t) => {
  const stage = await realpath(await mkdtemp(join(tmpdir(), "dr-owner-fallback-")));
  const bundle = await import(await packageEntry(stage));
  const f = await fixture(t, { composition: bundle });
  const reportDirectory = join(f.base, "cingcing-retrospective");
  const instance = await bundle.activatePlugin(f.host, {
    stateDirectory: f.domain.actualRoot,
    orca: { workspaces: async () => [] },
    native: null,
  });
  t.after(() => instance.close());
  await f.handlers.get("check")();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await f.handlers.get("check")();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await assert.rejects(stat(reportDirectory), (e) => e.code === "ENOENT");
});

test("the released entries pin the writer ruling: candidate opts in, fallback never does, and the pair still bundles", async (t) => {
  const entrySrc = await readFile(
    new URL("../scripts/release/owner-pilot-entry.mjs", import.meta.url),
    "utf8",
  );
  const fallbackSrc = await readFile(
    new URL("../scripts/release/owner-pilot-fallback.mjs", import.meta.url),
    "utf8",
  );
  assert.equal(
    entrySrc.split("}, { dailyRetrospective: true });").length - 1,
    1,
    "the candidate entry opts in exactly once",
  );
  assert.match(entrySrc, /写者身份裁定/);
  assert.doesNotMatch(fallbackSrc, /dailyRetrospective/);
  // The released pair still bundles from the changed entries.
  const stage = await realpath(await mkdtemp(join(tmpdir(), "dr-owner-pair-")));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const candidate = join(stage, "candidate"),
    fallback = join(stage, "rollback");
  await mkdir(candidate);
  await mkdir(fallback);
  await bundleOwnerPair(root, { candidate, fallback });
  const candidateBundle = await readFile(join(candidate, "main.mjs"), "utf8");
  const fallbackBundle = await readFile(join(fallback, "main.mjs"), "utf8");
  assert.match(candidateBundle, /dailyRetrospective: true/);
  assert.doesNotMatch(fallbackBundle, /dailyRetrospective: true/);
});
