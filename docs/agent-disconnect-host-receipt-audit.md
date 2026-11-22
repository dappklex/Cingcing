# Orca 1.4.267 原调度登记回执核验

**结论**：当前公开接口足以核对特定原任务和部分创建者信息，但未找到能让 Cingcing 独立复核“该项目的负责人在这个 run 的协调者代次内登记了这个原 dispatch”的宿主回执。因此保留人工选定 dispatch 的只读诊断。此前设计中的 prepare/confirm 仍为提案，不挂接周期检查或飞书发送。核验基线为 `10c4df0`，使用本机已安装的 CLI、由其生成的插件类型、随安装包分发的对应查询处理代码及已存在的记录。没有创建 gate、测试信或新调度。

## 原记录的交叉核对

| 只读查询 | 本案可独立重取的事实 | 结论边界 |
| --- | --- | --- |
| `worker-show --dispatch ctx_a4f259ae0e2f --full` | 归属 `run_dd6e08af3f0d`、`task_566c68504da6`；有精确 assignee pane 和 structured 进程身份，原任务成功结算。 | 这些是 worker 的身份和处置结果。 |
| `dispatch-show --task task_566c68504da6 --full` | 返回的 **id 与原 dispatch 完全相同**。其 `creator_handle` 是 `term_94ec2524…`，`creator_pane_key` 与原状态邮件的发送 pane 一致。原记录的 `creator_orca_session_id`、`creator_dispatch_id`、`origin_ref` 均为 null。 | 这是比 worker-show 更好的历史创建者证据。查询按 task 寻址，重试/重派可能返回另一个 id，调用方须核对 id。即便某条记录有非空 creator 会话，也只描述创建行为。它没有新的项目登记挑战或登记时刻的角色回执。 |
| `run-show --id … --full` | `coordinator_handle=term_efd84ec2…`、`consumer_generation=1`。持久 run 行中的 handle 与上述 **原 dispatch 创建者** 的 handle 不同。 | 不靠 handle 相等来决定归属，更不能凭两者不同宣称原负责人无权。宿主内部还使用 pane、会话和代次做判定。 |
| `run-current` | 负责人此前从自己的精确 handle 得到原 runId 和 objective；本 worker 在同一 CLI 指定负责人 handle 得到 `consumer_fenced`，命令未代其提交请求。 | 这证明调用方可查自己的绑定。复制 stdout 给插件不能证明是谁执行了命令或为何登记。 |
| `inbox --terminal dispatch:ctx_a4f259ae0e2f --full` | 原消息 `msg_5f49361805d1` 的序号 2054，`from_handle=term_94ec2524…`，有 `sender_pane_key`，`to_handle=dispatch:ctx_a4f259ae0e2f`。 | 这条实际回执证明收件与历史 pane 一致，但没有发送者角色、发送者会话 incarnation 或该消息所属的协调者 generation。该 status 的 payload 可由发送方提供，并非宿主核验的项目登记声明。 |
| 原 worker_done 与 worker-show 的成功结算 | 后续 `msg_df3018dfad1b` 对应原任务。 | 支持既有诊断的 `original_task_completed`。不能给更早的排队消息补发一份身份或续跑回执。 |

**两个同名计数器的区别有源码证据**。本例 `dispatch-show` 的 `consumer_generation=1` 与 run 行的值相同。安装包对 dispatch 字段的定义写明它随 **dispatch 重新绑定至 pane/process** 增长，用以封住旧 worker mailbox 的 delivery；worker 收件时从 dispatch 行读取该值。run 内部另以 `coordinator_orca_session_id_generation === consumer_generation` 判断其协调者会话是否属于当前 run 代次。二者不构成可连接的外键。

## 为什么加 --full、另查 gate 或 request 仍不足

核对的本地宿主处理代码为 `app.asar.unpacked/out/main/chunks/orcad-retained-source-BFn_Yikf.js`，SHA-256 `87b47c3785da98ad05618aecadb222ee2c70eb491586915f5b78e1b8b6333aca`。以下行号/查找锚点仅对应这个安装版本。没有访问宿主私有数据库。

- 第 2852 行，`orchestration.runCurrent` 以调用方和稳定 pane 解析 coordinator，再调用 `getCurrentRunForCoordinator`。成功时返回 `run:IE(o)`；`runShow` 和 `runList` 也经由 `IE`。该函数在返回前明确删掉 `home_database`、`coordinator_pane_key`、`coordinator_orca_session_id`、`coordinator_orca_session_id_generation`。CLI 的 `--full` 展示宿主已投影的结果；响应 envelope 的 `_meta.runtimeId` 表示宿主运行实例。普通 run-current 进一步只投影 runId/objective 等显示项。CLI 文件 `cli/orchestration/runs/run-handlers.js` 行 47–57、89–114，SHA-256 `1b2f10c5d0ed022ef8b1d2b668444f824ef111a90e850bd113d70252913cf6b9`。
- 第 2725、3013、3048 行，`workerShow` 使用 `my` 投影 worker，`coordinatedFrom` 是 peer run 的 home label；`dispatchShow` 按 task 查询 dispatch 上下文。CLI `cli/orchestration/dispatches/dispatch-handlers.js` 行 38–53 说明可选 preamble 中的 from 用于生成预览文字，不能据其确认创建者。计数器语义见第 56、969–975、1796–1798、2597、3038 行。
- 第 963–968、3028、3048 行，发送行记录 `sender_pane_key`；`inbox` 查询会移除内部 `answer_sender_snapshot`。这包含对“让负责人先回答 ask”的限制：独立观察者不能通过 inbox 读取这份内部快照。收件 `check` 的邮件投影也会剔除内部字段。邮件的 `pointer_process_incarnation` 属于投递指针状态，会在消费/回收路径清空，不能当作登记签发者 incarnation。终端/agent 的只读 show 提供**读取当时**的位置，不能倒推出过去某封消息的角色或代次。
- 第 3037 行，`orchestration.requestShow` 用当前 authenticatedCallerFingerprint 或本地 caller fingerprint 和 requestId 查 mutation ledger；已命中时能显示原操作的 receipt。公开调用没有“核验另一签发者”或原项目挑战的参数。即使两个调用共享本机 fingerprint 而能取同一操作结果，仍要看**原操作实际签发了哪些字段**。普通 send 的登记正文来自调用方，操作成功并未将正文绑定至上述身份。公开帮助也明确 `absent` 不证明操作未发生。只读负对照用一个未使用的示例 ID 得到 absent，未据此推断其他主体有无回执。
- 第 1814 行的 decision gate 记录和第 3048 行的创建/解决/列举处理针对 run/task、问题、选项和决议；gate-list 不返回一个绑定原 dispatch、签发会话和协调者代次的登记凭证。对本案原 task 的公开只读 gate-list 返回零条。没有为了验证推测而创建会改变工作流的 gate。重新启动 worker、run-use、标记任务或创建新 dispatch 同样会改变业务状态。
- 本机 `agent-context --json`（schemaVersion 1）列出 413 条命令，其中编排命令 31 条。通过 `plugin types <临时目录>` 离线生成的 `orca-host/index.d.ts` SHA-256 为 `cfd61ad25b7780ad673837f64d5348d4b5f912aafb3e12c88e1d5f7794badeef`。公开插件的 agents.list、agent.status.changed、agent.resume 能观察位置或操作会话，未发现给出登记回执的 orchestration 接口。agent.resume 会在新终端恢复历史会话，也无须用于本检查。

## 可复核步骤

以下例子在存在对应历史记录的同一宿主运行；先确认版本为 1.4.267。每条命令只读取事实。尤其是 dispatch-show 的完整输出可能含其他内部元数据，应直接在管道中挑选字段，不把整份 JSON 写入日志或贴入聊天。

```sh
o=/Applications/Orca.app/Contents/Resources/bin/orca
"$o" --version
"$o" agent-context --json | python3 -c 'import json,sys; x=json.load(sys.stdin); print(x["schemaVersion"], x["commandCount"], sum(c["path"][0]=="orchestration" for c in x["commands"]))'
"$o" orchestration run-show --id run_dd6e08af3f0d --full --json | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]["run"]; print(sorted(r), r["coordinator_handle"], r["consumer_generation"])'
"$o" orchestration dispatch-show --task task_566c68504da6 --full --json | python3 -c 'import json,sys; d=json.load(sys.stdin)["result"]["dispatch"]; assert d["id"]=="ctx_a4f259ae0e2f"; print({k:d.get(k) for k in ["run_id","creator_handle","creator_pane_key","creator_orca_session_id","consumer_generation"]})'
"$o" orchestration inbox --terminal dispatch:ctx_a4f259ae0e2f --limit 10 --full --json | python3 -c 'import json,sys; rows=json.load(sys.stdin)["result"]["messages"]; m=next(v for v in rows if v["id"]=="msg_5f49361805d1"); print(sorted(m),m["sequence"],m["sender_pane_key"])'
"$o" orchestration request-show --help
"$o" orchestration gate-list --task task_566c68504da6 --run run_dd6e08af3f0d --json --full | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["count"])'
```

在另一个 Orca 版本上，应重新确认返回字段和签发语义。仅出现相同名字的字段、仅对一次读取返回 null、或代码中存在内部授权状态，都不足以断言已具备公开登记契约。

## 缺少的最小证据与当前降级

要让 Cingcing 启用提醒，至少需要可由插件独立核验的原登记记录，把同一**签发时刻**的登记意图（一次性挑战及项目作用域摘要）、具体 run/task/dispatch、宿主验证的 coordinator 角色、原协调者会话/终端 incarnation 和对应 run consumer generation 连接起来。授权组装仍由 Cingcing 对照原项目 owner、绑定修订和本机宿主，并处理撤销。宿主无需读取飞书凭证或决定通知收件人。

现阶段由协调者指定 dispatch 运行仓库只读检查，用其 cursor 去重，可确认 providerResponseFailed、定向邮件已记录及原任务完成三个独立事实。要处理仍被阻塞的原聊天，使用宿主已有的人工继续入口。没有新增自动发信、自动续跑或项目登记接口；本轮无需负责人登录或制造测试事件。[命令与既有降级说明](agent-disconnect-01.md)
