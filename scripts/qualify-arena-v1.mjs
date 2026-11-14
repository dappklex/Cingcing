// MANUAL synthetic only. No production imports, codecs, images or external options.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, chmod, readFile, writeFile, rm } from "node:fs/promises";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
const B = 268435456,
  MAX = 65536,
  WALL = 5000;
const compiler =
  "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang";
const arenaCodes = [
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
];
const statNames = [
  "mapped_bytes",
  "live_blocks",
  "live_requested_bytes",
  "live_span_bytes",
  "free_span_bytes",
  "peak_live_span_bytes",
  "allocation_attempts",
  "denied_attempts",
];
const catalog = [
  ["attempt-65", 0, 1, 2],
  ["attempt-4096-4097", 5, 2, 3],
  ["live-1024-1025", 5, 2, 7],
  ["free-one-live-retry", 5, 3, 10],
  ["live-grow-denial-retry", 5, 3, 11],
  ["invalid-no-attempt", 2, 5, 7],
  ["exhausted-shrink-free", 5, 7, 14],
  ["exact-payload", 0, 1, 3],
  ["payload-plus-one", 5, 1, 2],
  ["calloc-zero-and-clear", 2, 3, 6],
  ["null-contract", 2, 3, 6],
  ["alignment", 3, 3, 19],
  ["fragment-coalesce", 5, 2, 13],
  ["unsplittable-tail", 5, 2, 4],
  ["realloc-success-peak", 0, 1, 5],
  ["realloc-old-new-limit", 5, 1, 4],
  ["realloc-invalid-preserves", 2, 5, 9],
  ["wrong-pointer-poison", 7, 1, 4],
  ["interior-pointer-poison", 7, 1, 4],
  ["double-free-poison", 7, 1, 5],
  ["logical-leak", 8, 0, 2],
  ["map-refused", 1, 0, 1],
  ["unmap-refused", 9, 0, 4],
  ["allocation-first-refused", 10, 1, 2],
  ["allocation-last-refused", 10, 3, 4],
  ["realloc-new-refused", 10, 1, 4],
];
// Literal fixed-probe return contracts, not inferred from received checks/codes.
// Live cases start with a known-healthy snapshot marker. Null-contract's final
// milestone is arena_open(NULL)==UNAVAILABLE, not the healthy stats return.
const milestoneCodes = Object.freeze(
  [
    [0], // 1 batch65
    [0, 5], // 2 batch4096; budget denial
    [0, 5], // 3 live snapshot; live denial
    [0, 5, 0], // 4 snapshot; denial; allocation after free
    [0, 5, 0], // 5 snapshot; denied grow; grow after free
    [2, 2, 4, 4, 4], // 6 zero count/size; multiply/round/header overflow
    [0, 5, 2, 4, 2, 4, 5], // 7 fill; grow; invalid alloc/resize; post-free budget
    [0], // 8 exact allocation
    [5], // 9 byte-cap denial
    [2, 2, 0], // 10 invalid calloc; valid zeroed allocation
    [2, 2, 1], // 11 null out alloc/calloc; open(NULL), not stats(OK)
    [3, 3, 3], // 12 unsupported alignments
    [5, 0], // 13 fragmented denial; allocation after coalescing
    [0, 5], // 14 charged unsplittable tail; second allocation denial
    [0], // 15 successful grow
    [5], // 16 old+new charged-byte denial
    [2, 4, 3, 2, 0], // 17 invalid resize calls; realloc(NULL) allocation
    [7],
    [7],
    [7], // 18-20 allocation after pointer poison
    [],
    [],
    [], // 21-23 close/map/unmap controls have no milestones
    [10], // 24 first-allocation injection
    [0, 10, 5], // 25 batch4095; injected4096; budget4097
    [10], // 26 new-block realloc injection
  ].map((codes) => Object.freeze(codes)),
);
export const ARENA_V1_CASES = Object.freeze(
  catalog.map(([name, code, milestones, checks], i) =>
    Object.freeze({
      id: i + 1,
      name,
      expected: arenaCodes[code],
      milestones,
      checks,
    }),
  ),
);
const sources = [
  fileURLToPath(new URL("../native/image/arena-v1.h", import.meta.url)),
  fileURLToPath(new URL("../native/image/arena-v1.c", import.meta.url)),
  fileURLToPath(new URL("./fixtures/arena-v1-probe.c", import.meta.url)),
];
const legacySources = ["native-image-arena.h", "native-image-arena.c"].map(
  (x) => fileURLToPath(new URL("./fixtures/" + x, import.meta.url)),
);
const legacyPins = [
  "a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0",
  "28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112",
];
// Private literal source manifest: no public selector or mutation path.
const trustedHashes = new Map([
  [
    "arena-v1.h",
    "6acc8ef5d38f3d31dedb33c4db52b3c1c601bdc2768d8a47b46dc22a6622cb3d",
  ],
  [
    "arena-v1.c",
    "29ef20c0036a34afbddead4eb60102e62dff87c4d7255ad2efedd755e2f71d36",
  ],
  [
    "arena-v1-probe.c",
    "f5f99f32080a4f050ead7065d98338f152cb0844790d0dff6968c22f60a310a4",
  ],
]);
const owned = new Set(),
  retained = new Set();
let active = false;
const fixedErrors = new WeakSet();
const error = (code) => {
  const e = Object.assign(new Error("Arena v1 qualification unavailable"), {
    code,
  });
  fixedErrors.add(e);
  return e;
};
const digest = (x) => createHash("sha256").update(x).digest("hex");
async function fileHash(path, limit = 2 * 1024 * 1024) {
  const h = createHash("sha256");
  let n = 0;
  for await (const b of createReadStream(path)) {
    n += b.length;
    if (n > limit) throw error("ARTIFACT_LIMIT");
    h.update(b);
  }
  return h.digest("hex");
}
function latch(channels) {
  const seen = new Set();
  return Object.freeze({
    observe: (e) => seen.add(e),
    ready: () => ["exit", "process", ...channels].every((x) => seen.has(x)),
  });
}
function validStats(v) {
  return (
    v.length === 8 &&
    v.every((x) => Number.isSafeInteger(x) && x >= 0) &&
    v[0] === B &&
    128 + v[3] + v[4] === B &&
    v[1] <= 1024 &&
    v[2] >= v[1] &&
    v[2] + 64 * v[1] <= v[3] &&
    v[1] * 128 <= v[3] &&
    (v[1] === 0) === (v[3] === 0) &&
    !(v[3] % 64) &&
    !(v[4] % 64) &&
    !(v[5] % 64) &&
    v[5] >= v[3] &&
    v[5] <= B - 128 &&
    v[6] <= 4096 &&
    v[7] <= v[6]
  );
}
function parseFrame(line, caseId) {
  try {
    if (typeof line !== "string" || Buffer.byteLength(line) > 512)
      throw Error();
    const f = JSON.parse(line),
      lengths = [0, 10, 2, 8, 2, 4];
    if (
      !f ||
      Object.keys(f).length !== 4 ||
      !["v", "caseId", "event", "values"].every((k) => Object.hasOwn(f, k)) ||
      f.v !== 1 ||
      f.caseId !== caseId ||
      !Number.isInteger(f.event) ||
      f.event < 1 ||
      f.event > 5 ||
      !Array.isArray(f.values) ||
      f.values.length !== lengths[f.event] ||
      !f.values.every((x) => Number.isSafeInteger(x) && x >= 0)
    )
      throw Error();
    const v = f.values;
    if (
      f.event === 1 &&
      (!(v[0] >= 1 && v[0] <= 16) ||
        !arenaCodes[v[1]] ||
        !validStats(v.slice(2)))
    )
      throw Error();
    if (f.event === 2 && (!(v[0] >= 1 && v[0] <= 31) || v[1] > 1))
      throw Error();
    if (f.event === 3 && !validStats(v)) throw Error();
    if (
      f.event === 4 &&
      (![0, 7, 8].includes(v[0]) || !(v[1] === v[0] || v[1] === 9))
    )
      throw Error();
    if (
      f.event === 5 &&
      (!arenaCodes[v[0]] || v[1] > 1 || v[2] > 65537 || v[3] > 0xffffffff)
    )
      throw Error();
    return f;
  } catch {
    throw error("INVALID_FRAME");
  }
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
    settlementTimer,
    rejected = false,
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
      clearTimeout(settlementTimer);
      if (!rejected) {
        owned.delete(record);
        complete();
      }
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
        const f = parseFrame(line, entry.id);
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
      settlementTimer = setTimeout(() => {
        if (!proof.ready()) {
          rejected = true;
          refuseUnconfirmed(error("CLEANUP_UNCONFIRMED"));
        }
      }, 1000); // Reports uncertainty only; never releases or extends work permission.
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
function receipt(entry, r, sourceHashes, binaryHash) {
  const fs = r.frames,
    one = (e) => fs.find((f) => f.event === e)?.values;
  const stats = one(3),
    close = one(4),
    end = one(5);
  const physical =
    r.exitObserved &&
    r.processClosed &&
    ["stdout", "stderr", "input3", "output4"].every(
      (k) => r.closed[k] === true,
    );
  const sequence = [
    ...Array(entry.milestones).fill(1),
    ...Array(entry.checks).fill(2),
    ...(entry.id === 22 ? [] : [3, 4]),
    5,
  ];
  let valid =
    fs.length === sequence.length &&
    fs.every((f, i) => f.event === sequence[i]);
  let mi = 0,
    ci = 0,
    prior = null;
  for (const f of fs) {
    if (f.event === 1) {
      valid &&=
        f.values[0] === ++mi &&
        f.values[1] === milestoneCodes[entry.id - 1][mi - 1];
      const s = f.values.slice(2);
      if (prior)
        valid &&= s[5] >= prior[5] && s[6] >= prior[6] && s[7] >= prior[7];
      prior = s;
    } else if (f.event === 2) valid &&= f.values[0] === ++ci;
  }
  if (stats && prior)
    valid &&=
      stats[5] >= prior[5] && stats[6] >= prior[6] && stats[7] >= prior[7];
  const expectedLogical = [18, 19, 20].includes(entry.id)
    ? 7
    : entry.id === 21
      ? 8
      : 0;
  const expectedClose = entry.id === 23 ? 9 : expectedLogical;
  if (entry.id !== 22)
    valid &&=
      !!stats &&
      !!close &&
      close[0] === expectedLogical &&
      close[1] === expectedClose &&
      (close[0] !== 0 || stats[1] === 0) &&
      (close[0] !== 8 || stats[1] > 0) &&
      (end?.[0] !== 0 || (close[0] === 0 && close[1] === 0)) &&
      (close[1] !== 9 || end?.[0] !== 0);
  else valid &&= !stats && !close;
  const bytes = r.raw.output4 ?? Buffer.alloc(0);
  let sum = 0;
  for (const b of bytes) sum = (sum + b) >>> 0;
  valid &&=
    !!end && bytes.length === 0 && end[2] === bytes.length && end[3] === sum;
  const checksPass =
    !!end?.[1] &&
    fs.filter((f) => f.event === 2).every((f) => f.values[1] === 1);
  let code = r.status
    ? ["WALL_TIMEOUT", "OUTPUT_LIMIT", "INVALID_FRAME"].includes(r.status)
      ? r.status
      : "CHILD_FAILED"
    : !valid
      ? "INVALID_FRAME"
      : !checksPass
        ? "CHECK_FAILED"
        : arenaCodes[end[0]];
  if (!physical) code = "CLEANUP_UNCONFIRMED";
  const matched =
    physical && !r.status && valid && checksPass && code === entry.expected;
  return freezeJson({
    version: 1,
    scope: "shared_arena_v1_synthetic_only",
    prototypeOnly: true,
    case: entry.name,
    code,
    bodyCode: end ? arenaCodes[end[0]] : null,
    checksMatched: !!matched,
    stats: stats
      ? Object.fromEntries(statNames.map((k, i) => [k, stats[i]]))
      : null,
    logicalCloseCode: close ? arenaCodes[close[0]] : null,
    closeCode: close ? arenaCodes[close[1]] : null,
    exitObserved: r.exitObserved,
    processClosed: r.processClosed,
    closedFds: { ...r.closed },
    allCapturedFdsClosed: physical,
    deadlineExpired: r.deadlineExpired,
    killRequested: r.killRequested,
    exitCode: r.exitCode,
    signal: ["SIGKILL", "SIGTERM"].includes(r.signal) ? r.signal : null,
    outputBytes: bytes.length,
    sourceHashes,
    binaryHash,
    codecQualified: false,
    baselineQualified: false,
  });
}
function freezeJson(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}
function observed(fn) {
  let initial;
  try {
    initial = Promise.resolve(fn());
  } catch (e) {
    initial = Promise.reject(e);
  }
  const p = initial.catch((e) => {
    throw fixedErrors.has(e) ? e : error("CAPABILITY_UNAVAILABLE");
  });
  void p.catch(() => {});
  return p;
}
async function cleanupArtifacts(record) {
  if (record.busy || owned.size) throw error("CLEANUP_UNCONFIRMED");
  if (record.closed) {
    if (!record.cleanupDone) throw error("CLEANUP_UNCONFIRMED");
    return;
  }
  record.closed = true;
  try {
    await rm(record.directory, { recursive: true, force: true });
  } catch {
    throw error("CLEANUP_UNCONFIRMED");
  }
  record.cleanupDone = true;
  retained.delete(record);
  active = false;
}
async function build() {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw error("CAPABILITY_UNAVAILABLE");
  if (active || owned.size) throw error("CHILD_BUSY");
  active = true;
  let record;
  // Keep one original per-build manifest across awaited discovery/compilation.
  // Fingerprint checks are not an atomic snapshot or proof against ABA edits.
  const expectedHashes = new Map(trustedHashes);
  try {
    for (let i = 0; i < 2; i++)
      if ((await fileHash(legacySources[i])) !== legacyPins[i])
        throw error("SOURCE_MISMATCH");
    for (const p of sources)
      if ((await fileHash(p)) !== expectedHashes.get(basename(p)))
        throw error("SOURCE_MISMATCH");
    const directory = await mkdtemp("/private/tmp/cingcing-arena-v1-");
    record = {
      busy: false,
      closed: false,
      cleanupDone: false,
      admissions: 0,
      rows: [],
      evidence: [],
      binaries: {},
      tools: [],
      directory,
      metadata: null,
    };
    retained.add(record);
    await chmod(directory, 0o700);
    const tool = async (command, args, label) => {
      const r = await capture(command, args, { directory, label });
      record.tools.push(
        freezeJson({
          label,
          status: r.status,
          exitObserved: r.exitObserved,
          processClosed: r.processClosed,
          exitCode: r.exitCode,
          signal: r.signal,
          closedFds: { stdout: r.closed.stdout, stderr: r.closed.stderr },
          allCapturedFdsClosed: r.closed.stdout && r.closed.stderr,
          wallMs: r.wallMs,
        }),
      );
      return r;
    };
    const sdkRun = await tool("/usr/bin/xcrun", ["--show-sdk-path"], "sdk");
    const sdk = sdkRun.raw.stdout.toString("utf8").trim();
    if (
      sdkRun.status ||
      !/^\/Applications\/Xcode\.app\/Contents\/Developer\/Platforms\/MacOSX\.platform\/Developer\/SDKs\/MacOSX(?:[\d.]+)?\.sdk$/.test(
        sdk,
      )
    )
      throw error("CAPABILITY_UNAVAILABLE");
    const version = await tool(compiler, ["--version"], "compiler"),
      os = await tool("/usr/bin/sw_vers", ["-productVersion"], "os"),
      build = await tool("/usr/bin/sw_vers", ["-buildVersion"], "build");
    if (version.status || os.status || build.status)
      throw error("CAPABILITY_UNAVAILABLE");
    const fileHashes = {};
    for (const p of sources) {
      const actual = await fileHash(p);
      if (actual !== expectedHashes.get(basename(p)))
        throw error("SOURCE_MISMATCH");
      fileHashes[basename(p)] = actual;
    }
    const sourceSha256 = digest(
      Buffer.from(
        Object.entries(fileHashes)
          .map(([k, v]) => k + "\0" + v)
          .join("\0"),
      ),
    );
    for (const entry of ARENA_V1_CASES) {
      const path = join(directory, "probe-" + entry.id),
        args = [
          "-std=c11",
          "-O1",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-isysroot",
          sdk,
          "-I",
          dirname(sources[0]),
          "-DARENA_TEST=1",
          "-DARENA_V1_PROBE_TEST=1",
          "-DARENA_V1_PROBE_CASE=" + entry.id,
          "-DARENA_FAIL_ALLOCATION=" +
            (entry.id === 24
              ? 1
              : entry.id === 25
                ? 4096
                : entry.id === 26
                  ? 2
                  : 0),
          "-DARENA_FAIL_MAP=" + (entry.id === 22 ? 1 : 0),
          "-DARENA_FAIL_UNMAP=" + (entry.id === 23 ? 1 : 0),
          sources[1],
          sources[2],
          "-o",
          path,
        ];
      const c = await tool(compiler, args, "compile-" + entry.id);
      if (c.status) throw error("COMPILE_FAILED");
      await chmod(path, 0o700);
      record.binaries[entry.id] = {
        path,
        sha256: await fileHash(path),
        argvSha256: digest(JSON.stringify(args)),
      };
    }
    for (let i = 0; i < 2; i++)
      if ((await fileHash(legacySources[i])) !== legacyPins[i])
        throw error("SOURCE_MISMATCH");
    for (const p of sources)
      if ((await fileHash(p)) !== expectedHashes.get(basename(p)))
        throw error("SOURCE_MISMATCH");
    const headerHashes = {};
    for (const f of ["limits.h", "sys/mman.h"])
      headerHashes[f] = await fileHash(join(sdk, "usr/include", f));
    record.metadata = freezeJson({
      os: os.raw.stdout.toString("utf8").trim(),
      build: build.raw.stdout.toString("utf8").trim(),
      arch: process.arch,
      node: process.version,
      nodeExecutable: basename(process.execPath),
      testSha256: await fileHash(
        fileURLToPath(new URL("./fixtures/arena-v1.test.mjs", import.meta.url)),
      ),
      toolChildren: record.tools,
      platform: process.platform,
      nodeSha256: await fileHash(process.execPath, 512 * 1024 * 1024),
      units: [sources[1], sources[2]].map((p) => basename(p)),
      include: basename(dirname(sources[0])),
      flags:
        "c11 O1 Wall Wextra Werror ARENA_TEST1 closed case/fault constants",
      sdkVersion: JSON.parse(
        await readFile(join(sdk, "SDKSettings.json"), "utf8"),
      ).Version,
      compiler: version.raw.stdout.toString("utf8").split("\n")[0],
      compilerSha256: await fileHash(compiler, 512 * 1024 * 1024),
      fileHashes,
      sourceSha256,
      headerHashes,
      controllerSha256: await fileHash(fileURLToPath(import.meta.url)),
      buildArgHashes: Object.fromEntries(
        Object.entries(record.binaries).map(([k, v]) => [k, v.argvSha256]),
      ),
      binaryHashes: Object.fromEntries(
        Object.entries(record.binaries).map(([k, v]) => [k, v.sha256]),
      ),
      artifactId: basename(directory),
    });

    const summary = () =>
      Object.freeze({
        version: 1,
        prototypeOnly: true,
        codecQualified: false,
        baselineQualified: false,
        checksMatched:
          record.rows.length === 26 &&
          ARENA_V1_CASES.every((c) =>
            record.rows.some((r) => r.case === c.name && r.checksMatched),
          ),
        metadata: record.metadata,
        receipts: Object.freeze([...record.rows]),
        evidence: Object.freeze([...record.evidence]),
      });
    return Object.freeze({
      runCase(name) {
        return observed(async () => {
          if (record.closed) throw error("EXPERIMENT_CLOSED");
          if (record.busy || owned.size) throw error("CHILD_BUSY");
          const entry =
            typeof name === "string"
              ? ARENA_V1_CASES.find((x) => x.name === name)
              : null;
          if (!entry) throw error("INVALID_CASE");
          if (record.admissions >= 64) throw error("CASE_LIMIT");
          record.admissions++;
          record.busy = true;
          const binary = record.binaries[entry.id];
          const r = await capture(binary.path, [], {
            native: true,
            entry,
            directory,
            label: "case-" + record.rows.length,
            inputBytes: 0,
          });
          const value = receipt(entry, r, fileHashes, binary.sha256);
          record.rows.push(value);
          record.evidence.push(
            freezeJson({
              case: entry.name,
              wallMs: r.wallMs,
              frames: r.frames,
              streamBytes: r.lengths,
            }),
          );
          record.busy = false;
          return value;
        });
      },
      saveReport() {
        return observed(async () => {
          if (record.closed) throw error("EXPERIMENT_CLOSED");
          if (record.busy || owned.size) throw error("CLEANUP_UNCONFIRMED");
          const report = summary(),
            b = Buffer.from(JSON.stringify(report, null, 2));
          if (b.length > 1024 * 1024) throw error("ARTIFACT_LIMIT");
          await writeFile(join(directory, "receipt.json"), b, { mode: 0o600 });
          return report;
        });
      },
      cleanup() {
        return observed(async () => {
          await cleanupArtifacts(record);
        });
      },
    });
  } catch (e) {
    // A build has no caller cleanup handle: retire known artifacts before lease
    // release, or retain both record and lease on any physical/deletion doubt.
    if (record) await cleanupArtifacts(record);
    else active = false; // No directory/child was acquired before this point.
    throw error(
      [
        "CHILD_BUSY",
        "SOURCE_MISMATCH",
        "COMPILE_FAILED",
        "CLEANUP_UNCONFIRMED",
      ].includes(e?.code)
        ? e.code
        : "CAPABILITY_UNAVAILABLE",
    );
  }
}
export function createArenaV1Qualification() {
  return observed(build);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    process.stdout.write('{"code":"INVALID_INVOCATION"}\n');
    process.exitCode = 64;
  } else
    try {
      const q = await createArenaV1Qualification();
      for (const c of ARENA_V1_CASES) await q.runCase(c.name);
      const report = await q.saveReport();
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      if (!report.checksMatched) process.exitCode = 1;
    } catch (e) {
      process.stdout.write(
        JSON.stringify({
          prototypeOnly: true,
          codecQualified: false,
          baselineQualified: false,
          code: [
            "COMPILE_FAILED",
            "CLEANUP_UNCONFIRMED",
            "SOURCE_MISMATCH",
          ].includes(e?.code)
            ? e.code
            : "CAPABILITY_UNAVAILABLE",
        }) + "\n",
      );
      process.exitCode = 1;
    }
}
