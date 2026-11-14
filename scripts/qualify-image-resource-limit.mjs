// MANUAL, SYNTHETIC qualification only. Not imported by production or npm test.
// No caller command/source/path/budget options. No image input or real decoder.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, writeFile, chmod, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
const MAX = 65536,
  WALL = 5000,
  FRAME = 512,
  FRAMES = 64;
const source = fileURLToPath(
  new URL("./fixtures/image-resource-limit.c", import.meta.url),
);
const compilerPath =
  "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang";
const lengths = new Map([
  [1, 5],
  [2, 5],
  [3, 5],
  [4, 6],
  [5, 2],
  [6, 3],
  [7, 1],
  [8, 2],
  [9, 1],
  [10, 2],
  [11, 2],
]);
const owned = new Set(),
  retained = new Set();
const error = (code) =>
  Object.assign(new Error("Image qualification unavailable"), { code });
const hash = (data) => createHash("sha256").update(data).digest("hex");
export function parseNumericFrame(line) {
  try {
    if (typeof line !== "string" || Buffer.byteLength(line) > FRAME)
      throw Error();
    const f = JSON.parse(line);
    if (
      !f ||
      Object.keys(f).length !== 2 ||
      !Object.hasOwn(f, "event") ||
      !Object.hasOwn(f, "values") ||
      !lengths.has(f.event) ||
      !Array.isArray(f.values) ||
      f.values.length !== lengths.get(f.event) ||
      !f.values.every(Number.isSafeInteger)
    )
      throw Error();
    return f;
  } catch {
    throw error("invalid_facts");
  }
}
// Pure event model for manual unit tests; not a physical-stop receipt producer.
// Only runFixed's captured ChildProcess listeners may drive real cleanup.
export function createExitLatch() {
  const seen = new Set();
  return Object.freeze({
    observe: (event) => {
      if (
        [
          "exit",
          "spawn_failed",
          "process_close",
          "stdout_close",
          "stderr_close",
        ].includes(event)
      )
        seen.add(event);
    },
    ready: () =>
      (seen.has("exit") || seen.has("spawn_failed")) &&
      ["process_close", "stdout_close", "stderr_close"].every((e) =>
        seen.has(e),
      ),
  });
}
async function runFixed(
  command,
  args,
  { facts = false, artifactDirectory, label } = {},
) {
  if (owned.size) throw error("child_busy");
  const latch = createExitLatch(),
    started = performance.now(),
    deadline = started + WALL;
  const record = { child: null, latch, closed: false };
  owned.add(record);
  const stdout = { buffer: Buffer.alloc(MAX), length: 0, observed: 0 },
    stderr = { buffer: Buffer.alloc(MAX), length: 0, observed: 0 };
  let status = null,
    exitObserved = false,
    processClosed = false,
    outClosed = false,
    errClosed = false,
    exitCode = null,
    signal = null,
    killRequested = false,
    parseBuffer = "",
    frames = [],
    timer;
  let finish;
  const completed = new Promise((resolve) => (finish = resolve));
  const check = () => {
    if (latch.ready()) {
      record.closed = true;
      clearTimeout(timer);
      owned.delete(record);
      finish();
    }
  };
  const fence = (code) => {
    if (!status) status = code;
    if (record.child?.pid && !exitObserved && !killRequested) {
      killRequested = true;
      try {
        record.child.kill("SIGKILL");
      } catch {} /* ACK is not stop proof. */
    }
  };
  const aliveDeadline = () => {
    if (performance.now() >= deadline) {
      fence("wall_timeout");
      return false;
    }
    return !status;
  };
  const onData = (target, chunk, isOut) => {
    target.observed = Math.min(MAX + 1, target.observed + chunk.length);
    const keep = Math.min(chunk.length, MAX - target.length);
    if (keep) {
      chunk.copy(target.buffer, target.length, 0, keep);
      target.length += keep;
    }
    if (target.observed > MAX) {
      fence("output_limit");
      return;
    }
    if (!aliveDeadline() || !facts || !isOut) return;
    parseBuffer += chunk.toString("utf8");
    try {
      let end;
      while ((end = parseBuffer.indexOf("\n")) >= 0) {
        const line = parseBuffer.slice(0, end);
        parseBuffer = parseBuffer.slice(end + 1);
        if (frames.length >= FRAMES) throw error("invalid_facts");
        frames.push(parseNumericFrame(line));
      }
      if (Buffer.byteLength(parseBuffer) > FRAME) throw error("invalid_facts");
    } catch {
      fence("invalid_facts");
    }
  };
  let child;
  try {
    child = spawn(command, args, {
      shell: false,
      env: {},
      stdio: ["ignore", "pipe", "pipe"],
    });
    record.child = child;
  } catch {
    owned.delete(record);
    throw error("spawn_failed");
  }
  child.stdout.on("data", (chunk) => onData(stdout, chunk, true));
  child.stderr.on("data", (chunk) => onData(stderr, chunk, false));
  child.stdout.on("error", () => fence("stdio_failed"));
  child.stderr.on("error", () => fence("stdio_failed"));
  child.stdout.on("close", () => {
    outClosed = true;
    latch.observe("stdout_close");
    check();
  });
  child.stderr.on("close", () => {
    errClosed = true;
    latch.observe("stderr_close");
    check();
  });
  child.on("error", () => {
    if (!child.pid) {
      status = "spawn_failed";
      latch.observe("spawn_failed");
    } else fence("child_error");
    check();
  });
  child.on("exit", (code, sig) => {
    exitObserved = true;
    exitCode = code;
    signal = sig;
    latch.observe("exit");
    check();
  });
  child.on("close", () => {
    processClosed = true;
    latch.observe("process_close");
    check();
  });
  timer = setTimeout(
    () => fence("wall_timeout"),
    Math.max(0, deadline - performance.now()),
  );
  await completed; // No timeout-race/finally release: physical events own this wait.
  if (!status && performance.now() >= deadline) status = "wall_timeout";
  if (!status && facts && parseBuffer.length) status = "invalid_facts";
  status ??= exitCode === 0 ? "ok" : "child_failed";
  const out = stdout.buffer.subarray(0, stdout.length),
    err = stderr.buffer.subarray(0, stderr.length);
  const receipt = {
    status,
    exitObserved,
    streamsClosed: outClosed && errClosed,
    processClosed,
    exitCode,
    signal,
    killRequested,
    wallMs: Math.ceil(performance.now() - started),
    retainedStdoutBytes: out.length,
    retainedStderrBytes: err.length,
    stdoutByteCounterCapped: stdout.observed,
    stderrByteCounterCapped: stderr.observed,
    stdoutSha256: hash(out),
    stderrSha256: hash(err),
    facts: frames,
  };
  if (artifactDirectory) {
    await writeFile(join(artifactDirectory, label + ".stdout"), out, {
      mode: 0o600,
    });
    await writeFile(join(artifactDirectory, label + ".stderr"), err, {
      mode: 0o600,
    });
  }
  // Raw output stays inside this trusted module/private artifacts, never reports.
  return { receipt, stdout: out, stderr: err };
}
const cases = Object.freeze({
  "control-small": ["native", "control-small"],
  "control-late": ["native", "control-late"],
  "control-flood-out": ["native", "control-flood-out"],
  "control-flood-err": ["native", "control-flood-err"],
  "control-malformed": ["native", "control-malformed"],
  "native-malloc": ["native", "native-malloc"],
  "native-mmap": ["native", "native-mmap"],
  "native-malloc-ladder": ["native", "native-malloc-ladder"],
  "native-mmap-ladder": ["native", "native-mmap-ladder"],
  "exec-native": ["native", "exec-native"],
  "exec-imageio": ["native", "exec-imageio"],
  "imageio-after-load": ["imageio", "after-load"],
});
async function artifactHash(path, limit = 16 * 1024 * 1024) {
  const digest = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 65536 })) {
    bytes += chunk.length;
    if (bytes > limit) throw error("artifact_size");
    digest.update(chunk);
  }
  return digest.digest("hex");
}
export async function createQualificationHarness() {
  if (process.platform !== "darwin") throw error("unsupported_host");
  const directory = await mkdtemp(
    join("/private/tmp", "cingcing-image-resource-limit-"),
  );
  await chmod(directory, 0o700);
  const record = { directory, closed: false };
  retained.add(record);
  const tools = async (command, args, label) =>
    runFixed(command, args, { artifactDirectory: directory, label });
  const sdkResult = await tools("/usr/bin/xcrun", ["--show-sdk-path"], "sdk");
  const sdk = sdkResult.stdout.toString("utf8").trim();
  if (
    sdkResult.receipt.status !== "ok" ||
    !/^\/(Applications\/Xcode\.app\/Contents\/Developer\/Platforms\/MacOSX\.platform\/Developer|Library\/Developer\/CommandLineTools)\/SDKs\/MacOSX(?:[0-9.]+)?\.sdk$/.test(
      sdk,
    )
  )
    throw error("sdk_unavailable");
  const compiler = await tools(compilerPath, ["--version"], "compiler");
  const sdkSettings = await readFile(join(sdk, "SDKSettings.json"));
  if (sdkSettings.length > 1024 * 1024) throw error("metadata_unavailable");
  const sdkVersion = JSON.parse(sdkSettings).Version;
  if (typeof sdkVersion !== "string" || !/^\d+(\.\d+){1,2}$/.test(sdkVersion))
    throw error("metadata_unavailable");
  const os = await tools("/usr/bin/sw_vers", ["-productVersion"], "os");
  const build = await tools("/usr/bin/sw_vers", ["-buildVersion"], "build");
  const version = os.stdout.toString("utf8").trim(),
    buildVersion = build.stdout.toString("utf8").trim();
  if (
    os.receipt.status !== "ok" ||
    build.receipt.status !== "ok" ||
    !/^\d+(\.\d+){1,2}$/.test(version) ||
    !/^\w{1,32}$/.test(buildVersion)
  )
    throw error("metadata_unavailable");
  const headerPaths = {
    resource: "usr/include/sys/resource.h",
    dyld: "usr/include/mach-o/dyld.h",
    getrlimit: "usr/share/man/man2/getrlimit.2",
    source:
      "System/Library/Frameworks/ImageIO.framework/Headers/CGImageSource.h",
    destination:
      "System/Library/Frameworks/ImageIO.framework/Headers/CGImageDestination.h",
  };
  const headers = {};
  for (const [name, path] of Object.entries(headerPaths))
    headers[name] = await artifactHash(join(sdk, path));
  const binaries = {
      native: join(directory, "native-probe"),
      imageio: join(directory, "imageio-probe"),
    },
    compilation = {};
  for (const kind of ["native", "imageio"]) {
    const args = [
      "-std=c11",
      "-O1",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-isysroot",
      sdk,
      "-DIMAGEIO_LINKED=" + (kind === "imageio" ? 1 : 0),
      source,
      "-o",
      binaries[kind],
    ];
    if (kind === "imageio")
      args.push("-framework", "ImageIO", "-framework", "CoreFoundation");
    const result = await tools(compilerPath, args, "compile-" + kind);
    compilation[kind] = result.receipt;
    if (result.receipt.status === "ok") {
      await chmod(binaries[kind], 0o700);
      compilation[kind].sha256 = await artifactHash(binaries[kind]);
    }
  }
  const metadata = {
    os: version,
    build: buildVersion,
    arch: process.arch,
    sdk: basename(sdk),
    sdkVersion,
    compiler:
      compiler.stdout
        .toString("utf8")
        .match(/^Apple clang version [^\n]{1,120}/)?.[0] ?? "unavailable",
    sourceSha256: await artifactHash(source),
    controllerSha256: await artifactHash(fileURLToPath(import.meta.url)),
    compilerSha256: await artifactHash(compilerPath, 512 * 1024 * 1024),
    headers,
  };
  let busy = false;
  return Object.freeze({
    compilation,
    metadata,
    artifactId: basename(directory),
    async runCase(name) {
      if (record.closed) throw error("harness_closed");
      if (busy || owned.size) throw error("child_busy");
      if (typeof name !== "string" || !Object.hasOwn(cases, name))
        throw error("invalid_case");
      const [kind, mode] = cases[name];
      if (compilation[kind].status !== "ok")
        return { case: name, status: "compiler_unavailable" };
      busy = true;
      const result = await runFixed(binaries[kind], [mode], {
        facts: name !== "control-flood-out",
        artifactDirectory: directory,
        label: name,
      });
      busy = false;
      return { case: name, ...result.receipt };
    },
    async save(receipt) {
      if (busy || owned.size) throw error("cleanup_unconfirmed");
      const text = JSON.stringify(receipt, null, 2);
      if (Buffer.byteLength(text) > 1024 * 1024) throw error("artifact_size");
      await writeFile(join(directory, "receipt.json"), text, { mode: 0o600 });
    },
    async cleanup() {
      if (busy || owned.size) throw error("cleanup_unconfirmed");
      record.closed = true;
      await rm(directory, { recursive: true, force: true });
      retained.delete(record);
    },
  });
}
export async function runImageResourceQualification() {
  const h = await createQualificationHarness(),
    receipts = [];
  for (const name of [
    "control-small",
    "native-malloc",
    "native-mmap",
    "native-malloc-ladder",
    "native-mmap-ladder",
    "imageio-after-load",
  ])
    receipts.push(await h.runCase(name));
  const native = receipts.find((r) => r.case === "native-mmap"),
    cap = native.facts?.find((f) => f.event === 3)?.values;
  for (const name of ["exec-native", "exec-imageio"]) {
    if (
      cap?.[0] === 0 &&
      cap[2] === 0 &&
      cap[3] === 268435456 &&
      cap[4] === 268435456
    )
      receipts.push(await h.runCase(name));
    else receipts.push({ case: name, status: "not_attempted_cap_unavailable" });
  }
  for (const name of [
    "control-late",
    "control-flood-out",
    "control-flood-err",
    "control-malformed",
  ])
    receipts.push(await h.runCase(name));
  const receipt = {
    prototypeOnly: true,
    productionQualified: false,
    budget: {
      addressSpaceBytes: 268435456,
      wallMs: WALL,
      cpuSeconds: 5,
      streamBytes: MAX,
      byteCounterSaturatesAt: MAX + 1,
      maxFrames: FRAMES,
      maxFrameBytes: FRAME,
      maxRequestedPerAllocationCase: 384 * 1024 * 1024,
      maxChildren: 1,
    },
    metadata: h.metadata,
    artifactId: h.artifactId,
    compilation: h.compilation,
    receipts,
  };
  await h.save(receipt);
  return receipt; // Private bounded artifacts deliberately retained.
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    process.stdout.write('{"status":"invalid_invocation"}\n');
    process.exitCode = 64;
  } else
    try {
      process.stdout.write(
        JSON.stringify(await runImageResourceQualification(), null, 2) + "\n",
      );
    } catch (e) {
      process.stdout.write(
        JSON.stringify({
          prototypeOnly: true,
          productionQualified: false,
          status: [
            "unsupported_host",
            "sdk_unavailable",
            "metadata_unavailable",
            "cleanup_unconfirmed",
          ].includes(e?.code)
            ? e.code
            : "experiment_unavailable",
        }) + "\n",
      );
      process.exitCode = [
        "unsupported_host",
        "sdk_unavailable",
        "metadata_unavailable",
      ].includes(e?.code)
        ? 0
        : 1;
    }
}
