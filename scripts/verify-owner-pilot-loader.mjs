// Real installed worker loader, synthetic supervisor RPC. This independent
// preflight never registers a plugin, uses a consent token, or accesses a vault.
import assert from "node:assert/strict";
import {startInstalledLoader} from "./fixtures/installed-loader-client.mjs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  cp,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  realpath,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { buildOwnerCutoverEntry } from "./fixtures/build-owner-cutover-entry.mjs";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const lab = await realpath(process.argv[2]);
if (
  !/^\/private\/tmp\/cingcing-pilot-cutover-[\w.-]+$/.test(lab) ||
  (await lstat(lab)).mode % 512 !== 0o700
)
  throw Error("Wrong lab");
const dir = await mkdtemp(join(lab, "offline-")),
  home = join(dir, "home");
const state = join(home, ".local/share/cingcing");
await mkdir(state, { recursive: true, mode: 0o700 });
const original = join(lab, "home/.local/share/cingcing");
await writeFile(
  join(state, "state.json"),
  (await readFile(join(original, "state.json"), "utf8")).replaceAll(
    join(lab, "home"),
    home,
  ),
  { mode: 0o600 },
);
for (const file of ["conversations.sqlite", "credential-intents.json"]) {
  try {
    await copyFile(join(original, file), join(state, file));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
const loader =
  "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
const executable =
  "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper";
const candidate = join(dir, "candidate"),
  rollback = join(dir, "rollback");
await cp(join(lab, "rollback"), candidate, { recursive: true });
await cp(join(lab, "rollback"), rollback, { recursive: true });
await buildOwnerCutoverEntry({
  root,
  home,
  supervisor: process.pid,
  loader,
  candidate,
});
const start = (pluginRoot) => startInstalledLoader({pluginRoot, loader, executable, home, dir});
const handle = await start(candidate);
let ordinary;
try {
  let snapshot;
  for (let i = 0; i < 50; i++) {
    snapshot = await handle.call("snapshot");
    assert.ok(
      snapshot.result?.ownerPilotStartAvailable,
      JSON.stringify(snapshot.error),
    );
    if (snapshot.result.worker?.startup === "complete") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const match = await handle.call("inspect-owner-pilot", {
    projectId: "pilot-lab",
  });
  assert.equal(
    match.result?.status,
    "matched",
    JSON.stringify(match.error ?? match.result),
  );
  const denied = await handle.call("start-owner-pilot", {
    projectId: "pilot-lab",
  });
  assert.match(denied.error?.message ?? "", /试运行项目的飞书私聊连接不可用/);
  ordinary = await handle.call("rehearse-inbound");
  assert.ok(ordinary.result?.deliveryId, JSON.stringify(ordinary.error));
  assert.equal(
    (await handle.call("rehearse-inbound")).result.deliveryId,
    ordinary.result.deliveryId,
  );
  // The original legacy loader must refuse before Store/ports open.
  await assert.rejects(start(rollback), /另一个 Cingcing/);
  const port =
    49152 +
    (createHash("sha256")
      .update("cingcing-owner-v1\0" + state)
      .digest()
      .readUInt32BE() %
      16384);
  const peer = net.createServer();
  const busy = once(peer, "error");
  peer.listen({ port, host: "127.0.0.1", exclusive: true });
  assert.equal((await busy)[0].code, "EADDRINUSE");
} finally {
  await handle.stop();
}
await assert.rejects(lstat(join(state, "worker.lock")), { code: "ENOENT" });
const fallback = await start(rollback);
try {
  const snapshot = await fallback.call("snapshot");
  assert.ok(snapshot.result);
  assert.equal(snapshot.result.ownerPilotStartAvailable, undefined);
  await assert.rejects(start(candidate), /EEXIST/);
  assert.equal(
    (await fallback.call("start-owner-pilot", { projectId: "pilot-lab" })).error
      .code,
    "unknown_method",
  );
} finally {
  await fallback.stop();
}
// Simulate another atomic contender retaining the namespace even with no
// legacy lock. Known bind refusal must return the transitional legacy lock.
const occupied = net.createServer();
const port =
  49152 +
  (createHash("sha256")
    .update("cingcing-owner-v1\0" + state)
    .digest()
    .readUInt32BE() %
    16384);
await new Promise((resolve, reject) =>
  occupied
    .once("error", reject)
    .listen({ port, host: "127.0.0.1", exclusive: true }, resolve),
);
try {
  await assert.rejects(start(candidate), /Atomic namespace unavailable/);
  await assert.rejects(lstat(join(state, "worker.lock")), { code: "ENOENT" });
} finally {
  await new Promise((resolve) => occupied.close(resolve));
}
const stored = JSON.parse(await readFile(join(state, "state.json")));
assert.equal(
  stored.messages.filter(
    (m) => m.source?.messageId === "rehearsal-inbox-post-cutover",
  ).length,
  1,
);
assert.equal(
  stored.deliveries.filter((d) => d.id === ordinary.result.deliveryId).length,
  1,
);
console.log(
  JSON.stringify({
    loader,
    dir,
    panelMatched: true,
    startRefused: true,
    oracle: "synthetic-supervisor",
    legacyAndPortContendersRefused: true,
    rollbackPreservedDelivery: true,
  }),
);
