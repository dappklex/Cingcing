# 故障排查

先判断消息停在哪一层，再核对桌面和飞书。**状态不明确时不要盲目重发指令、重建应用或清除运行锁。**

| 面板状态        | 能确认的事实                 | 下一步                                        |
| --------------- | ---------------------------- | --------------------------------------------- |
| 已收到          | 插件记录了飞书输入           | 检查目标终端和后续投递状态；不代表 Agent 已读 |
| 待投递 / 投递中 | 本地排队或正在发送           | 保持宿主在线，等待明确回执                    |
| 输入已接收      | 宿主确认输入提交             | 检查该原会话；不等于开始执行或完成            |
| 已开始执行      | 可确认对应回合已启动         | 等待显式回复或完成证据                        |
| 已发送          | 外发消息取得平台回执         | 到对应聊天核对；不代表人已阅读                |
| 媒体未投递      | 已识别非文字输入但未提交模型 | 查看原聊天提示；当前视觉输入未上线            |
| 受阻            | 当前约束或目标不可用         | 检查项目暂停、归档、暂缓、会话状态和权限      |
| 需核对          | 超时、中断等使结果不确定     | 人工核对两端后再决定是否重试                  |

## 安装失败

`--dry-run` 不执行命令；`--prepare-only` 仍需要 npm 和 Orca，且会联网安装依赖。确认 Node.js 22+、npm、目标 Orca 版本和 PATH，必要时通过 `ORCA_CLI_COMMAND` 指定完整可执行文件路径。不要把带参数的命令字符串放入该变量。脚本不会自动切换另一套 Orca。

退出 3 是人工授权关卡。审阅平台输出后显式提供 `--approve '<fingerprint>'`，不能由自动化猜测或提取。其他命令失败查看显示的失败步骤；超时或中断先核对插件管理界面，避免重复安装。输出目录非空且没有 Cingcing 构建标记时，选用新建的空目录；不要删除用户目录来绕过保护。

## 重复 worker 与运行锁

先核对是否同时启用了开发 watch、安装版或另一 Orca 实例。停用重复来源，确认原 worker 已退出后再启用单个实例。安装器不自动杀进程、卸载开发版或移除锁。保留 state.json 和 secrets，不要为了启动新实例清空身份和历史。

## 飞书离线或没有输入

检查机器人能力、应用发布状态、可用范围、长连接、实际获批权限与 `im.message.receive_v1`。卡片无响应则检查 `card.action.trigger`。确认 owner open_id 属于当前应用。群聊必须在白名单，且由绑定 owner @ 机器人；其他人不会被当作 owner。

授权链接过期但飞书应用已创建时，改用已有应用接入；超时不等于创建失败。入站图片、富文本、语音目前不会执行；通过准入的已识别类型会记录媒体未投递并提示，不会把 caption 当作已收到图片。收件补取只能由管理员明确操作，插件不会自动扫描历史并重放。

## 终端有结果但飞书没有回复

检查原会话是否仍存在、是否有可证明完成的对应回合，以及原生同步状态。已支持的 Codex/Pi 日志可补转明确完成的历史结果，但未知 schema、压缩/分叉或缺失关联仍可能无法补转；让负责人通过 CLI 使用原交付 ID 显式回复。不要重跑已经完成的任务。

内部原生读取接口与 Orca 版本有关；升级后出现同步不可用，可在面板使用「重试问题与回复同步」检查恢复。原生问题仅支持 Codex。工具执行授权必须回桌面处理。结构化 Chat 会话 ID 不能替代终端 handle。

## CLI、附件或跟进异常

CLI 离线时确认 Orca 与插件 worker 在线，使用当前项目连接文件；连接令牌不能跨项目。附件需要实际项目内文件、支持格式、满足大小限制及上传权限；返回结果不明时先查飞书，不能盲目重新上传。

主动进展延迟时检查上海时区免打扰、每日预算、暂缓、暂停/归档和独立检查/汇报/催办设置。到期检查只唤醒负责人，不保证自动发消息。直接请求的回复和决策有不同发送约束，见[使用指南](usage.md)。

## 提交问题

公开 issue 只写复现步骤、Node/Orca/系统版本、匿名化状态和错误码。删除 App Secret、能力令牌、open_id/chat_id、项目路径、会话内容、授权 URL 和私人截图。疑似安全问题按 [SECURITY.md](../SECURITY.md) 私下报告。

## 只读核对发件 TIMEOUT

操作员诊断 handler `inspect-outbound({ id, messageId, pageToken? })` 的 `messageId`
是本地 outbound 记录 ID。接口从该记录的 `attemptedAt`、固定 target 和原始回复
来源推导目的会话；不接收 caller 提供的 chatId、时间或任意远端 message ID。
只允许当前已连接项目的 client，回复私聊必须有本项目已接收交付的 owner 来源；
没有 replyTo 时，owner 私聊需要记录中的明确 ownerId 和本地已证实的 owner 入站私聊。
群必须仍在本项目 allowlist。无法确认原来源、当前 bot/app、target 或目的地会 typed 拒绝。

```js
inspect-outbound({ id: "project-id", messageId: "local-outbound-id" })
// 下一页仅使用此响应的 opaque pageToken，绑定同一项目、记录和发送尝试。
inspect-outbound({ id: "project-id", messageId: "local-outbound-id", pageToken })
```

查询窗口固定为发送尝试前 120 秒至后 300 秒，每次最多读取一页 50 条，最多 5 页；
每次读取超时 5 秒，远端响应最多 512 KiB，候选文本最多展示 1000 字符并标明截断。
分页 token 单次使用、5 分钟失效、仅保存在当前 worker 内存中，最多保存 100 个；
不会把飞书原始 page_token 暴露给 caller。分页不能更换项目、outbound、attempt、连接或权限。
项目 app/owner/绑定/target/原始来源/群权限在 SDK 实际调用前及 await 后都会重新核对；
变更时丢弃结果。授权检查使用 Store 每次成功提交推动的不回退 epoch：即使群权限、
owner/app 或 target 被撤销后恢复到相同值，pending read 和旧分页 token 仍会失效；
不能靠最终字段相等恢复旧查询。同 target rebind 也会撤销旧 proof。重新授权后可以
发起全新只读查询，不能沿用旧 cursor。每个 worker 在 load 后仅创建一个共享
`createAuthorityTracker(store)`，pending read 与其 cursor 绑定同一 opaque proof，
在实际 SDK 调用前及 await 后断言，关闭时同步 close；`AUTHORITY_CHANGED` 固定脱敏为
`CONTEXT_CHANGED`，不暴露上游文字。宿主关闭后旧 handler 不再查询。

返回 `status: "observed_unconfirmed"`，仅包含同一 chat、同一当前 app_id 机器人、
指定时间窗且未删除的远端候选。不同 bot、用户、其它 chat 及窗口外消息均不返回。
候选的同文或时间接近只能供人工观察，不能证明它就是此次发送；空结果、分页未完、
权限错误或 TIMEOUT 也不能证明消息没发出。此 SDK 的 list/get 回读类型不含发送幂等
uuid，因此诊断始终保留“投递未确认”，不会写 messages/deliveries，不重试、不发送、
不标记 sent、不制造 callback。不要为了消除不确定状态再次投递原任务。

拒绝带 `.code` 和脱敏提示：`DESTINATION_UNCONFIRMED` / `TARGET_UNCONFIRMED` /
`CONNECTION_UNCONFIRMED` / `ATTEMPT_UNCONFIRMED` 表示缺少安全查询证据；
`CONTEXT_CHANGED` / `INVALID_PAGE_TOKEN` 表示上下文或分页失效；`RESPONSE_TOO_LARGE` /
`INVALID_RESPONSE` 表示结果无法安全使用。远端只保留 `API_<数字>`、`TIMEOUT` 或
`TRANSPORT_ERROR`；其它错误统一 `UNAVAILABLE`，不会回显 upstream body 或任意错误文本。

实现核对了本机 `@larksuiteoapi/node-sdk@1.76.0` 的 `im.message.list/get` 类型：
list 使用 `container_id_type/container_id/start_time/end_time/page_size/page_token`，
回读使用 `sender.id/id_type/sender_type`、`chat_id`、`create_time` 和 `body.content`。
接口参考：[获取会话历史消息](https://open.feishu.cn/document/server-docs/im-v1/message/list)、
[获取指定消息](https://open.feishu.cn/document/server-docs/im-v1/message/get)。
