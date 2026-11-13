// Private parent IPC is the controller plane. Never expose it as an Agent tool.
import { chmodSync, lstatSync } from "node:fs";
let service, store, ownership;
let chain = Promise.resolve();
let closing;
function close() {
  return (closing ??= (async () => {
    await service?.close();
    store?.close();
    ownership?.close();
  })());
}
process.on("disconnect", () => {
  close().finally(() => process.exit(0));
});
process.on("message", (message) => {
  chain = chain
    .then(async () => {
      const { id, action, args = {} } = message ?? {};
      try {
        let result;
        if (action === "init" && !service) {
          if (Number(process.versions.node.split(".")[0]) < 24)
            throw new Error("unsupported_runtime");
          const { ConversationStore } = await import(
            "./conversation-store.mjs"
          );
          const { createContextService } = await import(
            "./context-service.mjs"
          );
          const { DatabaseSync } = await import("node:sqlite");
          const lockPath = args.databasePath + ".owner.sqlite";
          try {
            if (lstatSync(lockPath).isSymbolicLink())
              throw new Error("invalid_owner_file");
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          ownership = new DatabaseSync(lockPath);
          chmodSync(lockPath, 0o600);
          // An OS-backed lock releases on crash, avoiding stale PID-file races.
          ownership.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
          store = new ConversationStore(args.databasePath);
          service = await createContextService({ store });
          result = { endpoint: service.endpoint };
        } else if (!service) throw new Error("service_not_ready");
        else if (action === "registerAgent") result = store.registerAgent(args);
        else if (action === "registerChannel")
          result = store.registerChannel(args);
        else if (action === "append")
          result = store.append(args.scope, args.input);
        else if (action === "grant")
          result = service.grant(args.scope, args.options);
        else if (action === "revoke") result = service.revoke(args.token);
        else if (action === "revokeChannel")
          result = service.revokeChannel(args);
        else if (action === "close") {
          await close();
          result = true;
        } else throw new Error("unknown_control_action");
        if (process.connected)
          process.send({ id, result: result ?? null }, () => {
            if (action === "close") process.disconnect();
          });
      } catch {
        if (process.connected)
          process.send({ id, error: "context_control_failed" });
      }
    })
    .catch(() => {});
});
