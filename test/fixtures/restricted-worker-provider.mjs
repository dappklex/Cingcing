// Imported only via the original fork fixture's --import. Fail closed on every
// spawn other than the two reviewed invocations. Neither invokes the native binary.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../../src/codex-restricted-app-server-profile.mjs";
import { fakeRestrictedStdio } from "../helpers/restricted-auth-stdio.mjs";

const self = fileURLToPath(import.meta.url);
if (process.argv[1] !== self) {
  const spawn = childProcess.spawn;
  childProcess.spawn = (path, argv, options) => {
    assert.equal(path, launch.executableIdentity.realpath);
    const probe = argv.length === 1;
    assert.deepEqual(argv, probe ? launch.probeArgv : launch.argv);
    return spawn(
      process.execPath,
      [
        self,
        probe ? "version" : "stdio",
        new URL(import.meta.url).searchParams.get("trace"),
        new URL(import.meta.url).searchParams.get("dropReply") ?? "",
      ],
      options,
    );
  };
  syncBuiltinESMExports();
} else if (process.argv[2] === "version") {
  process.stdout.write(launch.versionLine + "\n");
} else {
  assert.equal(process.env.CODEX_HOME, process.env.HOME);
  assert.equal(process.cwd(), join(process.env.HOME, "cwd"));
  const config = await readFile(join(process.env.HOME, "config.toml"), "utf8");
  const endpoint = JSON.parse(/^url = (.+)$/m.exec(config)[1]);
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const trace = {
    push(method) {
      appendFileSync(
        process.argv[3],
        JSON.stringify({ method, home: process.env.HOME }) + "\n",
      );
      if (process.argv[4] === method) process.exit(0);
    },
  };
  function afterChallenge(complete) {
    const marker = process.argv[3] + ".verified";
    let waiting = true;
    function check() {
      if (waiting && existsSync(marker)) {
        waiting = false;
        watcher.close();
        complete();
      }
    }
    const watcher = watch(dirname(marker), check);
    check();
  }
  const fake = fakeRestrictedStdio(
    false,
    { cwd: process.cwd(), env: process.env },
    trace,
    endpoint,
    afterChallenge,
  );
  fake.stdout.pipe(process.stdout);
  for await (const line of createInterface({ input: process.stdin }))
    fake.stdin.write(line);
}
