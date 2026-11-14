// MANUAL synthetic experiment only: no production imports, codecs or image data.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, chmod, readFile, writeFile, rm } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
const B = 268435456,
  MAX = 65536,
  WALL = 5000;
const compiler =
  "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang";
const sources = [
  "native-image-arena.h",
  "native-image-arena.c",
  "native-image-arena-probe.c",
].map((n) => fileURLToPath(new URL("./fixtures/" + n, import.meta.url)));
const codes = Object.freeze([
  "ARENA_OK",
  "ARENA_UNAVAILABLE",
  "ARENA_INVALID_SIZE",
  "ARENA_BAD_ALIGNMENT",
  "ARENA_SIZE_OVERFLOW",
  "ARENA_EXHAUSTED",
  "ARENA_SEALED",
  "ARENA_CORRUPT",
  "ARENA_LEAK",
  "ARENA_CLEANUP_UNCONFIRMED",
  "ARENA_INJECTED_FAILURE",
]);
const bases = [
  ["exact-fit", 1, 0],
  ["exact-plus-one", 2, 5],
  ["alignment", 7, 3],
  ["overflow-zero", 0, 4],
  ["fragmentation", 6, 5],
  ["realloc-peak", 3, 5],
  ["realloc-success", 3, 2],
  ["calloc-reuse", 5, 0],
  ["invalid-free-interior", 1, 7],
  ["invalid-free-foreign", 1, 7],
  ["invalid-free-double", 1, 7],
  ["leak-close", 1, 8],
  ["io-transcript", 8, 0],
  ["map-refused", 0, 1],
  ["unmap-refused", 0, 9],
  ["late-child", 1, "WALL_TIMEOUT"],
  ["oversize-output", 1, "OUTPUT_LIMIT"],
  ["invalid-frame", 0, "INVALID_FRAME"],
];
const catalog = bases.map(([name, k, c], i) => ({
  name,
  k,
  mode: i + 1,
  variant:
    name === "map-refused" ? "map" : name === "unmap-refused" ? "unmap" : "0",
  expected: typeof c === "number" ? codes[c] : c,
}));
for (let i = 0; i < bases.length; i++)
  for (let n = 1; n <= bases[i][1]; n++)
    catalog.push({
      name: `fault:${bases[i][0]}:${n}`,
      mode: i + 1,
      k: n,
      variant: String(n),
      expected: "ARENA_INJECTED_FAILURE",
    });
export const ARENA_CASES = Object.freeze(
  catalog.map((c, i) => Object.freeze({ ...c, id: i + 1 })),
);
const lengths = new Map([
    [1, 7],
    [2, 8],
    [3, 2],
    [4, 4],
    [5, 3],
    [6, 1],
  ]),
  owned = new Set(),
  retained = new Set(),
  experiments = new WeakMap();
const error = (code) =>
  Object.assign(new Error("Native arena experiment unavailable"), { code });
const digest = (buffer) => createHash("sha256").update(buffer).digest("hex");
export function parseArenaFrame(line, caseId) {
  try {
    if (typeof line !== "string" || Buffer.byteLength(line) > 512)
      throw Error();
    const f = JSON.parse(line);
    if (
      !f ||
      Object.keys(f).length !== 4 ||
      !["v", "caseId", "event", "values"].every((k) => Object.hasOwn(f, k)) ||
      f.v !== 1 ||
      f.caseId !== caseId ||
      !lengths.has(f.event) ||
      !Array.isArray(f.values) ||
      f.values.length !== lengths.get(f.event) ||
      !f.values.every(Number.isSafeInteger)
    )
      throw Error();
    const v = f.values;
    if (
      f.event === 1 &&
      (!(v[0] >= 1 && v[0] <= 8) ||
        v[1] < 0 ||
        v[1] > 64 ||
        !codes[v[2]] ||
        v[3] < -1 ||
        v[3] > B ||
        v.slice(4).some((n) => n < 0 || n > B))
    )
      throw Error();
    if (
      f.event === 2 &&
      (v.some((n) => n < 0) ||
        v[0] !== B ||
        128 + v[3] + v[4] !== B ||
        v[2] > v[3] ||
        v[1] > (B - 128) / 128 ||
        v[1] * 128 > v[3] ||
        v[2] < v[1] ||
        v[2] + v[1] * 64 > v[3] ||
        (v[1] === 0) !== (v[3] === 0) ||
        v[3] % 64 ||
        v[4] % 64 ||
        v[5] % 64 ||
        v[5] < v[3] ||
        v[5] > B - 128 ||
        v[6] > 64 ||
        v[7] > v[6])
    )
      throw Error();
    if (f.event === 3 && (!(v[0] >= 1 && v[0] <= 12) || ![0, 1].includes(v[1])))
      throw Error();
    if (
      f.event === 4 &&
      (!codes[v[0]] || !codes[v[3]] || v[1] < 0 || v[2] < 0 || v[2] > B)
    )
      throw Error();
    if (
      f.event === 5 &&
      (!codes[v[0]] ||
        v[1] < 0 ||
        v[1] > 65537 ||
        v[2] < 0 ||
        v[2] > 0xffffffff)
    )
      throw Error();
    if (f.event === 6 && v[0] !== 1) throw Error();
    return f;
  } catch {
    throw error("INVALID_FRAME");
  }
}
function latch(channels) {
  const seen = new Set();
  return Object.freeze({
    observe: (e) => seen.add(e),
    ready: () =>
      seen.has("exit") &&
      seen.has("process") &&
      channels.every((k) => seen.has(k)),
  });
}
// Pure test model only; real receipts are driven by captured spawn/stream events.
export function createArenaExitLatch() {
  return latch(["stdout", "stderr", "input3", "output4"]);
}
async function fileHash(path, limit = 16 * 1024 * 1024) {
  const h = createHash("sha256");
  let n = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 65536 })) {
    n += chunk.length;
    if (n > limit) throw error("ARTIFACT_SIZE");
    h.update(chunk);
  }
  return h.digest("hex");
}
async function capture(
  command,
  args,
  { native = false, entry, directory, label, inputBytes = 0 } = {},
) {
  if (owned.size) throw error("CHILD_BUSY");
  const channels = native
      ? ["stdout", "stderr", "input3", "output4"]
      : ["stdout", "stderr"],
    proof = latch(channels),
    started = performance.now(),
    deadline = started + WALL;
  const record = { child: null };
  owned.add(record);
  const streams = Object.fromEntries(
    channels
      .filter((k) => k !== "input3")
      .map((k) => [k, { buffer: Buffer.alloc(MAX), used: 0, count: 0 }]),
  );
  const closed = {
    stdout: false,
    stderr: false,
    input3: !native,
    output4: !native,
  };
  let complete,
    refuseUnconfirmed,
    endedAt = 0,
    exitObserved = false,
    processClosed = false,
    exitCode = null,
    signal = null,
    status = null,
    killRequested = false,
    deadlineExpired = false,
    timer,
    parseBuffer = "",
    frames = [],
    finalSeen = false,
    inputError = false;
  const finished = new Promise((r, reject) => {
    complete = r;
    refuseUnconfirmed = reject;
  });
  const check = () => {
    if (proof.ready()) {
      endedAt = performance.now();
      clearTimeout(timer);
      owned.delete(record);
      complete();
    }
  };
  const fence = (code) => {
    status ??= code;
    if (code === "WALL_TIMEOUT") deadlineExpired = true;
    if (record.child?.pid && !exitObserved && !killRequested) {
      killRequested = true;
      try {
        record.child.kill("SIGKILL");
      } catch {}
    }
  };
  const deadlineCheck = () => {
    if (performance.now() >= deadline) {
      fence("WALL_TIMEOUT");
      return false;
    }
    return !status;
  };
  const data = (name, chunk) => {
    const s = streams[name];
    s.count = Math.min(MAX + 1, s.count + chunk.length);
    const keep = Math.min(chunk.length, MAX - s.used);
    chunk.copy(s.buffer, s.used, 0, keep);
    s.used += keep;
    if (s.count > MAX) {
      fence("OUTPUT_LIMIT");
      return;
    }
    if (!deadlineCheck() || !native || name === "output4") return;
    if (name === "stderr") {
      fence("INVALID_FRAME");
      return;
    }
    parseBuffer += chunk.toString("utf8");
    try {
      let end;
      while ((end = parseBuffer.indexOf("\n")) >= 0) {
        if (finalSeen || frames.length >= 64) throw Error();
        const line = parseBuffer.slice(0, end);
        parseBuffer = parseBuffer.slice(end + 1);
        const f = parseArenaFrame(line, entry.id);
        frames.push(f);
        if (f.event === 5) finalSeen = true;
      }
      if (Buffer.byteLength(parseBuffer) > 512) throw Error();
    } catch {
      fence("INVALID_FRAME");
    }
  };
  let child;
  try {
    child = spawn(command, args, {
      shell: false,
      env: {},
      stdio: native
        ? ["ignore", "pipe", "pipe", "pipe", "pipe"]
        : ["ignore", "pipe", "pipe"],
    });
    record.child = child;
  } catch {
    owned.delete(record);
    throw error("SPAWN_FAILED");
  }
  for (const name of channels) {
    const stream =
      name === "stdout"
        ? child.stdout
        : name === "stderr"
          ? child.stderr
          : child.stdio[name === "input3" ? 3 : 4];
    if (name === "input3") {
      stream.on("data", () => fence("INVALID_FRAME"));
      stream.on("error", () => {
        inputError = true;
      });
    } else {
      stream.on("data", (chunk) => data(name, chunk));
      stream.on("error", () => fence("FD_ERROR"));
    }
    stream.on("close", () => {
      closed[name] = true;
      proof.observe(name);
      check();
    });
  }
  child.on("error", () => {
    if (!child.pid) {
      status = "SPAWN_FAILED";
      // Do not manufacture exit evidence from pid absence or an error event.
      // The deadline below reports uncertainty and retains the captured record.
    } else fence("CHILD_FAILED");
    check();
  });
  child.on("exit", (code, sig) => {
    exitObserved = true;
    exitCode = code;
    signal = sig;
    proof.observe("exit");
    check();
  });
  child.on("close", () => {
    processClosed = true;
    proof.observe("process");
    check();
  });
  timer = setTimeout(
    () => {
      fence("WALL_TIMEOUT");
      if (!child.pid && !exitObserved)
        refuseUnconfirmed(error("CLEANUP_UNCONFIRMED"));
    },
    Math.max(0, deadline - performance.now()),
  );
  if (native) {
    const bytes = Buffer.alloc(inputBytes);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i & 255;
    child.stdio[3].end(bytes);
    child.stdio[4].end(); // Half-close only; actual close is separately observed.
  }
  await finished; // Never release on deadline/kill acknowledgment alone.
  if (!status && endedAt >= deadline) {
    status = "WALL_TIMEOUT";
    deadlineExpired = true;
  }
  if (!status && native && (parseBuffer.length || !finalSeen))
    status = "INVALID_FRAME";
  if (!status && exitCode !== 0) status = "CHILD_FAILED";
  const raw = {};
  for (const [name, s] of Object.entries(streams)) {
    raw[name] = s.buffer.subarray(0, s.used);
    await writeFile(join(directory, label + "." + name), raw[name], {
      mode: 0o600,
    });
  }
  return {
    status,
    exitObserved,
    processClosed,
    closed,
    exitCode,
    signal,
    killRequested,
    deadlineExpired,
    wallMs: Math.ceil(endedAt - started),
    frames,
    inputError,
    raw,
    lengths: Object.fromEntries(
      Object.entries(streams).map(([k, s]) => [k, s.used]),
    ),
  };
}
function receipt(entry, result, sourceSha256, binarySha256) {
  const fs = result.frames,
    values = (e) => fs.find((f) => f.event === e)?.values;
  const stat = values(2),
    close = values(4),
    final = values(5);
  const stats = stat
    ? Object.fromEntries(
        [
          "mapped_bytes",
          "live_blocks",
          "live_requested_bytes",
          "live_span_bytes",
          "free_span_bytes",
          "peak_live_span_bytes",
          "allocation_attempts",
          "denied_attempts",
        ].map((k, i) => [k, stat[i]]),
      )
    : null;
  const checks = fs.filter((f) => f.event === 3).map((f) => f.values);
  const output = result.raw.output4 ?? Buffer.alloc(0);
  let checksum = 0;
  for (const byte of output) checksum = (checksum + byte) >>> 0;
  let code = result.status
    ? ["WALL_TIMEOUT", "OUTPUT_LIMIT", "INVALID_FRAME"].includes(result.status)
      ? result.status
      : "CHILD_FAILED"
    : (codes[final?.[0]] ?? "INVALID_FRAME");
  if (!result.status) {
    const emptyMapFailure =
      final?.[0] === 1 && !stat && !close && !fs.some((f) => f.event === 1);
    // close returns only the logical result or an unmap failure. A final
    // receipt cannot contradict that result, even after confirmed child exit.
    const coherentClose =
      close &&
      [0, 7, 8].includes(close[0]) &&
      (close[3] === close[0] || close[3] === 9) &&
      (close[0] !== 0 || close[1] === 0) &&
      (close[0] !== 8 || close[1] > 0) &&
      (close[3] === 0
        ? [0, 2, 3, 4, 5, 7, 10].includes(final?.[0])
        : final?.[0] === close[3]);
    const complete =
      fs.filter((f) => f.event === 5).length === 1 &&
      checks.filter((v) => v[0] === 1 && v[1] === 1).length === 1 &&
      (emptyMapFailure ||
        (stat &&
          close &&
          fs.filter((f) => f.event === 2).length === 1 &&
          fs.filter((f) => f.event === 4).length === 1 &&
          fs.findIndex((f) => f.event === 2) <
            fs.findIndex((f) => f.event === 4) &&
          close[1] === stat[1] &&
          close[2] === stat[2] &&
          coherentClose &&
          (!stat[1] || close[0] === 7 || close[0] === 8)));
    if (!complete) code = "INVALID_FRAME";
    else if (checks.some((v) => v[1] === 0)) code = "CHILD_FAILED";
    else if (close?.[3] === 9) code = codes[9];
    else if (close?.[0] === 7 || close?.[3] === 7) code = codes[7];
    else if (close?.[0] === 8 || close?.[3] === 8) code = codes[8];
    // Every completed transcript declares its actual output, including
    // expected negatives and injected early failures. Only the normal I/O
    // case emits bytes; overflow is already fenced by capture's byte limit.
    const normalIo =
      entry.mode === 13 && entry.variant === "0" && final?.[0] === 0;
    if (
      final?.[1] !== output.length ||
      final?.[2] !== checksum ||
      output.length !== (normalIo ? 32768 : 0) ||
      (normalIo && (checksum !== 4177920 || result.inputError)) ||
      (entry.mode === 17 && entry.variant === "0")
    )
      code = "INVALID_FRAME";
  }
  const resize = fs.find((f) => f.event === 1 && f.values[0] === 2)?.values[2];
  return {
    version: 1,
    case: entry.name,
    prototypeOnly: true,
    scope: "allocator_synthetic_only",
    code,
    stats,
    payloadBytes: entry.mode === 1 ? 268435264 : null,
    logicalCloseCode: close ? codes[close[0]] : null,
    closeCode: close ? codes[close[3]] : null,
    resizeCode:
      [6, 7].includes(entry.mode) && resize !== undefined
        ? codes[resize]
        : null,
    oldDataPreserved: checks.some((c) => c[0] === 3)
      ? checks.filter((c) => c[0] === 3).every((c) => c[1] === 1)
      : null,
    deadlineExpired: result.deadlineExpired,
    killRequested: result.killRequested,
    exitObserved: result.exitObserved,
    exitCode: result.exitCode,
    signal: [
      "SIGKILL",
      "SIGTERM",
      "SIGABRT",
      "SIGBUS",
      "SIGSEGV",
      "SIGXCPU",
    ].includes(result.signal)
      ? result.signal
      : null,
    processClosed: result.processClosed,
    closedFds: result.closed,
    allCapturedFdsClosed: Object.values(result.closed).every(Boolean),
    outputBytes: output.length,
    outputChecksum: entry.mode === 13 && output.length ? checksum : null,
    frameCount: fs.length,
    sourceSha256,
    binarySha256,
  };
}
async function buildArenaExperiment() {
  if (process.platform !== "darwin") throw error("UNSUPPORTED_HOST");
  if (owned.size) throw error("CHILD_BUSY");
  const directory = await mkdtemp("/private/tmp/cingcing-native-arena-");
  await chmod(directory, 0o700);
  const record = {
    directory,
    closed: false,
    busy: false,
    results: [],
    evidence: [],
    binaries: {},
    metadata: null,
  };
  retained.add(record);
  const tool = (command, args, label) =>
    capture(command, args, { directory, label });
  const sdkRun = await tool("/usr/bin/xcrun", ["--show-sdk-path"], "sdk");
  const sdk = sdkRun.raw.stdout.toString("utf8").trim();
  if (
    sdkRun.status ||
    !/^\/Applications\/Xcode\.app\/Contents\/Developer\/Platforms\/MacOSX\.platform\/Developer\/SDKs\/MacOSX(?:[\d.]+)?\.sdk$/.test(
      sdk,
    )
  )
    throw error("SDK_UNAVAILABLE");
  const version = await tool(compiler, ["--version"], "compiler"),
    os = await tool("/usr/bin/sw_vers", ["-productVersion"], "os"),
    build = await tool("/usr/bin/sw_vers", ["-buildVersion"], "build");
  if (version.status || os.status || build.status)
    throw error("TOOL_UNAVAILABLE");
  const fileHashes = {};
  for (const p of sources) fileHashes[basename(p)] = await fileHash(p);
  const sourceSha256 = digest(
    Buffer.from(
      Object.entries(fileHashes)
        .map(([k, v]) => k + "\0" + v)
        .join("\0"),
    ),
  );
  for (const variant of [
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "map",
    "unmap",
  ]) {
    const path = join(directory, "probe-" + variant),
      args = [
        "-std=c11",
        "-O1",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-isysroot",
        sdk,
        "-DARENA_TEST=1",
        "-DARENA_FAIL_ALLOCATION=" + (/^\d$/.test(variant) ? variant : "0"),
        "-DARENA_FAIL_MAP=" + (variant === "map" ? 1 : 0),
        "-DARENA_FAIL_UNMAP=" + (variant === "unmap" ? 1 : 0),
        sources[1],
        sources[2],
        "-o",
        path,
      ];
    const compiled = await tool(compiler, args, "compile-" + variant);
    if (compiled.status) throw error("COMPILE_FAILED");
    await chmod(path, 0o700);
    record.binaries[variant] = { path, sha256: await fileHash(path) };
  }
  const sdkVersion = JSON.parse(
    await readFile(join(sdk, "SDKSettings.json"), "utf8"),
  ).Version;
  record.metadata = {
    os: os.raw.stdout.toString("utf8").trim(),
    build: build.raw.stdout.toString("utf8").trim(),
    arch: process.arch,
    sdkVersion,
    compiler: version.raw.stdout.toString("utf8").split("\n")[0],
    compilerSha256: await fileHash(compiler, 512 * 1024 * 1024),
    sourceSha256,
    fileHashes,
    controllerSha256: await fileHash(fileURLToPath(import.meta.url)),
    binaryHashes: Object.fromEntries(
      Object.entries(record.binaries).map(([k, v]) => [k, v.sha256]),
    ),
    artifactId: basename(directory),
  };
  const experiment = Object.freeze({
    runCase(name) {
      return observed(async () => {
        if (record.closed) throw error("EXPERIMENT_CLOSED");
        if (record.busy || owned.size) throw error("CHILD_BUSY");
        const entry =
          typeof name === "string"
            ? ARENA_CASES.find((c) => c.name === name)
            : null;
        if (!entry) throw error("INVALID_CASE");
        if (record.results.length >= 128) throw error("CASE_LIMIT");
        record.busy = true;
        const binary = record.binaries[entry.variant];
        const result = await capture(
          binary.path,
          [String(entry.mode), String(entry.id)],
          {
            native: true,
            entry,
            directory,
            label: "case-" + record.results.length,
            inputBytes: entry.mode === 13 && entry.variant !== "1" ? 32768 : 0,
          },
        );
        const value = receipt(entry, result, sourceSha256, binary.sha256);
        record.results.push(value);
        record.evidence.push({
          case: entry.name,
          wallMs: result.wallMs,
          streamBytes: result.lengths,
          frames: result.frames,
        });
        record.busy = false;
        return value;
      });
    },
    saveReport() {
      return observed(async () => {
        if (record.busy || owned.size) throw error("CLEANUP_UNCONFIRMED");
        const report = {
          prototypeOnly: true,
          productionQualified: false,
          metadata: record.metadata,
          receipts: record.results,
          evidence: record.evidence,
        };
        const bytes = Buffer.from(JSON.stringify(report, null, 2));
        if (bytes.length > 1024 * 1024) throw error("ARTIFACT_SIZE");
        await writeFile(join(directory, "receipt.json"), bytes, {
          mode: 0o600,
        });
      });
    },
    cleanup() {
      return observed(async () => {
        if (record.busy || owned.size) throw error("CLEANUP_UNCONFIRMED");
        record.closed = true;
        await rm(directory, { recursive: true, force: true });
        retained.delete(record);
      });
    },
  });
  experiments.set(experiment, record);
  return experiment;
}
// Keep discarded failures observed without converting rejection into success.
function observed(operation) {
  const result = operation();
  void result.catch(() => {});
  return result;
}
export function createArenaExperiment() {
  return observed(buildArenaExperiment);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    process.stdout.write('{"code":"INVALID_INVOCATION"}\n');
    process.exitCode = 64;
  } else
    try {
      const h = await createArenaExperiment();
      for (const c of ARENA_CASES) await h.runCase(c.name);
      await h.saveReport();
      const r = experiments.get(h);
      const matched = r.results.every(
        (x) =>
          x.code === ARENA_CASES.find((c) => c.name === x.case).expected &&
          x.exitObserved &&
          x.processClosed &&
          x.allCapturedFdsClosed,
      );
      process.stdout.write(
        JSON.stringify(
          {
            prototypeOnly: true,
            productionQualified: false,
            checksMatched: matched,
            metadata: r.metadata,
            receipts: r.results,
            evidence: r.evidence,
          },
          null,
          2,
        ) + "\n",
      );
      if (!matched) process.exitCode = 1;
    } catch (e) {
      process.stdout.write(
        JSON.stringify({
          prototypeOnly: true,
          productionQualified: false,
          code: [
            "UNSUPPORTED_HOST",
            "SDK_UNAVAILABLE",
            "COMPILE_FAILED",
            "CLEANUP_UNCONFIRMED",
          ].includes(e?.code)
            ? e.code
            : "EXPERIMENT_UNAVAILABLE",
        }) + "\n",
      );
      process.exitCode = 1;
    }
}
