// Synthetic IPC peer: never opens production state or a provider connection.
import { DatabaseSync } from "node:sqlite";
import { ConversationStore } from "../../src/conversation-store.mjs";
const [mode, file] = process.argv.slice(2);
const send = (value) => process.send(value);
if (mode.startsWith("hold-")) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=5000; BEGIN EXCLUSIVE");
  db.exec(
    mode === "hold-ddl"
      ? "CREATE TABLE lock_added(value TEXT)"
      : "UPDATE lock_probe SET value=value+1",
  );
  send({ phase: "locked" });
  process.once("message", () => {
    db.exec("COMMIT");
    db.close();
    process.disconnect();
  });
} else if (mode === "probe") {
  const db = new DatabaseSync(file);
  let outcome = "unlocked";
  try {
    db.prepare("PRAGMA user_version").get();
  } catch (error) {
    if (error.errcode === 5) outcome = "locked";
    else throw error;
  }
  db.close();
  send({ outcome });
  process.disconnect();
} else {
  const prepare = DatabaseSync.prototype.prepare,
    exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql === "PRAGMA user_version") send({ phase: "reading" });
    return prepare.call(this, sql);
  };
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "COMMIT") send({ phase: "commit" });
    return exec.call(this, sql);
  };
  try {
    const start = performance.now(),
      store = new ConversationStore(file);
    store.close();
    send({ outcome: "opened", elapsed: performance.now() - start });
    process.disconnect();
  } catch (error) {
    console.error(
      JSON.stringify({
        code: error.code,
        errcode: error.errcode,
        message: error.message,
      }),
    );
    send({ outcome: "error", code: error.code, errcode: error.errcode });
    process.exitCode = 1;
    process.disconnect();
  }
}
