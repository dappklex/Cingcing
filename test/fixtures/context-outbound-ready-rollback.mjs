// Fail inside the original terminal transaction after its outbox insert.
import { DatabaseSync } from "node:sqlite";

const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...args) {
  if (
    sql.startsWith(
      "INSERT INTO managed_deliveries(outbox_id,logical_key,runtime_owner,dispatch,target_digest",
    )
  ) {
    process.send({ fixtureFault: "outbound-rollback" });
    throw new Error("Synthetic terminal delivery insert failure");
  }
  return Reflect.apply(prepare, this, [sql, ...args]);
};
