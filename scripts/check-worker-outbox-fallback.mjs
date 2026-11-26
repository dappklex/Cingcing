import { resolve } from "node:path";
import { checkWorkerOutboxFallback } from "./release/worker-outbox-preflight.mjs";

const [state, target, ...rest] = process.argv.slice(2);
if (!state || !target || rest.length) {
  console.error(
    "Usage: node scripts/check-worker-outbox-fallback.mjs STATE_JSON TRUSTED_TARGET_MAIN_MJS",
  );
  process.exitCode = 2;
} else {
  try {
    console.log(
      JSON.stringify(
        checkWorkerOutboxFallback(resolve(state), resolve(target)),
      ),
    );
  } catch (error) {
    console.error(
      error.code === "WORKER_OUTBOX_FALLBACK_INCOMPATIBLE"
        ? error.message
        : "STOP BLOCKED: cannot read the current Core ledger. Keep the running plugin and verify the state.json path.",
    );
    process.exitCode = 1;
  }
}
