#!/usr/bin/env node
import { readFile } from "node:fs/promises";

if (process.argv.includes("--help")) {
  console.log(
    "Cingcing：node cli.mjs --connection /project/.cingcing/connection.json < action.json\nJSON actions: send, send-image (path, replyTo), send-file (path, replyTo, deliveryKey), publish-document (path, title, replyTo?, deliveryKey?, chatId?), report-policy (mode: document|chat), resume-document (messageId), inspect-document (messageId), decide, notify (notificationId, status: executing|idle|waiting_decision|blocked, text), history, policy, schedule, resolve, reply-comment, create-project.\nSEND 回执保留实际 status；queued 时 queue.reason 解释当前阻塞，queue.nextPolicyEligibleAt 仅为快照不变时的策略允许时间（null 表示未知），不保证实际发送时间；sent/uncertain 不代表排队。",
  );
} else {
  try {
    const index = process.argv.indexOf("--connection");
    if (index < 0 || !process.argv[index + 1])
      throw new Error("需要 --connection 文件路径。");
    const config = JSON.parse(await readFile(process.argv[index + 1], "utf8"));
    const url = new URL(config.endpoint);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.username ||
      url.password
    )
      throw new Error("连接地址必须是本机 loopback。");
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 60000) throw new Error("输入过大。");
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const response = await fetch(new URL("/v1/action", url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify({ ...input, projectId: config.projectId }),
      signal: AbortSignal.timeout(120000),
    });
    const result = await response.json();
    if (!result.ok) throw new Error(result.error || "操作失败。");
    console.log(JSON.stringify(result.result, null, 2));
  } catch (error) {
    console.error(
      error.code === "ECONNREFUSED" || error.message === "fetch failed"
        ? "通讯服务离线，请打开 Orca 并启用 Cingcing 插件。"
        : error.message,
    );
    process.exitCode = 1;
  }
}
