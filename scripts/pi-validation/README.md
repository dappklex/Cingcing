# Pi 0.82.1 会话验收

同一 Pi RPC 进程可供两次独立的 Cingcing 收件复用。第二次提交只有 24 个 ASCII 字符 `What was the check word?`。Pi 的 OpenAI-compatible 客户端随后重新发送 system、旧 user、assistant、tool 结果和新 user。Loopback 从实际 HTTP 请求的 user 历史提取随机校验词，返回后原 Runtime 记录了第二个出站 message ID。这个实验验证协议能承载记忆。模型遵循规则的能力还需要正式模型验证。

| 层 | 完成业务轮数 | 故障尝试 | 成本及边界 |
| --- | ---: | --- | --- |
| Pi 0.82.1 CLI，RPC stdin/stdout | 2 | 再投 1 轮 HTTP 400，1 轮中途杀 Pi | 已安装 CLI，新建临时 HOME、agent 目录、项目及 session UUID |
| 本机 HTTP 合成模型 | 2 | 同上 | 共 5 个实际 HTTP 请求，第一轮因工具调用占 2 个。无服务费用 |
| 正式模型 | 0 | 0 | 该机 Pi 的离线模型枚举返回 No models available。服务商、账户和费用授权待协调 |
| 真实飞书 | 0 | 0 | 入站为合成 receive_v1 对象，发送端为合成 transport。解析、授权、入库、串行投递、replyTo 路由、出站队列和回执写入均使用仓库代码 |

## 入口与接口

- 产品基线见 `docs/superpowers/specs/2026-11-12-project-conversations-design.md`。默认 Runtime.incoming 会构建 context，再为 Pi 换成业务文字和 piDeliveryPrompt 的 transport 段；OrcaAdapter.send 通过终端投递。NativeSessionAdapter.read 以终端绑定、Pi v3 journal 和宿主状态关联完成。现有 Pi 回归测试涵盖相同正文的歧义和 journal 延迟。
- 此试验使用同一 Runtime 的真实收件/队列入口。独立子类在 piDeliveryPrompt 返回本条文字，在正常 orca.send 依赖位置调用 PiRpc.prompt。仅初始化用的宿主绑定回执为桩，业务投递全部进真实 Pi。super.incoming 完成后，按项目与入站来源取 delivery ID，把 settled 的最终文本交给原 Runtime.agentAction(send)。普通文本、单项目、独占 Pi 子会话、无并发提交。该实例只从 check.mjs 创建。插件默认入口仍走终端，现有用户工作区不会加载此扩展。
- 0.82.1 随包 `docs/rpc.md` 定义 prompt、response、get_state、agent_settled。实测 SDK 模块导出 createAgentSession、SessionManager.create/open；随包 `docs/sdk.md` 支持 customTools、SessionManager，`docs/extensions.md` 定义 pi.registerTool。选择 CLI RPC 进行运行试验，SDK 单独建会话运行覆盖为 0。
- 本机已有 orca-prefill、orca-titlebar-spinner、orca-agent-status 扩展。静态核验 status 扩展监听 agent_end 和 agent_settled，包含 run generation 去重及兼容旧版本的 idle 检查。它们没有提供项目会话读工具，本试验通过 -e 显式加载私有 session_input。内置工具与发现型扩展已关闭。
- session_input 只在绑定 cwd 与 sessionManager ID 一致时读取当前 branch 的第一条 user 信息。有效调用不需要传项目或会话 ID。两次负例分别传入别的项目和别的 session，均实际收到 Outside bound scope。同项目多 Agent 群聊检索、完整 context 服务授权和跨进程租约留待产品接线。

## 证据与完成条件

[evidence.json](evidence.json) 保存一次实跑的 prompt 命令、前三次 HTTP 请求的完整 messages、启用工具名、四次尝试的 RPC 事件顺序和两个合成飞书发送回执。完整请求结构及原始 RPC 事件可通过 PI_PROBE_TRACE 导出。

| 输入 | 接纳与结束 | 出站 |
| --- | --- | --- |
| 首轮含规则与新生成的校验词 | prompt response success → agent_start → 原生工具并行执行三次 → turn_end → 下一 turn_end → agent_end → agent_settled | 最终 stop 文本 Recorded.，om-receipt-1 |
| 第二轮只问上述英文问题 | 同一 get_state.sessionId；成功接纳，一组 turn_end → agent_end → agent_settled | 从 HTTP 历史取回首轮实际 UUID，om-receipt-2 |
| model error test | 成功接纳，HTTP 400，assistant stopReason=error，仍产生 agent_end 和 agent_settled | 无最终发送，旧 Runtime 投递标为 uncertain |
| disconnect test | 成功接纳，模型端已收到请求后杀 Pi，stdout EOF，没有 settled | uncertain，重复收件、recover 和 flush 均未重投 |

输入接纳的 RPC response 带命令 id，生命周期事件没有 Cingcing delivery ID。试验一次只允许一个命令在途，等待匹配的成功 response、settled 以及成功的最终 assistant 文本。产品投递状态 input_accepted 在试验中延至 settled 后才写入。每轮 get_state 读取同一 Pi sessionId；OpenAI completions 上游使用 messages 数组，这次没有独立的远端 thread ID。自动压缩/自动重试、steer/follow-up 和跨 Pi 进程续接均未跑。

## 回执与重启

相同 replyTo 的普通文本 send 可以创建两条出站消息。适配器为成功的 delivery 在 Store 事务内认领一次，再调用 agentAction。下表以第一轮在每个边界保存的实际 Store 文件，分别重开 Store/Runtime、运行 recover、模拟传输重连、两次提交相同 final 并 flush。这里重投的是已有的最终文本，未重新启动模型。外发关联链是入站 delivery ID → 出站 replyTo → 出站行 ID（传输 uuid）→ externalId（传输返回的 messageId）。

| 捕获边界 | 恢复后调用 sendText 次数 | 结果 |
| --- | ---: | --- |
| 已接纳，尚未认领 final | 1 | 给定相同 final 可发一次。试验正常路径的 final 暂存在进程内 |
| 已认领，尚未写出站队列 | 0 | 无出站行。这个窗口崩溃会丢回复，须人工核对 |
| 出站 queued | 1 | 原队列行继续发送并持久化回执 |
| 出站 sending | 0 | recover 标 uncertain，避免重发 |
| 出站 sent | 0 | 保留原 externalId |
| 从 queued 恢复后发送端丢失回执 | 1 | 出站 uncertain，再次交同一 final 和 flush 均不增发 |

这实现了单 Runtime 写者下的保守去重。正式接线需把成功 final、认领和出站队列写入同一事务，补独占会话的持久绑定/恢复，以及将模型明确失败与结果不明分别入账。当前实验没有提供可直接开启生产 RPC 的配置开关。

## 复跑与账户前置

在仓库根目录，用已安装的 Pi 0.82.1、Node（本次 v25.2.1）及 lockfile 依赖运行。每个 RPC 命令 15 秒超时，整个 check 60 秒超时，完成后关闭 HTTP 服务、清除新会话目录和子进程。

```sh
npm ci --no-audit --no-fund
node --test scripts/pi-validation/check.mjs
node --test --test-name-pattern=Pi test/runtime.test.mjs test/native.test.mjs test/orca.test.mjs
```

要保留完整抓包，可为 check 命令设置 `PI_PROBE_TRACE=新文件的绝对路径`，文件以独占创建模式写入。测试只向 127.0.0.1 发送合成数据。

正式模型最短前置是由用户确认 Pi 服务商、模型和额度，在独立 PI_CODING_AGENT_DIR 中启动交互式 pi，使用 /login 选择该服务商；支持环境变量的服务商可由用户在专用进程环境中配置。保持同一目录，执行 `pi --offline --no-extensions --no-context-files --list-models` 只读核实模型已列出。列出模型不能证明远端接受调用或费用已授权。账户生效后，用该模型做两轮实际提问，维持相同输入和回执断言；如需测真实飞书，还需独立测试机器人、测试 chat 和可用回执通道。合成 HTTP 夹具的工具选择与故障脚本仅用于可控协议验收。
