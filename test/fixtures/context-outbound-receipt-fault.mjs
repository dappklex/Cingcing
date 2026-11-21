// A child-local fault in the real receipt transaction. It neither opens
// another database nor changes the child schema, kernel, or wire observations.
import { DatabaseSync } from "node:sqlite";

const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...args) {
  if (sql.startsWith("UPDATE managed_deliveries SET state='sent',"))
    throw new Error("Synthetic receipt storage fault");
  return Reflect.apply(prepare, this, [sql, ...args]);
};
