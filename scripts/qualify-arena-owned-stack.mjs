// MANUAL synthetic only. No production imports, codecs, images or external options.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, chmod, readFile, writeFile, rm } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
const B = 268435456,
  S = 8388608,
  MAX = 65536,
  WALL = 5000;
const compiler =
  "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang";
const names = [
  "stack-fixed-array-setjmp",
  "stack-thread-io",
  "stack-lower-guard",
  "stack-upper-guard",
  "stack-late",
  "attr-init-failed",
  "attr-joinable-failed",
  "attr-guardsize-failed",
  "attr-setstack-failed",
  "attr-destroy-failed",
  "thread-create-failed",
  "protect-lower-failed",
  "protect-upper-failed",
  "restore-lower-failed",
  "restore-upper-failed",
  "join-failed",
  "join-unknown",
  "sysconf-invalid",
  "arena-payload-refused",
  "attr-range-mismatch",
  "worker-range-mismatch",
  "arena-unmap-refused",
  "protocol-final-contradiction",
  "output-overflow",
];
const expected = [
  "STACK_OK",
  "STACK_OK",
  "GUARD_FAULT",
  "GUARD_FAULT",
  "WALL_TIMEOUT",
  "ATTR_FAILED",
  "ATTR_FAILED",
  "ATTR_FAILED",
  "ATTR_FAILED",
  "ATTR_FAILED",
  "CREATE_FAILED",
  "PROTECT_FAILED",
  "PROTECT_FAILED",
  "RESTORE_FAILED",
  "RESTORE_FAILED",
  "WALL_TIMEOUT",
  "WALL_TIMEOUT",
  "PAGE_UNSUPPORTED",
  "ARENA_LIMIT",
  "RANGE_MISMATCH",
  "RANGE_MISMATCH",
  "ARENA_CLEANUP_UNCONFIRMED",
  "INVALID_FRAME",
  "OUTPUT_LIMIT",
];
export const STACK_CASES = Object.freeze(
  names.map((name, i) =>
    Object.freeze({ id: i + 1, name, expected: expected[i] }),
  ),
);
const nativeCodes = [
  "STACK_OK",
  "PAGE_UNSUPPORTED",
  "ARENA_LIMIT",
  "ATTR_FAILED",
  "CREATE_FAILED",
  "PROTECT_FAILED",
  "RANGE_MISMATCH",
  "JOIN_UNCONFIRMED",
  "RESTORE_FAILED",
  "WORK_FAILED",
  "ARENA_CORRUPT",
  "ARENA_LEAK",
  "ARENA_CLEANUP_UNCONFIRMED",
];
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
const sources = [
  "native-image-arena.h",
  "native-image-arena.c",
  "native-image-stack-probe.c",
].map((x) => fileURLToPath(new URL("./fixtures/" + x, import.meta.url)));
const pinned = [
  "a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0",
  "28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112",
];
const owned = new Set(),
  retained = new Set();
let active = false;
const fixedErrors = new WeakSet();
const error = (code) => {
  const e = Object.assign(new Error("Arena stack qualification unavailable"), {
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
export function stackGeometry(page, raw) {
  try {
    const max = (1n << 64n) - 1n;
    if (
      typeof page !== "bigint" ||
      typeof raw !== "bigint" ||
      page <= 0n ||
      page & (page - 1n) ||
      8388608n % page ||
      raw < 0n
    )
      throw Error();
    const add = (a, b) => {
      if (a > max - b) throw Error();
      return a + b;
    };
    const r = add(add(8388608n, add(page, page)), page - 1n),
      end = add(raw, r),
      g = add(raw, page - 1n) & ~(page - 1n),
      low = add(g, page),
      high = add(low, 8388608n),
      e = add(high, page);
    if (!(raw <= g && e <= end)) throw Error();
    return Object.freeze({
      payloadBytes: r,
      blockSpanBytes: add(64n, add(r, 63n) & ~63n),
      guardLow: g,
      low,
      high,
      guardEnd: e,
    });
  } catch {
    throw error("INVALID_GEOMETRY");
  }
}
function latch(channels) {
  const seen = new Set();
  return Object.freeze({
    observe: (e) => seen.add(e),
    ready: () => ["exit", "process", ...channels].every((x) => seen.has(x)),
  });
}
export const createStackExitLatch = () =>
  latch(["stdout", "stderr", "input3", "output4"]);
const lengths = new Map([
  [1, 5],
  [2, 2],
  [3, 10],
  [4, 8],
  [5, 4],
  [6, 2],
  [7, 1],
  [8, 3],
]);
export function parseStackFrame(line, caseId) {
  try {
    if (typeof line !== "string" || Buffer.byteLength(line) > 512)
      throw Error();
    const f = JSON.parse(line);
    if (
      !f ||
      Object.keys(f).length !== 4 ||
      !["v", "caseId", "event", "values"].every((x) => Object.hasOwn(f, x)) ||
      f.v !== 1 ||
      f.caseId !== caseId ||
      !lengths.has(f.event) ||
      !Array.isArray(f.values) ||
      f.values.length !== lengths.get(f.event) ||
      !f.values.every((x) => Number.isSafeInteger(x) && x >= 0)
    )
      throw Error();
    const v = f.values;
    if (f.event === 1) {
      const g = stackGeometry(BigInt(v[0]), 0n);
      if (
        v[1] !== S ||
        BigInt(v[2]) !== g.payloadBytes ||
        BigInt(v[3]) < g.blockSpanBytes ||
        v[3] > B - 128 ||
        v[3] % 64 ||
        v[4] !== 1
      )
        throw Error();
    }
    if (f.event === 2 && (!(v[0] >= 1 && v[0] <= 9) || v[1] > 1)) throw Error();
    if (f.event === 3 && v.some((x) => x > 1)) throw Error();
    if (
      f.event === 4 &&
      (v[0] !== B ||
        128 + v[3] + v[4] !== B ||
        v[2] > v[3] ||
        v[2] < v[1] ||
        v[1] * 128 > v[3] ||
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
    if (
      f.event === 5 &&
      (!arenaCodes[v[0]] || !arenaCodes[v[3]] || v[2] > B || v[1] > B / 128)
    )
      throw Error();
    if (f.event === 6 && (!(v[0] >= 1 && v[0] <= 7) || v[1] > 13))
      throw Error();
    if (f.event === 7 && ![1, 2].includes(v[0])) throw Error();
    if (
      f.event === 8 &&
      (!nativeCodes[v[0]] || v[1] > 65537 || v[2] > 0xffffffff)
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
        const f = parseStackFrame(line, entry.id);
        frames.push(f);
        if (f.event === 8) finalSeen = true;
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
  const guardSignal =
    native &&
    [3, 4].includes(entry.id) &&
    ["SIGBUS", "SIGSEGV"].includes(signal);
  if (!status && native && (parseBuffer.length || (!finalSeen && !guardSignal)))
    status = "INVALID_FRAME";
  if (!status && exitCode !== 0 && !guardSignal) status = "CHILD_FAILED";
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
function receipt(entry, r, sourceSha256, binarySha256) {
  const frames = r.frames,
    one = (e) => frames.find((x) => x.event === e)?.values,
    count = (e) => frames.filter((x) => x.event === e).length;
  const geo = one(1),
    life = one(3),
    stat = one(4),
    close = one(5),
    fault = one(6),
    guard = one(7),
    end = one(8);
  const checks = new Map(
    frames.filter((x) => x.event === 2).map((x) => x.values),
  );
  const output = r.raw.output4 ?? Buffer.alloc(0);
  let checksum = 0;
  for (const b of output) checksum = (checksum + b) >>> 0;
  const physical =
    r.exitObserved && r.processClosed && Object.values(r.closed).every(Boolean);
  let code = r.status
    ? ["WALL_TIMEOUT", "OUTPUT_LIMIT", "INVALID_FRAME"].includes(r.status)
      ? r.status
      : "CHILD_FAILED"
    : (nativeCodes[end?.[0]] ?? "INVALID_FRAME");
  const allChecks = (n) =>
    Array.from({ length: n }, (_, i) => checks.get(i + 1) === 1).every(Boolean);
  const unique =
    [1, 3, 4, 5, 6, 7, 8].every((e) => count(e) <= 1) &&
    checks.size === count(2);
  const exactGuardTranscript =
    frames.length === 10 &&
    frames[0].event === 1 &&
    frames
      .slice(1, 9)
      .every(
        (f, i) => f.event === 2 && f.values[0] === i + 1 && f.values[1] === 1,
      ) &&
    frames[9].event === 7 &&
    frames[9].values[0] === entry.id - 2;
  const guardOK =
    exactGuardTranscript &&
    !r.status &&
    [3, 4].includes(entry.id) &&
    guard?.[0] === entry.id - 2 &&
    ["SIGBUS", "SIGSEGV"].includes(r.signal) &&
    geo &&
    allChecks(8) &&
    !end &&
    !close &&
    !stat &&
    !life &&
    !fault &&
    output.length === 0 &&
    physical;
  if (guardOK) code = "GUARD_FAULT";
  else if (!r.status) {
    const coherentLife =
      life &&
      (!life[1] || life[0]) &&
      (!life[3] || life[2]) &&
      (!life[4] || (life[1] && life[2] && life[3])) &&
      (!life[7] || life[5]) &&
      (!life[8] || life[6]) &&
      (!(life[7] || life[8] || life[9]) || !life[1] || life[4]) &&
      (!life[9] || ((!life[5] || life[7]) && (!life[6] || life[8])));
    const coherentClose =
      stat &&
      close &&
      [0, 7, 8].includes(close[0]) &&
      (close[3] === close[0] || close[3] === 9) &&
      close[1] === stat[1] &&
      close[2] === stat[2] &&
      (close[0] !== 0 || close[1] === 0) &&
      (close[0] !== 8 || close[1] > 0);
    const early =
      end && [1, 2].includes(end[0]) && !geo && !life && !stat && !close;
    const index = (e) => frames.findIndex((f) => f.event === e);
    const order = early
      ? !life && !stat && !close && !guard
      : index(3) < index(4) &&
        index(4) < index(5) &&
        index(5) < index(8) &&
        (!geo || index(1) < index(3)) &&
        frames.every((f, i) => f.event !== 2 || i < index(3)) &&
        (!fault || (index(3) < index(6) && index(6) < index(4))) &&
        !guard;
    const complete =
      order &&
      end &&
      count(8) === 1 &&
      (early || (coherentLife && coherentClose)) &&
      unique;
    const bodyMatchesClose =
      end &&
      (end[0] !== 0 || (close?.[0] === 0 && close?.[3] === 0)) &&
      (end[0] !== 12 || close?.[3] === 9) &&
      (end[0] !== 11 || close?.[0] === 8);
    const normalPositive = end?.[0] === 0 && [1, 2].includes(entry.id);
    const expectedBytes = normalPositive && entry.id === 2 ? 256 : 0;
    const outputOK =
      end &&
      end[1] === output.length &&
      end[2] === checksum &&
      output.length === expectedBytes &&
      (!normalPositive ||
        entry.id !== 2 ||
        (checksum === 32640 && !r.inputError));
    const positiveOK =
      !normalPositive ||
      (geo &&
        coherentLife &&
        allChecks(9) &&
        life.slice(0, 10).every((x) => x === 1) &&
        stat[1] === 0 &&
        stat[2] === 0 &&
        stat[3] === 0 &&
        stat[5] >= geo[3] &&
        stat[6] >= 2 &&
        !fault &&
        close[0] === 0 &&
        close[3] === 0);
    const restoreOK =
      end?.[0] !== 8 ||
      (life &&
        !life[9] &&
        ((life[5] && !life[7]) || (life[6] && !life[8])) &&
        stat?.[1] > 0 &&
        [7, 8].includes(close?.[0]));
    if (
      !complete ||
      !bodyMatchesClose ||
      !outputOK ||
      !positiveOK ||
      !restoreOK ||
      (end[0] === 0 && !normalPositive) ||
      !physical
    )
      code = "INVALID_FRAME";
  }
  if (!unique) code = "INVALID_FRAME";
  const healthy = code === "STACK_OK" && [1, 2].includes(entry.id) && physical;
  const logical = [
    "unknown",
    "setup_failed",
    "attr_failed",
    "setup_failed",
    "join_unconfirmed",
    "restore_failed",
    "work_failed",
    "arena_failed",
  ][fault?.[0] ?? 0];
  const stats = stat
    ? Object.freeze(
        Object.fromEntries(
          [
            "mapped_bytes",
            "live_blocks",
            "live_requested_bytes",
            "live_span_bytes",
            "free_span_bytes",
            "peak_live_span_bytes",
            "allocation_attempts",
            "denied_attempts",
          ].map((x, i) => [x, stat[i]]),
        ),
      )
    : null;
  const fact = (id) => (checks.has(id) ? checks.get(id) === 1 : null);
  return Object.freeze({
    version: 1,
    case: entry.name,
    scope: "arena_stack_synthetic_only",
    prototypeOnly: true,
    mechanicsAvailable: !!healthy,
    codecQualified: false,
    baselineQualified: false,
    code,
    pageBytes: geo?.[0] ?? null,
    usableBytes: S,
    payloadBytes: geo?.[2] ?? null,
    stackBlockSpanBytes: geo?.[3] ?? null,
    arenaMappings: geo?.[4] ?? null,
    stats,
    attrRoundTrip: fact(1),
    npRangeMatch: fact(2),
    localBufferWithin: fact(3),
    jmpBufferWithin: fact(4),
    nestedArraysDistinctWithin: fact(5),
    sameThreadJump: fact(6),
    threadCreateCalled: !!(life?.[0] || checks.has(2)),
    threadCreated: !!(life?.[1] || checks.has(2)),
    joinCalled: life?.[2] === 1,
    joinReturned: life?.[3] === 1,
    joinVerified: life?.[4] === 1,
    logicalFailure: healthy ? "none" : logical,
    guardsArmed: Object.freeze({
      lower: life?.[5] === 1 || !!guard,
      upper: life?.[6] === 1 || !!guard,
    }),
    guardsRestored: Object.freeze({
      lower: life?.[7] === 1,
      upper: life?.[8] === 1,
    }),
    stackFreed: life?.[9] === 1,
    regionReusable: !!healthy,
    logicalCloseCode: close ? arenaCodes[close[0]] : null,
    closeCode: close ? arenaCodes[close[3]] : null,
    injectedOperation: fault?.[1] ?? 0,
    outputBytes: output.length,
    outputChecksum: output.length ? checksum : null,
    deadlineExpired: r.deadlineExpired,
    killRequested: r.killRequested,
    exitObserved: r.exitObserved,
    processClosed: r.processClosed,
    exitCode: r.exitCode,
    signal: ["SIGBUS", "SIGSEGV", "SIGKILL", "SIGTERM"].includes(r.signal)
      ? r.signal
      : null,
    closedFds: Object.freeze({ ...r.closed }),
    allCapturedFdsClosed: Object.values(r.closed).every(Boolean),
    sourceSha256,
    binarySha256,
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
  try {
    for (let i = 0; i < 2; i++)
      if ((await fileHash(sources[i])) !== pinned[i])
        throw error("SOURCE_MISMATCH");
    const directory = await mkdtemp("/private/tmp/cingcing-arena-stack-");
    record = {
      busy: false,
      closed: false,
      cleanupDone: false,
      rows: [],
      evidence: [],
      binaries: {},
      directory,
      metadata: null,
    };
    retained.add(record);
    await chmod(directory, 0o700);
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
      throw error("CAPABILITY_UNAVAILABLE");
    const version = await tool(compiler, ["--version"], "compiler"),
      os = await tool("/usr/bin/sw_vers", ["-productVersion"], "os"),
      build = await tool("/usr/bin/sw_vers", ["-buildVersion"], "build");
    if (version.status || os.status || build.status)
      throw error("CAPABILITY_UNAVAILABLE");
    const fileHashes = {};
    for (const p of sources) fileHashes[basename(p)] = await fileHash(p);
    const sourceSha256 = digest(
      Buffer.from(
        Object.entries(fileHashes)
          .map(([k, v]) => k + "\0" + v)
          .join("\0"),
      ),
    );
    for (const entry of STACK_CASES) {
      const path = join(directory, "probe-" + entry.id),
        args = [
          "-std=c11",
          "-O1",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-isysroot",
          sdk,
          "-DARENA_TEST=1",
          "-DSTACK_PROBE_TEST=1",
          "-DSTACK_PROBE_CASE=" + entry.id,
          "-DARENA_FAIL_ALLOCATION=" + (entry.id === 19 ? 2 : 0),
          "-DARENA_FAIL_UNMAP=" + (entry.id === 22 ? 1 : 0),
          sources[1],
          sources[2],
          "-o",
          path,
        ];
      const c = await tool(compiler, args, "compile-" + entry.id);
      if (c.status) throw error("COMPILE_FAILED");
      await chmod(path, 0o700);
      record.binaries[entry.id] = { path, sha256: await fileHash(path) };
    }
    for (let i = 0; i < 2; i++)
      if ((await fileHash(sources[i])) !== pinned[i])
        throw error("SOURCE_MISMATCH");
    for (const p of sources)
      if ((await fileHash(p)) !== fileHashes[basename(p)])
        throw error("SOURCE_MISMATCH");
    const headerHashes = {};
    for (const f of ["pthread/pthread.h", "limits.h", "setjmp.h"])
      headerHashes[f] = await fileHash(join(sdk, "usr/include", f));
    record.metadata = freezeJson({
      os: os.raw.stdout.toString("utf8").trim(),
      build: build.raw.stdout.toString("utf8").trim(),
      arch: process.arch,
      sdkVersion: JSON.parse(
        await readFile(join(sdk, "SDKSettings.json"), "utf8"),
      ).Version,
      compiler: version.raw.stdout.toString("utf8").split("\n")[0],
      compilerSha256: await fileHash(compiler, 512 * 1024 * 1024),
      fileHashes,
      sourceSha256,
      headerHashes,
      controllerSha256: await fileHash(fileURLToPath(import.meta.url)),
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
        mechanicsAvailable: [1, 2, 3, 4].every((id) =>
          record.rows.some(
            (r) =>
              r.case === STACK_CASES[id - 1].name &&
              r.code === STACK_CASES[id - 1].expected &&
              (id > 2 || r.mechanicsAvailable),
          ),
        ),
        checksMatched:
          record.rows.length === 24 &&
          STACK_CASES.every((c) =>
            record.rows.some((r) => r.case === c.name),
          ) &&
          record.rows.every(
            (r) =>
              r.code === STACK_CASES.find((c) => c.name === r.case).expected,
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
              ? STACK_CASES.find((x) => x.name === name)
              : null;
          if (!entry) throw error("INVALID_CASE");
          if (record.rows.length >= 128) throw error("CASE_LIMIT");
          record.busy = true;
          const binary = record.binaries[entry.id];
          const r = await capture(binary.path, [], {
            native: true,
            entry,
            directory,
            label: "case-" + record.rows.length,
            inputBytes: entry.id === 2 ? 256 : 0,
          });
          const value = receipt(entry, r, sourceSha256, binary.sha256);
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
export function createArenaStackQualification() {
  return observed(build);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    process.stdout.write('{"code":"INVALID_INVOCATION"}\n');
    process.exitCode = 64;
  } else
    try {
      const q = await createArenaStackQualification();
      for (const c of STACK_CASES) await q.runCase(c.name);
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
