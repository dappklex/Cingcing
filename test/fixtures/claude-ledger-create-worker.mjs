// Review fixture: a process that begins the Claude ledger's creation through
// the real Core store and dies at one step of the procedure — SIGKILLed by
// its own hook, so no finally, no close and no flush runs. argv:
// <stateFile> <ledgerFile> <handover|-> <step> <markerFile>. Every step the
// procedure reaches is appended to the marker file synchronously before the
// kill, so the parent reads how far the process came.
import { appendFileSync } from "node:fs";
import { Store } from "../../src/core.mjs";
import { ensureClaudeLedger } from "../../src/managed-claude-ledger.mjs";

const [stateFile, file, handover, step, markerFile] = process.argv.slice(2);
const core = new Store(stateFile);
await core.load();
try {
  const result = await ensureClaudeLedger({
    file,
    core,
    handover: handover === "-" ? null : handover,
    crash(point) {
      appendFileSync(markerFile, point + "\n");
      if (point === step) process.kill(process.pid, "SIGKILL");
    },
  });
  appendFileSync(markerFile, "resolved " + JSON.stringify(result) + "\n");
} catch (error) {
  appendFileSync(markerFile, "refused " + (error.code ?? error.message) + "\n");
  process.exit(3);
}
