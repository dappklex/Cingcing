# Claude Code 2.1.81 双向会话验收（2026-11-27）

真实 CLI 可以在同一进程内接收两次增量输入。第二轮从 Cingcing 送入的用户帧只有新问题；Claude Code 发给本地 Messages 服务的第二轮 POST 含当前问题、旧对话、工具结果、系统提示与工具定义。节省的是 Cingcing 的重复拼装。上游 token 节省和真实模型记忆表现不能从这次实验推算。

| 边界 | 成功轮数 | 证据 / 限制 |
|---|---:|---|
| 已安装的 Claude Code 2.1.81 | 2，另有第 3 轮断连 | 同一 PID 生命周期、显式 UUID，每轮 replay 与 result。无磁盘会话恢复。 |
| 本地合成 Anthropic Messages 模型 | 2 | 第一轮 4 个 POST，第二轮 1 个，第 3 轮 1 个未完成请求。服务无会话缓存，从当前 POST 中提取合成词。实际模型费用 0。 |
| 远端真实模型 | 2 | 用户另行明确批准 open.bigmodel.cn 与 glm-5.4 后，经现有网关完成两个合成回合。下表列出真实用量。 |
| 真实飞书渠道 | 0 | 两次合成群事件通过正式 parser，两次准备、接纳、完成和 outbox 发送；正式 FeishuRestClient 由本地 SDK 替身返回 message_id。无线上群收发、无外部账单。 |

## 真实网关两轮（独立执行）

[真实 CLI / 网关回执](gateway.json) 记录了输入、replay、assistant.message.model 与 ID、result UUID、累计 modelUsage 和本地请求计数。会话 ID 为 `1b8b1d08-46d8-4758-99fb-d1c5d7bbf574`。第一轮收到成功 result 后才发送第二轮。Claude 的两个 POST 都显式请求 glm-5.4，网关均返回 HTTP 200，两个 assistant 事件也均标识 glm-5.4。

| 轮次 | 送入 CLI 的用户输入 | 回复 | POST 消息数 | 本轮输入 / 输出 token | CLI 累计费用估算（USD） |
|---|---|---|---:|---:|---:|
| 1 | Remember MAPLE-97AA3ED9. Reply only OK. | OK | 1 | 120 / 54 | 0.00195 |
| 2 | Return only the remembered word. | MAPLE-97AA3ED9 | 3 | 182 / 40 | 0.00386 |

result.modelUsage 的累计输入/输出是 302/94；第二行的单轮数值取相邻累计值之差。assistant 事件自身的 usage 为 0/0。真实网关结算金额未取得账单。此次只验证授权的远端模型边界，未向飞书发送，线上请求含零个工具。前一节所述 Cingcing 收件、MCP 和出件均由独立 loopback 验收覆盖。

真实运行使用全新空工作目录、临时 HOME / 配置目录和全新会话 ID，由 CLI 读取既有网关设置。运行时禁用 hooks、MCP、内置工具及会话持久化，本地 fetch 守卫在发送前核对网关、模型、当轮合成输入和常见本机路径，限制两次请求。记录只保留计数与结构化回执，未采集认证头。隔离目录及进程均已清理。

## 从输入到回执

[本次运行记录](loopback.json) 包含 stdin 用户帧、stdout 事件标识、每次模型请求的 messages、system、工具名及本地投递回执，过滤 HTTP 头和 MCP 配置。会话 ID 为 `5c832772-2126-4491-97d4-a916c901609d`，合成词为 `CC-334cf019-eeae-4528-a0de-3150010494c5`。

| 轮次 | Cingcing 输入 | 模型 POST 消息数 | 接纳 / 终态 / 送达 |
|---|---|---|---|
| 1 | 含新生成词的记忆指令。系统契约通过启动参数单独注册 | 1、3、5、7 | 输入 455e4400… 得到同 UUID replay；result 0673b65d… 返回 stored；loopback-1 |
| 2 | Return the remembered word.（references 为空） | 9 | 输入 49bd28ab… 得到同 UUID replay；result ccbbc441… 返回原词；loopback-2 |
| 3 | disconnect-now | 11 | 已观察到 POST 后杀子进程；无可信成功终态、无 outbox；相同 sourceKey 再入只返回 duplicate |

第一轮三次真实工具调用经过 Claude → HTTP MCP → Cingcing context-service → SQLite。conversation_read 返回授权子会话消息，message_get 分别读取异项目与同群其他 Agent 的真实记录 ID，两次均被拒。传给模型的请求里没有 capability、工作目录或被拒记录正文。凭据由父进程经环境变量交给 CLI，再由 CLI 展开到发往本机 MCP 的 Authorization header。模型可用工具只有 conversation_read、message_get。飞书收件目标来自可信 enrollment/dispatch 快照。第二次发送在返回合成回执后还注入了本地 TIMEOUT，原 attempt 再次领取没有发送许可，原回执仍可结算。

## 正常产品入口和验证入口

当前 runtime.mjs 的 context() 取最近 12 条、调用 ownerPrompt 并附完整通讯说明。普通消息 enqueue/delivery、flush 和 orca.send 走终端。context-control.mjs 的 managed executor 绑定 openCodexSession，能力校验固定为 Codex wire contract。现有产品入口未开启 Claude managed，并且无需为本实验更改共享插件或既有会话。

验证入口 scripts/claude-validation/qualify.mjs 仅由显式命令启动。它把 parseFeishuInbound → managedExecutorState.admit → ownedSessions.prepareTurn/markSubmitting → session.submit → acceptTurn/completeTurn → managedOutboundState.beginAttempt → FeishuRestClient.sendText → recordReceipt 串在独立工作目录与 SQLite 中。session.mjs 负责一次运行期间的串行 frame/ack/result 对应关系。ledger 的会话建立和契约回执在此为本地受控启动配置记录；实际 CLI 和模型端是否采用契约由帧的 session_id、HTTP system 另验。实验自行构造可信 enrollment，没有覆盖正式用户授权入口、宿主事件鉴权、受管进程重启恢复和发送子进程。

在产品中启用时，应在受信服务构造端增加显式的 Claude provider profile 与进程/会话所有权检查，沿用 durable admission、outbox 和授权策略，按 provider 分派 factory 和能力检查，然后让仅已登记的新会话进入 managed 路由。现阶段在默认终端路径直接删掉 context() 缺少这组保证。

## 正式接口及复跑

本机 claude --help 明列 -p、--input-format/--output-format stream-json、--verbose、--replay-user-messages、--session-id、--no-session-persistence、--strict-mcp-config 与 --mcp-config。--resume 按已保存的会话选择，--fork-session 使用新 ID；本实验保留 stdin，收到本轮终态才发下一帧。每轮均观察到 system/init，不能按 init 数量推断新会话数。

另核对了本机 task-master-ai 所带 Anthropic Agent SDK 0.1.77 的 coreTypes.d.ts 与 runtimeTypes.d.ts。SDK 的 streamInput 接收 AsyncIterable&lt;SDKUserMessage&gt;；SDKUserMessageReplay 的 isReplay=true 表示消息已加入消息数组。result 是独立 SDK 消息，有自身 UUID、session_id、subtype、is_error 等字段，没有对应用户输入 UUID 的字段。适配器只允许一个在途输入，将已回显的输入 UUID 作为本地 providerTurnId，在同会话收到 subtype=success、is_error=false 且含文本的 result 后提交。本实验直接运行已安装 CLI，未通过该旧 SDK 包拉起其自带程序。参考 [Anthropic 程序化接口](https://code.claude.com/docs/en/headless) 和 [SDK 类型](https://code.claude.com/docs/en/agent-sdk/typescript)。

需要 PATH 上的 Claude Code 2.1.81、Node 24+、仓库锁文件依赖及本地回环端口。此次使用 Node 25.2.1。依赖已安装时可从工作树根目录执行：

```sh
node scripts/claude-validation/qualify.mjs > /tmp/claude-loopback-evidence.json
node --test test/{feishu-inbound,owned-session-ledger,managed-outbound-store,context-service}.test.mjs
```

首次安装依赖可用 npm ci。资格脚本退出码 0 表示断言通过。每轮 20 秒超时，finally 回收 CLI、两个本地服务和临时库。上述四个现有测试文件共 141 项通过。

## 正常打包入口的系统测试（Tier A，2026-11-28）

[ST 运行记录](st-tier-a-4886ef0.json) 由 `node scripts/claude-st/run.mjs --evidence <file>` 生成（基线 `4886ef0`，15/15 场景通过，退出码 0）：正常打包的 `main.mjs` 在独立 HOME/profile/账本中经 `claude-routing.json` 组合 Claude 私聊路由，同一 Claude Code 2.1.81 会话对两条合成消息各回复一次（本地回环模型），并覆盖去重、发送不确定、CLI 断连、优雅重启、硬崩溃与生产零影响。工具、场景与证明范围见 [scripts/claude-st/README.md](../../../scripts/claude-st/README.md)。记录只含非敏感事实（路径、pid、字节数、合成消息 id），不含任何凭证。

## 受管凭证通路的离线核对（Tier B 准备，2026-11-28）

**结论**：Claude Code 2.1.81 在只设置 `ANTHROPIC_AUTH_TOKEN` 时仅以 `Authorization: Bearer` 携带凭证；配置端点若以 307 重定向到另一个 origin（本机另一端口），CLI 会跟随重定向，但 `Authorization` 按 Fetch 规范在跨 origin 时被移除，落点服务收不到任何凭证头。若以 `ANTHROPIC_API_KEY`（`x-api-key`）或同时设置二者，`x-api-key` 会原样跨 origin 转发。因此受管适配器（`src/claude-managed.mjs`）固定经 `ANTHROPIC_AUTH_TOKEN` 注入且不设置 `ANTHROPIC_API_KEY`，网关地址按确切 URL 匹配，首个请求只会发往经审阅的网关。

[探针脚本](../../../scripts/claude-validation/redirect-probe.mjs) 直接运行已安装 CLI（隔离临时 HOME，`--setting-sources ""`，合成 token），只使用两个本机回环服务：重定向端记录请求头名称并对 `/v1/messages` 回 307，落点端记录后回一帧合成 SSE。输出只含头名称与分类（absent / empty / synthetic / placeholder / other），不含值：[记录](redirect-probe.json)。四个变体均退出码 0、result success，即 CLI 确实跟随了重定向并用落点的回复完成了回合：

| 子进程环境 | 重定向端收到 | 落点端收到 |
|---|---|---|
| `ANTHROPIC_AUTH_TOKEN` | authorization=synthetic，x-api-key 缺失 | 两者均缺失 |
| `ANTHROPIC_API_KEY` | x-api-key=synthetic | **x-api-key=synthetic** |
| 二者相同 | authorization + x-api-key=synthetic | authorization 缺失，**x-api-key=synthetic** |
| AUTH_TOKEN + 占位 API_KEY | authorization=synthetic，x-api-key=placeholder | authorization 缺失，x-api-key=placeholder |

本次为离线核对（真实 CLI、合成凭证、本机回环），未向任何真实模型端点发送请求，也未验证真实网关是否会对 `/api/anthropic` 重定向。复跑：`node scripts/claude-validation/redirect-probe.mjs`（需要 PATH 上的 Claude Code 2.1.81；退出码 0 表示探针完成）。

## live profile 在普通入口的系统测试（Tier B，2026-11-28）

同一 ST 工具（`scripts/claude-st/`，`toolSha256` 相同）叠放在产品谱系 `shuli/claude-feishu-product` 的临时工作树上运行，live 场景全部使用从不联网的替身可执行文件 `test/fixtures/claude-env-probe.mjs` 与 ST 自己的合成凭证（宿主桩按 IPC 开关返回）：

- [红证 `f236424`](st-live-f236424-red.json)（仅接线、无收口）：17/21，退出码 1。缺凭证 → `waiting_credentials` 但 launch `orphaned/close_unconfirmed`、live 工作区预约不释放；后续来源 `session_conflict`；恢复凭证后新来源仍 `session_conflict`；关闭留下“后台关闭未全部完成”；重启后新来源 `workspace_busy`。
- [绿证 `e8fcca4`](st-live-e8fcca4.json)（启动前收口）：21/21，退出码 0。缺凭证 → `waiting_credentials`、无 turn/子进程/模型请求/外发、launch `stopped`（never-started 回执）、无预约；后续来源各是一次新的结清 launch 与一次读取；路由正常关闭；恢复凭证后旧来源 `duplicate`、新来源在新 owned 会话上 `sent`，凭证值只出现在子进程环境（字节数/sha256 与合成值一致、`ANTHROPIC_API_KEY` 缺席）。
- [绿证 `a0b5477`](st-live-a0b5477.json)（收口 + 组合期凭证引用检查，拣选终点）：21/21，退出码 0。
- [叠跑 `42b3392`](st-live-42b3392.json)（a0b5477 之后的分支头；仅作证据、非门禁）：同一工具叠放，21/21，退出码 0；再跑两次 [r2](st-live-42b3392-r2.json)、[r3](st-live-42b3392-r3.json) 都是 21/21。与 a0b5477 绿证逐叶比对，除时间戳/耗时/临时路径/回环端口/pid/随机 id 外只有一处不同：graceful restart 场景重启前的健康快照里 fixture 项目入站计数 `seen 9 / parsed 8`（归档绿证为 9/9）。同日对 a0b5477 的新导出重跑一次（[a0b5477 复跑](st-live-a0b5477-recheck.json)，21/21）也是 9/8，所以这是快照时序（`parsed` 的健康推送经串行事务落盘，晚于快照），不是 42b3392 的行为变化；该场景不对这两个计数断言。ST 站点不进入 pilot / 受管 / 挂起 / 交接路由，42b3392 新增的 stderr 诊断行、`claude_withdrawn_turns` 表与 Core `claudeLedger` 记录不在本 ST 的证明范围内。

三份记录中回环模型请求数均为 7（全部来自 fixture 场景），live 场景 0 次模型请求、0 次网络连接，合成凭证值不出现在任何记录中。场景与证明范围见 [scripts/claude-st/README.md](../../../scripts/claude-st/README.md)。
