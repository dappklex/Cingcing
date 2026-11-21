// Repository operator entry. No background polling, sends or mailbox acknowledgements.
import { OrcaAdapter } from "../src/orca.mjs";
import { inspectWorkerIncident } from "../src/agent-disconnect.mjs";
const [dispatchId, ...args] = process.argv.slice(2);
try {
  const options = {};
  while (args.length) {
    const name = { "--request": "requestMessageId", "--after": "after" }[
      args.shift()
    ];
    if (
      !["requestMessageId", "after"].includes(name) ||
      Object.hasOwn(options, name) ||
      !args.length
    )
      throw Error("invalid incident selector");
    options[name] = args.shift();
  }
  console.log(
    JSON.stringify(
      await inspectWorkerIncident(new OrcaAdapter(), dispatchId, options),
    ),
  );
} catch (e) {
  console.error(
    [
      "worker identity unavailable",
      "invalid incident cursor",
      "invalid incident selector",
    ].includes(e?.message)
      ? e.message
      : "worker observation unavailable",
  );
  process.exitCode = 1;
}
