import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  readdir,
  readFile,
  copyFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);

test("built worker imports in a clean ESM process without CommonJS globals", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Build separately: testing must never reload the enabled development plugin.
  await execute(process.execPath, ["scripts/build.mjs"], {
    env: { ...process.env, CINGCING_BUILD_DIR: dir },
  });
  const bundle = join(dir, "main.mjs");
  const probe = join(dir, "probe.mjs");
  await writeFile(
    probe,
    `import assert from 'node:assert/strict';\nassert.equal(typeof globalThis.__dirname,'undefined');\nconst plugin=await import(${JSON.stringify(pathToFileURL(bundle).href)});\nassert.equal(typeof plugin.default,'function');\nconsole.log('ESM bundle loaded');\n`,
  );
  const result = await execute(process.execPath, [probe]);
  assert.match(result.stdout, /ESM bundle loaded/);
});

test("reused package excludes planted private and stale docs and aligns manifest version", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-public-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { env: { ...process.env, CINGCING_BUILD_DIR: dir } };
  await execute(process.execPath, ["scripts/build.mjs"], options);
  await mkdir(join(dir, "docs/superpowers/plans"), { recursive: true });
  await writeFile(join(dir, "docs/acceptance.md"), "private stale report");
  await writeFile(
    join(dir, "docs/superpowers/plans/private.md"),
    "private stale plan",
  );
  await execute(process.execPath, ["scripts/build.mjs"], options);
  assert.deepEqual((await readdir(join(dir, "docs"))).sort(), [
    "architecture.md",
    "feishu-setup.md",
    "images",
    "install.md",
    "releasing.md",
    "troubleshooting.md",
    "usage.md",
  ]);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const manifest = JSON.parse(
    await readFile(join(dir, "orca-plugin.json"), "utf8"),
  );
  assert.equal(pkg.version, manifest.version);
});

test("build refuses a source root or unowned nonempty output without removing docs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-unowned-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs/keep.md"), "must survive");
  for (const out of [process.cwd(), dir, join(process.cwd(), "docs")]) {
    await assert.rejects(
      execute(process.execPath, ["scripts/build.mjs"], {
        env: { ...process.env, CINGCING_BUILD_DIR: out },
      }),
    );
  }
  assert.equal(
    await readFile(join(dir, "docs/keep.md"), "utf8"),
    "must survive",
  );
});

test("version mismatch fails before creating any output", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cingcing-version-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "scripts"));
  await copyFile("scripts/build.mjs", join(dir, "scripts/build.mjs"));
  await symlink(
    join(process.cwd(), "node_modules"),
    join(dir, "node_modules"),
    "dir",
  );
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ type: "module", version: "9.9.9" }),
  );
  await copyFile("orca-plugin.json", join(dir, "orca-plugin.json"));
  await assert.rejects(
    execute(process.execPath, [join(dir, "scripts/build.mjs")], {
      env: { ...process.env, CINGCING_BUILD_DIR: join(dir, "dist/package") },
    }),
    (error) => {
      assert.match(error.stderr, /version must match/);
      return true;
    },
  );
  await assert.rejects(readdir(join(dir, "dist")), { code: "ENOENT" });
});

test(
  "packaged independent context worker serves official MCP HTTP without source node_modules",
  { timeout: 15000 },
  async (t) => {
    if (Number(process.versions.node.split(".")[0]) < 24)
      return t.skip("Context service requires Node >=24");
    const { fork } = await import("node:child_process");
    const { Client } = await import(
      "@modelcontextprotocol/sdk/client/index.js"
    );
    const { StreamableHTTPClientTransport } = await import(
      "@modelcontextprotocol/sdk/client/streamableHttp.js"
    );
    const dir = await mkdtemp(join(tmpdir(), "cingcing-mcp-dist-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await execute(process.execPath, ["scripts/build.mjs"], {
      env: { ...process.env, CINGCING_BUILD_DIR: dir },
    });
    assert.equal((await readdir(dir)).includes("node_modules"), false);
    let id = 0;
    async function start() {
      const child = fork(join(dir, "context-worker.mjs"), [], {
        execArgv: [],
        cwd: dir,
        env: { PATH: process.env.PATH ?? "", LANG: "C.UTF-8" },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const pending = new Map();
      let stderr = "";
      child.stderr.on("data", (c) => {
        stderr += c;
      });
      child.on("message", (m) => {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        clearTimeout(p.timer);
        m.error
          ? p.reject(Error("Worker control failed"))
          : p.resolve(m.result);
      });
      child.on("exit", () => {
        for (const p of pending.values()) {
          clearTimeout(p.timer);
          p.reject(Error("Worker exited"));
        }
        pending.clear();
      });
      const control = (action, args = {}) =>
        new Promise((resolve, reject) => {
          const key = `request-${++id}`,
            timer = setTimeout(() => {
              pending.delete(key);
              reject(Error("Worker control timeout"));
            }, 2000);
          pending.set(key, { resolve, reject, timer });
          child.send({ id: key, action, args }, (e) => {
            if (e) {
              clearTimeout(timer);
              pending.delete(key);
              reject(Error("Worker send failed"));
            }
          });
        });
      let stopped = false;
      const close = async () => {
        if (stopped) return;
        stopped = true;
        await control("close").catch(() => {});
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise((r) => {
            child.once("exit", r);
            child.kill("SIGTERM");
          });
        }
      };
      t.after(close);
      const service = await control("init", {
        databasePath: join(dir, "ledger.sqlite"),
      });
      assert.ok(!stderr.includes("ERR_MODULE_NOT_FOUND"));
      return { ...service, control, close };
    }
    let worker = await start();
    const scope = { projectId: "fake", channelId: "group", agentId: "owner" };
    await worker.control("registerAgent", {
      projectId: "fake",
      agentId: "owner",
    });
    await worker.control("registerChannel", {
      ...scope,
      kind: "group",
      mainAgentId: "owner",
    });
    await worker.control("append", {
      scope,
      input: {
        sourceKey: "one",
        targetAgentId: "owner",
        actorId: "human",
        body: "FAKE_DIST_CONTEXT",
      },
    });
    const token = await worker.control("grant", { scope });
    const transport = new StreamableHTTPClientTransport(
      new URL(worker.endpoint + "/mcp"),
      { requestInit: { headers: { authorization: "Bearer " + token } } },
    );
    const client = new Client({ name: "dist-probe", version: "1" });
    t.after(() => client.close());
    await client.connect(transport);
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name),
      ["conversation_read", "message_get"],
    );
    assert.equal(
      (await client.callTool({ name: "conversation_read", arguments: {} }))
        .structuredContent.items[0].body,
      "FAKE_DIST_CONTEXT",
    );
    await worker.control("revoke", { token });
    await assert.rejects(
      client.callTool({ name: "conversation_read", arguments: {} }),
    );
    const old = await worker.control("grant", { scope });
    await client.close();
    await worker.close();
    worker = await start();
    const r = await fetch(worker.endpoint + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + old,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(r.status, 401);
  },
);
