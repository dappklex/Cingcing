// MANUAL Task1A STATIC ONLY. No native candidate execution path or user selectors.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  readFile,
  writeFile,
  mkdtemp,
  chmod,
  rm,
  lstat,
  readdir,
} from "node:fs/promises";
import { resolve, join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CC =
  "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang";
const MAX = 65536,
  WALL = 5000,
  ARTIFACT_MAX = 16 * 1024 * 1024;
const fixedErrors = new WeakSet(),
  retained = new Set(),
  owned = new Set();
let activeOwner = null;
const fail = (code) => {
  const e = Object.assign(new Error("PNG static qualification unavailable"), {
    code,
  });
  fixedErrors.add(e);
  return e;
};
const freeze = (value) => {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
};
const hash = (data) => createHash("sha256").update(data).digest("hex");
async function fileHash(path, max = ARTIFACT_MAX) {
  let size = 0;
  const h = createHash("sha256");
  for await (const b of createReadStream(path)) {
    size += b.length;
    if (size > max) throw fail("ARTIFACT_LIMIT");
    h.update(b);
  }
  return h.digest("hex");
}
// Literal internal reviewed manifest, not a caller-supplied manifest/baseline.
const TRUSTED_PINS = new Map([
  [
    "native/image/arena-v1.c",
    "29ef20c0036a34afbddead4eb60102e62dff87c4d7255ad2efedd755e2f71d36",
  ],
  [
    "native/image/arena-v1.h",
    "6acc8ef5d38f3d31dedb33c4db52b3c1c601bdc2768d8a47b46dc22a6622cb3d",
  ],
  [
    "native/png/THIRD_PARTY_NOTICES.md",
    "0046059d224cfc729c805541596ca54102ec204849655ab17ad51e231f5404ab",
  ],
  [
    "native/png/UPSTREAM.json",
    "a9d343841e6718c9e15bd143c82fd00f5a4a7838f3d66caa4f5c2a886c4576df",
  ],
  [
    "native/png/config/build-profile.json",
    "aac2d7c3c23ddb601a3bee1b621d972a9d57c9d1eb402f79ef0dcff5ec85a55e",
  ],
  [
    "native/png/config/pnglibconf.h",
    "cfe320b2f09e952eb3a1da7de13fea69372b2bb9bcfb0f047b322e9c63534cb9",
  ],
  [
    "native/png/png-helper.c",
    "e88f454748edc9478c2f6329e98ff36dc96e1dc6fed6aa4843b53324b796d74d",
  ],
  [
    "native/png/png-job.h",
    "f7bb486e5872114c2c3d38758007692d59aaf20210247996e5b6688d2b3e8105",
  ],
  [
    "native/png/png-memory.c",
    "9d4023b3357388e5df3cf0a2f018d66c1e235084371de659528e29f5dd8f2b93",
  ],
  [
    "native/png/vendor/libpng/LICENSE",
    "bdb0a645ea18c60507d0368379b1ac5474b92255fcc2d115e07486a7672ba526",
  ],
  [
    "native/png/vendor/libpng/png.c",
    "741727b68e19a187bea802c64aea509fa64c78b09fecf4f19822a6a31c324159",
  ],
  [
    "native/png/vendor/libpng/png.h",
    "5758258cb691e429bafbf16057210e2d9bfa2c33b6c4636a6db562480f39b273",
  ],
  [
    "native/png/vendor/libpng/pngconf.h",
    "3f1d9e8b05ec5165b65744f99af0ef3d0d10d77d6866551715b80ac884a0bf47",
  ],
  [
    "native/png/vendor/libpng/pngdebug.h",
    "923e849bded3f15a74fa943ed87b423d88ba5699feeed214872fea09997c44fc",
  ],
  [
    "native/png/vendor/libpng/pngerror.c",
    "6e8f475172d8c1e34982f4fa4130042110d5591dccdf95723345c2a7e5c7f761",
  ],
  [
    "native/png/vendor/libpng/pngget.c",
    "3098a692f096c58b9c0f039fbfd38c29b0a86c464a498a9c775c22698a2bec95",
  ],
  [
    "native/png/vendor/libpng/pnginfo.h",
    "95fd19c965b86c6f279e426b9ee42c62e83af41a372b51fe8feb52a3427cb44d",
  ],
  [
    "native/png/vendor/libpng/pngmem.c",
    "2dcf91e5f7d4aaa11c53cdac246223f405e5cc3e1c7ccccb7a40650c41465b56",
  ],
  [
    "native/png/vendor/libpng/pngpriv.h",
    "44f9ecf9664767ec55632f900bb6d59f81b63d24f0039258813695ef428f7c48",
  ],
  [
    "native/png/vendor/libpng/pngread.c",
    "8ff4bfc0218fb9f712ab5940baeb546b3bbf64abce4038572944716d5520fec8",
  ],
  [
    "native/png/vendor/libpng/pngrio.c",
    "3c710643f274fd2b4aa2bc154c9dc53a512edae773dda1434f205fb005f2e93e",
  ],
  [
    "native/png/vendor/libpng/pngrtran.c",
    "0e3737046eb1523480e74ac1235ac8f2df541ca9e7f43c92431b1f0c8c8379d9",
  ],
  [
    "native/png/vendor/libpng/pngrutil.c",
    "a1d62bc61c118b225c60549ea8de3065ae84642af56dd3776bf4692fb0f6aa5e",
  ],
  [
    "native/png/vendor/libpng/pngset.c",
    "36153f08f34be63ca572d51dda7e0dcc534d4eca264f45041ceae6e83138fc9b",
  ],
  [
    "native/png/vendor/libpng/pngstruct.h",
    "46b48213ed1691ddb989cfa7844a272e13fe7a7eb67a97037ca96d76b242bac4",
  ],
  [
    "native/png/vendor/libpng/pngtrans.c",
    "38aa34b51567a06428b15be16c5819e6f2ae0d3bfce4e1f777ae6242f74eb6d4",
  ],
  [
    "native/png/vendor/libpng/pngwio.c",
    "a25def3351807ed3f2e12a02a7801d4208f0033516185f4ad524d804d2f00ce3",
  ],
  [
    "native/png/vendor/libpng/pngwrite.c",
    "85533196464e11d7ee4602fc19c887bd3923636cff7c44c8c0dab97624a17797",
  ],
  [
    "native/png/vendor/libpng/pngwtran.c",
    "6355098f20b9058ab607cebd01f3130c61ac858dceb339c3a7d83407c1067b94",
  ],
  [
    "native/png/vendor/libpng/pngwutil.c",
    "a6e725ce8439edadea1e1f5092c4bcbf101d0a63cff0906271af6aceef89dfd3",
  ],
  [
    "native/png/vendor/zlib/LICENSE",
    "e32ff4e00d9d94930537635291da39e7e612703334bf6fde8c7f1686fe8a45a2",
  ],
  [
    "native/png/vendor/zlib/adler32.c",
    "9cd1443a24ff2a3053961695bd432035c58347386a420d3388232376ebabe211",
  ],
  [
    "native/png/vendor/zlib/crc32.c",
    "dd941a0a499a27517e3be0624c2e0dc683f0591bf29dd1ed54e65443cb19beb6",
  ],
  [
    "native/png/vendor/zlib/crc32.h",
    "9a2223575183ac2ee8a247f20bf3ac066e8bd0140369556bdbdffc777435749e",
  ],
  [
    "native/png/vendor/zlib/deflate.c",
    "f1d7780041bb7821cd6ddb3b95ae033b5e3b83cdb67c708973245932e42a316d",
  ],
  [
    "native/png/vendor/zlib/deflate.h",
    "21f4ea0973dab272fb26e93305ccf8628c8dc07e6c5df09a9861825b1920ba5d",
  ],
  [
    "native/png/vendor/zlib/inffast.c",
    "f96787a11bb7131ffd2221fb40db27f6a5a1dfb12f59c0bc388807010749c34a",
  ],
  [
    "native/png/vendor/zlib/inffast.h",
    "05cc5dc9ff1da7b8b52a4bd8bda0d8a5c236a2f39efe84b941516ea13857e6c5",
  ],
  [
    "native/png/vendor/zlib/inffixed.h",
    "fd7c4b1dbdacb283421d0675744aaecda44e840e183b5131448bac94564f6adb",
  ],
  [
    "native/png/vendor/zlib/inflate.c",
    "c91ab7595ba8ef11030af76a614fc3138d0ec4cf995f171a9f435e19b1e6d7bc",
  ],
  [
    "native/png/vendor/zlib/inflate.h",
    "7c58a1d5b5bd553493d58431c4dac031f99fb4b6c9890cc11ceab22d08e6bc2e",
  ],
  [
    "native/png/vendor/zlib/inftrees.c",
    "7ab9c04acc2e9888c8c1fddefc730a850f69a3d80a7a702433a35383e36efa9c",
  ],
  [
    "native/png/vendor/zlib/inftrees.h",
    "97897f41e5d55b426b106c230111e99fec44cd5197a71e6a3750d2e7e17b16bc",
  ],
  [
    "native/png/vendor/zlib/trees.c",
    "8807b9f4075fd7f0322361359bfd5001e2c3430a7f17aede8ae26c642892d5f8",
  ],
  [
    "native/png/vendor/zlib/trees.h",
    "bb0a9d3ca88ee00c81adb7c636e73b97085f6ef1b52d6d58edbe2b6dc3adeb4d",
  ],
  [
    "native/png/vendor/zlib/zconf.h",
    "1e91041e94e3f13a12b770be849c4c674e37caddf94e37acddf853bb54a09adf",
  ],
  [
    "native/png/vendor/zlib/zlib.h",
    "2c404dcaa08709c2a129aea18f3dad4fb5acc5cb52ef12b6223bf8e78c195801",
  ],
  [
    "native/png/vendor/zlib/zutil.c",
    "c195fe0ff472545b231542ab6a633a97117710cea64f98c5d468775ed89eff55",
  ],
  [
    "native/png/vendor/zlib/zutil.h",
    "a12243cc6d338ffad0c8e3500fbc05bc7fdcdc25a469393b1c2f7e5df307fff3",
  ],
]);
function observed(fn) {
  let p;
  try {
    p = Promise.resolve(fn());
  } catch (e) {
    p = Promise.reject(e);
  }
  p = p.catch((e) => {
    throw fixedErrors.has(e) ? e : fail("CAPABILITY_UNAVAILABLE");
  });
  void p.catch(() => {});
  return p;
}
async function listFiles(base) {
  const out = [];
  for (const entry of await readdir(join(root, base), {
    withFileTypes: true,
  })) {
    const p = base + "/" + entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(p)));
    else if (entry.isFile()) out.push(p);
    else throw fail("SOURCE_MISMATCH");
  }
  return out;
}
async function verifyCapsule() {
  // Compare every re-capture to THIS original trusted manifest, never reset it
  // after awaited tools. Not atomic proof against malicious concurrent ABA edits.
  for (const [p, pin] of TRUSTED_PINS) {
    const path = join(root, p);
    const stat = await lstat(path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (await fileHash(path)) !== pin
    )
      throw fail("SOURCE_MISMATCH");
  }
  const files = await listFiles("native/png");
  if (
    files.some((p) => !TRUSTED_PINS.has(p)) ||
    files.length !==
      [...TRUSTED_PINS.keys()].filter((p) => p.startsWith("native/png/")).length
  )
    throw fail("SOURCE_MISMATCH");
  const profile = JSON.parse(
    await readFile(join(root, "native/png/config/build-profile.json"), "utf8"),
  );
  if (
    profile.compiler.path !== CC ||
    profile.units.length !== 25 ||
    profile.nativeExecution !== "CAPABILITY_UNAVAILABLE"
  )
    throw fail("CAPABILITY_UNAVAILABLE");
  return profile;
}
// Tools only: fixed internal command/arguments. Never called with a candidate.
async function capture(command, args, record, label) {
  if (owned.size) throw fail("TOOL_BUSY");
  const ref = { child: null };
  owned.add(ref);
  const start = performance.now(),
    deadline = start + WALL;
  const chunks = { stdout: Buffer.alloc(MAX), stderr: Buffer.alloc(MAX) },
    used = { stdout: 0, stderr: 0 };
  let status = null,
    exitObserved = false,
    processClosed = false,
    exitCode = null,
    signal = null,
    closed = { stdout: false, stderr: false },
    settled = false,
    resolveDone,
    rejectDone,
    timer,
    settlement;
  const done = new Promise((a, b) => {
    resolveDone = a;
    rejectDone = b;
  });
  void done.catch(() => {});
  const fence = (code) => {
    status ??= code;
    if (!exitObserved && ref.child) {
      try {
        ref.child.kill("SIGKILL");
      } catch {}
    }
  };
  const check = () => {
    if (exitObserved && processClosed && closed.stdout && closed.stderr) {
      if (performance.now() >= deadline) fence("WALL_TIMEOUT");
      clearTimeout(timer);
      clearTimeout(settlement);
      if (!settled) {
        settled = true;
        owned.delete(ref);
        resolveDone();
      }
    }
  };
  const onData = (name, b) => {
    if (performance.now() >= deadline) fence("WALL_TIMEOUT");
    const keep = Math.min(b.length, MAX - used[name]);
    b.copy(chunks[name], used[name], 0, keep);
    used[name] += keep;
    if (b.length > keep) fence("OUTPUT_LIMIT");
  };
  timer = setTimeout(() => {
    fence("WALL_TIMEOUT");
    settlement = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectDone(fail("CLEANUP_UNCONFIRMED"));
      }
    }, 1000);
  }, WALL);
  try {
    ref.child = spawn(command, args, {
      shell: false,
      env: {},
      stdio: ["ignore", "pipe", "pipe"],
    });
    ref.child.on("error", () => fence("TOOL_FAILED"));
    ref.child.on("exit", (code, sig) => {
      if (performance.now() >= deadline) fence("WALL_TIMEOUT");
      exitObserved = true;
      exitCode = code;
      signal = sig;
      check();
    });
    ref.child.on("close", () => {
      processClosed = true;
      check();
    });
    for (const name of ["stdout", "stderr"]) {
      ref.child[name].on("data", (b) => onData(name, b));
      ref.child[name].on("error", () => fence("TOOL_FAILED"));
      ref.child[name].on("close", () => {
        closed[name] = true;
        check();
      });
    }
  } catch {
    fence("TOOL_FAILED"); /* no invented exit/pipe evidence */
  }
  await done;
  if (exitCode !== 0 || signal) status ??= "TOOL_FAILED";
  const raw = {
    stdout: chunks.stdout.subarray(0, used.stdout),
    stderr: chunks.stderr.subarray(0, used.stderr),
  };
  for (const name of ["stdout", "stderr"])
    await writeFile(join(record.directory, label + "." + name), raw[name], {
      mode: 0o600,
    });
  const receipt = freeze({
    label,
    status,
    exitCode,
    signal,
    exitObserved,
    processClosed,
    closedFds: { ...closed },
    allCapturedFdsClosed: closed.stdout && closed.stderr,
    wallMs: Math.ceil(performance.now() - start),
    stdoutBytes: used.stdout,
    stderrBytes: used.stderr,
    stdoutSha256: hash(raw.stdout),
    stderrSha256: hash(raw.stderr),
    argvSha256: hash(JSON.stringify([command, ...args])),
  });
  record.tools.push(receipt);
  return { receipt, raw };
}
function cleanup(record) {
  if (record.cleanupPromise) return record.cleanupPromise;
  if (record.busy || owned.size)
    return Promise.reject(fail("CLEANUP_UNCONFIRMED"));
  if (record.cleanupDone) return Promise.resolve();
  // A rejected deletion is sticky: never release lease on a repeated call.
  if (record.cleanupFailed) return Promise.reject(fail("CLEANUP_UNCONFIRMED"));
  // Install the flight before rm can run/await/reenter. All concurrent and
  // later callers join this same result, including a sticky deletion failure.
  record.cleanupPromise = Promise.resolve().then(async () => {
    try {
      if (record.directory)
        await rm(record.directory, { recursive: true, force: true });
    } catch {
      record.cleanupFailed = true;
      throw fail("CLEANUP_UNCONFIRMED");
    }
    record.cleanupDone = true;
    retained.delete(record);
    if (activeOwner === record) activeOwner = null;
  });
  void record.cleanupPromise.catch(() => {});
  return record.cleanupPromise;
}
async function collectStatic(record, profile) {
  const units = [];
  for (let i = 0; i < profile.units.length; i++) {
    const unit = profile.units[i],
      stem = "unit-" + i;
    const llvm = await readFile(join(record.directory, stem + ".ll"), "utf8");
    let stack;
    try {
      stack = await readFile(join(record.directory, stem + ".su"), "utf8");
    } catch (e) {
      // clang omits .su for a configuration-excluded, function-free unit.
      // Only actual IR with ZERO definitions permits that specific absence.
      if (e.code === "ENOENT" && !/^define /m.test(llvm)) stack = "";
      else throw fail("STATIC_INVENTORY_INCOMPLETE");
    }
    const symbols = [],
      globals = [];
    let current;
    for (const line of llvm.split("\n")) {
      if (line.startsWith("define ")) {
        const match = line.match(/@([^ (]+)\(/);
        current = {
          symbol: match?.[1] ?? "UNKNOWN",
          directCalls: [],
          indirectCallSites: 0,
        };
        symbols.push(current);
      } else if (line === "}") current = null;
      if (current && /\b(call|invoke)\b/.test(line)) {
        const direct = line.match(/\b(?:call|invoke)\b.*?@([^ (]+)\(/);
        if (direct) {
          if (!current.directCalls.includes(direct[1]))
            current.directCalls.push(direct[1]);
        } else current.indirectCallSites++;
      }
      if (line.startsWith("@") && / = .*\b(constant|global)\b/.test(line))
        globals.push({
          symbol: line.slice(1, line.indexOf(" =")),
          kind: /\bconstant\b/.test(line) ? "readonly" : "mutable",
          irSha256: hash(line),
          declaration:
            line.length < 1024
              ? line
              : line.slice(0, 200) + " [bounded prefix; full IR retained]",
        });
    }
    units.push({
      unit,
      objectSha256: await fileHash(join(record.directory, stem + ".o")),
      preprocessedSha256: await fileHash(join(record.directory, stem + ".i")),
      llvmSha256: hash(llvm),
      stackUsageSha256: hash(stack),
      stackUsage: stack.trim().split("\n").filter(Boolean),
      symbols,
      globals,
    });
  }
  await writeFile(
    join(record.directory, "static-inventory.json"),
    JSON.stringify({ units }, null, 2) + "\n",
    { mode: 0o600 },
  );
  return {
    units,
    sha256: await fileHash(join(record.directory, "static-inventory.json")),
  };
}
async function buildStatic(record, profile) {
  if (
    record.busy ||
    record.built ||
    record.cleanupPromise ||
    record.cleanupDone ||
    record.failed
  )
    throw fail("CAPABILITY_UNAVAILABLE");
  record.busy = true;
  try {
    if (process.platform !== "darwin" || process.arch !== "arm64")
      throw fail("CAPABILITY_UNAVAILABLE");
    await verifyCapsule();
    if ((await fileHash(CC, 256 * 1024 * 1024)) !== profile.compiler.sha256)
      throw fail("COMPILER_MISMATCH");
    for (const [p, pin] of Object.entries(profile.sdk.headers))
      if ((await fileHash(join(profile.sdk.path, "usr/include", p))) !== pin)
        throw fail("SDK_MISMATCH");
    for (const [p, pin] of Object.entries(profile.sdk.identityFiles))
      if ((await fileHash(join(profile.sdk.path, p))) !== pin)
        throw fail("SDK_MISMATCH");
    record.directory = await mkdtemp("/private/tmp/cingcing-png-static-");
    await chmod(record.directory, 0o700);
    const tool = async (command, args, label) => {
      if (record.tools.length >= 128) throw fail("TOOL_LIMIT");
      const r = await capture(command, args, record, label);
      if (r.receipt.status)
        throw fail(
          r.receipt.status === "WALL_TIMEOUT"
            ? "WALL_TIMEOUT"
            : "STATIC_BUILD_FAILED",
        );
      return r;
    };
    const cc = await tool(CC, ["--version"], "compiler");
    const os = await tool("/usr/bin/sw_vers", ["-productVersion"], "os");
    const build = await tool("/usr/bin/sw_vers", ["-buildVersion"], "os-build");
    await verifyCapsule();
    const base = [
      ...profile.baseFlags,
      "-isysroot",
      profile.sdk.path,
      ...profile.includeDirectories.flatMap((p) => ["-I", join(root, p)]),
    ];
    await tool(
      CC,
      [
        ...base,
        ...profile.pngFlags,
        "-dM",
        "-E",
        join(root, "native/png/vendor/libpng/png.c"),
        "-o",
        join(record.directory, "macros.txt"),
      ],
      "macros",
    );
    const macroBytes = await readFile(join(record.directory, "macros.txt"));
    if (macroBytes.length > ARTIFACT_MAX) throw fail("ARTIFACT_LIMIT");
    const macroMap = new Map(
      macroBytes
        .toString("utf8")
        .split("\n")
        .map((l) => {
          const m = l.match(/^#define (\w+)(?: (.*))?$/);
          return m ? [m[1], m[2] ?? ""] : ["", ""];
        }),
    );
    for (const p of profile.forbiddenMacros)
      if (macroMap.has(p)) throw fail("CONFIG_MISMATCH");
    for (const [p, v] of Object.entries(profile.requiredMacros))
      if (macroMap.get(p) !== v) throw fail("CONFIG_MISMATCH");
    const objects = [];
    for (let i = 0; i < profile.units.length; i++) {
      await verifyCapsule();
      const unit = profile.units[i],
        input = join(root, unit),
        out = join(record.directory, "unit-" + i),
        flags = unit.startsWith("native/png/vendor/libpng/")
          ? profile.pngFlags
          : [];
      await tool(
        CC,
        [...base, ...flags, "-E", input, "-o", out + ".i"],
        "preprocess-" + i,
      );
      await tool(
        CC,
        [...base, ...flags, "-c", input, "-o", out + ".o"],
        "object-" + i,
      );
      await tool(
        CC,
        [...base, ...flags, "-S", "-emit-llvm", input, "-o", out + ".ll"],
        "ir-" + i,
      );
      objects.push(out + ".o");
    }
    await verifyCapsule();
    const binary = join(record.directory, "callback-candidate");
    await tool(
      CC,
      [
        "-arch",
        "arm64",
        "-mmacosx-version-min=27.0",
        "-isysroot",
        profile.sdk.path,
        ...objects,
        ...profile.linkFlags,
        "-Wl,-map," + join(record.directory, "link-map.txt"),
        "-o",
        binary,
      ],
      "link",
    );
    const imports = await tool("/usr/bin/nm", ["-u", binary], "imports");
    const linked = await tool("/usr/bin/otool", ["-L", binary], "libraries");
    const sections = await tool("/usr/bin/size", ["-m", binary], "sections");
    await verifyCapsule();
    const inventory = await collectStatic(record, profile);
    record.built = true;
    record.evidence = freeze({
      version: 1,
      scope: "png_task1a_static_only",
      nativeExecutions: 0,
      codecQualified: false,
      allocationClosureQualified: false,
      baselineQualified: false,
      execution: "CAPABILITY_UNAVAILABLE",
      compiler: {
        sha256: profile.compiler.sha256,
        version: cc.raw.stdout.toString("utf8").trim(),
      },
      sdk: profile.sdk,
      node: process.version,
      os: os.raw.stdout.toString("utf8").trim(),
      build: build.raw.stdout.toString("utf8").trim(),
      arch: process.arch,
      sourceHashes: Object.fromEntries(TRUSTED_PINS),
      binarySha256: await fileHash(binary),
      macroSha256: hash(macroBytes),
      imports: imports.raw.stdout.toString("utf8"),
      linkedLibraries: linked.raw.stdout.toString("utf8"),
      sections: sections.raw.stdout.toString("utf8"),
      linkMapSha256: await fileHash(join(record.directory, "link-map.txt")),
      linkMap: await readFile(join(record.directory, "link-map.txt"), "utf8"),
      inventorySha256: inventory.sha256,
      projectInventory: inventory.units,
      unitCount: inventory.units.length,
      functionCount: inventory.units.reduce((n, u) => n + u.symbols.length, 0),
      globalCount: inventory.units.reduce((n, u) => n + u.globals.length, 0),
      tools: [...record.tools],
      unresolved: [
        "native_callback_fault_probes_deferred",
        "arena_worker_bootstrap_not_implemented",
        "native_execution_not_authorized",
        "framing_idat_decoder_palette_patch_absent",
        "indirect_call_and_storage_review_pending",
      ],
      platformInternals: "TRUSTED_UNQUANTIFIED",
    });
    await writeFile(
      join(record.directory, "static-evidence.json"),
      JSON.stringify(record.evidence, null, 2) + "\n",
      { mode: 0o600 },
    );
    return record.evidence;
  } catch (e) {
    record.failed = true;
    const refusal = fixedErrors.has(e) ? e : fail("CAPABILITY_UNAVAILABLE");
    record.failureEvidence = freeze({
      code: refusal.code,
      tools: [...record.tools],
      nativeExecutions: 0,
    });
    Object.defineProperty(refusal, "staticEvidence", {
      value: record.failureEvidence,
    });
    record.busy = false;
    // No deletion/release before actual physical tool disposal. Unknown refs
    // stay module-owned permanently, including after late callbacks.
    if (!owned.size) await cleanup(record);
    throw refusal;
  } finally {
    record.busy = false;
  }
}
export const PNG_CASES = freeze([
  "callback-create-destroy",
  "callback-zero",
  "callback-foreign-free",
  "callback-zlib-init",
  "callback-deferred-window",
  "callback-forbidden-fallback",
]);
export function createPngQualification(...args) {
  return observed(async () => {
    if (args.length) throw fail("CAPABILITY_UNAVAILABLE");
    if (activeOwner || owned.size) throw fail("TOOL_BUSY");
    // Check sources BEFORE reserving resources or invoking any compiler/tool.
    const profile = await verifyCapsule();
    if (activeOwner || owned.size) throw fail("TOOL_BUSY");
    const record = {
      directory: null,
      busy: false,
      built: false,
      failed: false,
      cleanupDone: false,
      cleanupFailed: false,
      cleanupPromise: null,
      tools: [],
      evidence: null,
    };
    activeOwner = record;
    retained.add(record);
    return Object.freeze({
      inspectCapsule: () =>
        freeze({
          scope: "png_task1a_static_only",
          nativeExecutions: 0,
          codecQualified: false,
          sourceCount: TRUSTED_PINS.size,
          sourceHashes: Object.fromEntries(TRUSTED_PINS),
          toolChildren: record.tools.length,
          execution: "CAPABILITY_UNAVAILABLE",
        }),
      buildStatic: (...a) =>
        observed(() => {
          if (a.length) throw fail("CAPABILITY_UNAVAILABLE");
          return buildStatic(record, profile);
        }),
      runCase: () =>
        observed(() => {
          throw fail("CAPABILITY_UNAVAILABLE");
        }),
      saveReport: () =>
        observed(() => {
          if (!record.evidence || record.cleanupDone)
            throw fail("CAPABILITY_UNAVAILABLE");
          return record.evidence;
        }),
      cleanup: () => observed(() => cleanup(record)),
    });
  });
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    if (process.argv.length !== 2) throw fail("CAPABILITY_UNAVAILABLE");
    const q = await createPngQualification();
    const result = await q.buildStatic();
    // Private output records bounded static facts only; never execute binary.
    process.stdout.write(
      JSON.stringify({
        scope: result.scope,
        unitCount: result.unitCount,
        toolChildren: result.tools.length,
        binarySha256: result.binarySha256,
        nativeExecutions: 0,
        execution: result.execution,
      }) + "\n",
    );
    await q.cleanup();
  } catch (e) {
    process.stderr.write(
      JSON.stringify({
        code: fixedErrors.has(e) ? e.code : "CAPABILITY_UNAVAILABLE",
        nativeExecutions: 0,
      }) + "\n",
    );
    process.exitCode = 1;
  }
}
