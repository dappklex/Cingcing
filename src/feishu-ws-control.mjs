// Fixed projections for control callbacks carried by the owned Feishu Worker.
import { types } from "node:util";

export const unverifiedCardClickText =
  "无法核对原卡片，本次点击未执行。请以项目中的最新记录为准。";

export const unverifiedCardClickResponse = () => ({
  toast: { type: "warning", content: unverifiedCardClickText },
});

const plain = (v) =>
  v &&
  typeof v === "object" &&
  !types.isProxy(v) &&
  Object.getPrototypeOf(v) === Object.prototype;
const field = (v, key) =>
  plain(v) ? Object.getOwnPropertyDescriptor(v, key)?.value : undefined;
const string = (v, bytes) =>
  typeof v === "string" &&
  v.isWellFormed() &&
  !v.includes("\0") &&
  Buffer.byteLength(v) <= bytes;
const id = (v) => string(v, 512) && Boolean(v.trim());
function fields(v, required, optional = []) {
  return (
    plain(v) &&
    Reflect.ownKeys(v).every(
      (key) =>
        (required.includes(key) || optional.includes(key)) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(v, key), "value"),
    ) &&
    required.every((key) => Object.hasOwn(v, key))
  );
}
// Disconnect observations carry fixed facts only, never SDK logger arguments.
const disconnectTimes = [
  "lastPingAt", "lastPongAt", "watchdogElapsedMs", "watchdogWallElapsedMs",
];
export function isFeishuWsDisconnect(value) {
  return (
    fields(value, ["reason", "at", ...disconnectTimes]) &&
    ["heartbeat_timeout", "socket_closed"].includes(value.reason) &&
    Number.isSafeInteger(value.at) && value.at >= 0 &&
    disconnectTimes.every((key) =>
      value[key] === null || (Number.isSafeInteger(value[key]) && value[key] >= 0)) &&
    (value.reason === "heartbeat_timeout" ||
      (value.watchdogElapsedMs === null && value.watchdogWallElapsedMs === null))
  );
}
const cardKeys = ["eventId", "actorId", "chatId", "messageId"];
const commentKeys = [
  "eventId",
  "actorId",
  "fileToken",
  "fileType",
  "commentId",
];
function card(event) {
  if (
    !fields(event, [...cardKeys, "value", "formValue"]) ||
    !cardKeys.every((key) => id(event[key])) ||
    !fields(event.value, ["projectId", "decisionId", "version"], ["choice"]) ||
    !id(event.value.projectId) ||
    !id(event.value.decisionId) ||
    !Number.isSafeInteger(event.value.version) ||
    event.value.version < 1 ||
    (Object.hasOwn(event.value, "choice") && !id(event.value.choice)) ||
    !plain(event.formValue)
  )
    return false;
  const formKeys = Reflect.ownKeys(event.formValue);
  // Native cards emit at most three indexed questions.
  return (
    formKeys.length <= 6 &&
    formKeys.every(
      (key) =>
        typeof key === "string" &&
        /^(?:answer|choice)_[0-2]$/.test(key) &&
        string(field(event.formValue, key), 4000),
    )
  );
}
function comment(event) {
  return (
    fields(event, [...commentKeys, "isMentioned"], ["replyId"]) &&
    commentKeys.every((key) => id(event[key])) &&
    typeof event.isMentioned === "boolean" &&
    (!Object.hasOwn(event, "replyId") ||
      event.replyId === null ||
      string(event.replyId, 512))
  );
}
export function isFeishuWsControl(type, event) {
  return type === "card-event"
    ? card(event)
    : type === "comment-event" && comment(event);
}

export function parseFeishuWsControl(type, raw) {
  const eventId = field(raw, "event_id");
  let event;
  if (type === "card-event") {
    const context = field(raw, "context"),
      action = field(raw, "action");
    event = {
      eventId,
      actorId: field(field(raw, "operator"), "open_id"),
      chatId: field(context, "open_chat_id") ?? field(raw, "open_chat_id"),
      messageId:
        field(context, "open_message_id") ?? field(raw, "open_message_id"),
      value: field(action, "value"),
      formValue: field(action, "form_value") ?? {},
    };
  } else if (type === "comment-event") {
    const meta = field(raw, "notice_meta"),
      replyId = field(raw, "reply_id");
    event = {
      eventId,
      actorId: field(
        field(meta, "from_user_id") ?? field(raw, "user_id"),
        "open_id",
      ),
      fileToken: field(raw, "file_token") ?? field(meta, "file_token"),
      fileType: field(raw, "file_type") ?? field(meta, "file_type"),
      commentId: field(raw, "comment_id"),
      ...(replyId === undefined ? {} : { replyId }),
      isMentioned: Boolean(
        field(raw, "is_mentioned") ??
          field(meta, "is_mentioned") ??
          field(raw, "is_mention"),
      ),
    };
  }
  if (!isFeishuWsControl(type, event))
    throw Error("Invalid Feishu control event");
  // Copy only own validated values. SDK objects cannot contribute toJSON.
  if (type === "card-event") {
    event.value = { ...event.value };
    event.formValue = { ...event.formValue };
  }
  return event;
}
