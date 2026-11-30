import test from "node:test";
import assert from "node:assert/strict";
import { ownerPreparationError } from "../ui/owner-preparation-error.mjs";

test("panel prints only bounded preparation categories from either plugin error envelope", () => {
  const raw="synthetic-private-account@example.invalid";
  for (const [code, text] of [
    ["pilot_feishu_unavailable",/本项目重新连接/], ["OWNER_ACCOUNT_FEISHU_CHANGED",/本项目重新连接/],
    ["pilot_predecessor_unconfirmed",/前序试验的结清回执/],
    ["OWNER_ACCOUNT_OBSERVATION_INVALID",/订阅账户与远端工作区/],
    ["pilot_site_roster_changed",/交接、进程身份或项目名单/],
    ["pilot_site_identity_changed",/交接、进程身份或项目名单/],
    ["pilot_handoff_unconfirmed",/交接、进程身份或项目名单/],
    ["pilot_approval_unconfirmed",/原私聊决定/],
    ["new_error",/查看运行状态/],
  ]) for (const e of [{code,message:raw},{requestCode:code,message:raw},{code:"plugin_request_failed",message:raw+" ("+code+")"}]) {
    assert.match(ownerPreparationError(e), text);
    assert.ok(!ownerPreparationError(e).includes(raw));
  }
});
