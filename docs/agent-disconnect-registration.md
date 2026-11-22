# 由项目负责人登记一个原 dispatch

核对基线为 Cingcing `7e9a2ff` 和本机 Orca 1.4.267。现有定时器可以调度检查，飞书发送器可以保存通知回执。两者中间缺少“这个项目负责人登记了这个原 dispatch”的可信记录。建议只对显式登记的一项调度发提醒，首版收件人限定为本项目已绑定的飞书 owner。本次交付为设计；运行中的检查器仍为[只读命令](agent-disconnect-01.md)。

## 现有入口能证明什么

| 来源 | 已有证据 | 缺少的字段或约束 |
| --- | --- | --- |
| Main 的 `check`、`cingcing.check` 和 30 秒定时器 | 都调用 `runtime.tick()`。tick 遍历活动项目、按策略排定 followup 并 flush。另有 10 秒的 native 会话检查。 | tick 未接收编排 run 或 dispatch。自动生成的 followup 文本不能证明其原调度。 |
| Core 项目与 Runtime | 项目 ID、ownerId、appId、工作区、终端、绑定修订和目标。NativeSessionReader 可以从两次针对指定工作区的读取核对真实终端及会话锚点。 | 飞书 ownerId 是收件身份。它不能标识 Orca 协调者。Core 的 managed dispatchId 属于另一套会话执行器，连接工厂的 runId 是连接代次。 |
| 项目连接文件和本机 `/v1/action` | server 核对项目 bearer 后才调用 `runtime.agentAction`。 | 同一工作区内可访问 bearer 的进程能发送项目请求。该 token 不能证明调用者正在原负责人 pane 或原 run 中。 |
| `worker-show --dispatch … --full` | 可核对本机 run/task/dispatch、worker worktree、assignee handle、pane 和 structured 会话 incarnation。原检查器用这些值绑定收件箱和完成回执。 | 没有 Cingcing projectId 或飞书收件人。子 worktree 也可以与负责人的 worktree 不同。 |
| `run-current`、`run-show --id … --full` | 原负责人在精确 handle 上执行前者成功，结果只有 `runId` 和 `objective`。后者的 run 行含 id、coordinator_handle、consumer_generation、legacy、时间和目标。 | 复制的 run-current JSON 没有可由插件验证的签发者和 projectId；run-show 行缺少当前负责人工作区、pane 和 incarnation。 |

源码定位：[Main 注册和定时器](../src/main.mjs)、[Runtime.tick / #recordReportFault](../src/runtime.mjs)、[原生会话核验](../src/native.mjs)、[项目令牌入口](../src/server.mjs)、[原 dispatch 检查器](../src/agent-disconnect.mjs)。

本案给出了实际反例。run `run_dd6e08af3f0d` 的持久行记录 `term_efd84ec2…`、generation 1。原 dispatch `ctx_a4f259ae0e2f` 后续信件的宿主 envelope 记录 `term_94ec2524…` 和发送 pane。原负责人从后者执行 run-current，得到同一个 run，而从本 worker 指定该 handle 被宿主以 `consumer_fenced` 拒绝。普通状态信件只证明该发送方曾向该 dispatch 写信。按仓库、路径、目标名称、最近活动、UI 焦点或 run-show 中首次出现的 handle 自动挑选项目都会跳过这处身份差异。现有检查仍可核对五个失败请求和最终 worker_done；这只赋予诊断意义。

## 最小登记入口和明确的宿主依赖

建议在现有项目 action 入口增加由负责人**主动调用**的两步协议。限定一个本机、原生会话锚点可核实的默认负责人和一个 structured dispatch。调用方只提供 dispatch 选择器，不提供 chatId、ownerId、appId、终端、收件人、原始宿主响应或“已校验”标志。

1. `prepare-worker-watch({dispatchId})` 由项目 bearer 选定项目。先捕获原 AuthorityTracker proof、已绑定负责人目标、工作区、真实终端/pane/incarnation 和原生会话锚点。将一次性随机挑战与这些值、具体 dispatch、固定五分钟期限关联。只返回本机待登记 ID 与挑战。此步不读取 run 邮件、不暴露子任务情况、不入发送队列。暂存每项目最多一项，进程重启使待登记项失效。
2. 由**原负责人进程**使用自己的 Orca 身份读取 run-current，声明要登记这一个项目和 dispatch。候选最小载体是发往自己 run 邮箱的专用 `status` 记录，携带固定版本、挑战、projectId、dispatchId；插件和定时器不代发、不向 worker 投递。随后 `confirm-worker-watch({pendingId,receiptId})` 以该记录为选择器。插件重新从本地宿主读取限定 run 的原 envelope，不信任调用者转交的内容。只接受尚未消费的挑战。核对 run、task、dispatch、worker worktree 和 incarnation，并要求发送方与已绑定项目负责人同时匹配。重复登记同一条回执返回原登记，原收件项目由准备阶段决定。允许宿主查验的目标限于与项目相符的本机工作区，以及项目现有子工作区发现逻辑可唯一识别的工作区；同一仓库/相近路径本身不足以授权。
3. **真实生产依赖**是宿主能证明“在此 consumer generation 上，这条回执来自这个 run 当前的协调者及其原会话”。普通 run 邮箱允许成员写入，消息 body/payload 只表达意图。宿主生成的 `from_handle`、`sender_pane_key` 必须与真实负责人匹配，还需要能核实协调者身份及代次。若利用现有字段，只能在宿主契约已验证的范围内接受：run 的 coordinator_handle 与当前负责人始终一致，generation 未变，真实终端的 incarnation、pane、原生会话与准备时一致，且宿主保证该发送回执绑定同一 incarnation 和协调者代次。**现有样本没有证明最后一项**，本案两个 handle 也不相等。不能通过比较时间戳、刷新 token 或重复运行 run-current 来补足。
4. 若现有 receipt 无法提供这种保证，最小宿主扩展是只读的定向核验：以原登记回执 ID 和挑战定位原记录，返回宿主绑定的 runId、协调者角色、consumer generation、原终端/会话 incarnation、pane、dispatchId 与登记意图摘要。或者让真正负责创建 dispatch 的受信宿主入口原子保存相同关联。两种情况下插件再独立比较项目原负责人和具体 dispatch。无需宿主知道飞书账号、访问项目凭证或实现继续按钮。在契约尚缺、角色转移、跨代、远端、多个项目复用且无法唯一归属时，返回固定 `registration_unverified`，零通知。此刻不需要负责人发测试信或重新登录。

这条路径把两个事实分开验证：Orca 原调度是谁，哪个项目的负责人明确选择接收它的提醒。项目负责人能知道当前 run 是准备阶段的输入；把通知交给哪个飞书 owner 仍由当前 Core 项目决定。相同 run 内的其他 dispatch 需各自登记。已有结算回执时直接返回已结算，保存最小幂等事实，不新建待发送提醒。

## 登记后的检查与交付（拟实施）

- **持久边界。** 在 Core 中定义严格的 workerWatch 记录。键为项目和宿主原 dispatch 身份摘要，记录登记回执、run/task/dispatch 和两端身份摘要、app/有效 brand、owner、绑定修订、状态、已消费 noticeId。一个原 dispatch 只归属一个项目。最多 16 个活动登记/项目，64 个故障请求/登记，容量满时转人工核对，不淘汰去重事实。完成/撤销后保留吸收态和登记回执摘要；总计登记历史达到部署定义的容量时拒绝新增，清理历史需另行设计。原文、objective、令牌、挑战、邮箱正文、转录内容不进入通知或长期状态。
- **不阻塞已有周期。** 手动 check 和 30 秒计划入口触发同一服务，每次只检查已登记项。先捕获 tracker proof、原连接和登记版本，再在 Runtime.serial 之外执行有界 worker-show/inbox 读；同一登记只允许一个在途读，全局至多两个，下一轮公平轮换。宿主查询沿用有界读取；单次检查另设原始总期限，超期后丢弃结果，实际子进程尚未结束时继续占用在途名额。慢读不占用原有项目 tick 或网络发送串行队列。每次 await 后复验，提交时再次比较精确绑定和状态。外项目、撤权/恢复 ABA、换端、换 run、复用 pane、过期返回或绑定不明时抑制通知。旧进程 proof 不复用。
- **单次事务。** 仅对已验证原登记调用现有故障解析器，并把它的身份摘要与登记摘要比较。每个新 noticeId 在**同一次 Store.transact** 中写去重事实、游标和固定文本的 outbound `worker-fault-notice`，以项目+登记+请求摘要得出稳定 messageId。并发 tick 或重启后复读只认原提交。固定文本说明原任务有提供方错误、尚无结算；正常等待、working、queued、不可读或窗口截断都不会新建提供方故障提醒。原生告警的授权依赖飞书原投递和会话锚点，不能用伪造的 replyTo 复用。
- **负责人通知。** 复用 `flushMessagesNow` 的 quiet/snooze/发送策略、`queued → sending → sent/uncertain` 和实际发送回执；新增此 kind 专有的复核，仿照 report-fault-notice 在队列出队、claim 后及实际 send 前检查原 owner、app、目标、原连接与活跃登记。只以当前绑定项目原 owner 的 open_id 定址，不接受任意聊天或群目标。原 `sending` 崩溃恢复为 uncertain，保留原记录，不自动重投。
- **结清与重启。** 仅匹配原 sender pane、task、dispatch 的后续 successful worker_done 与宿主 settled/completed/succeeded 联合证据时结清，事务内取消该登记尚未尝试的 queued 通知，保留已经尝试或结果不明的历史。单独的退出/释放或“继续消息已记录”都不能结清。重启先载入记录与已消费事实，恢复宿主身份及当前项目的原始绑定；只有能证明跨重启期间的授权连续性才恢复提醒，否则进入须重新登记的只读态。重新登记不能清除旧 noticeId。已结清项不因后续轮询或重复邮件重开。

建议实现文件为 `src/agent-disconnect.mjs`（抽取原 dispatch 的被动身份校验）、新增 `src/worker-watch.mjs`（准备、核验、承接原回执、幂等提交）、`src/core.mjs`（校验和恢复）、`src/main.mjs`（真实 Tracker/宿主适配、定时及手动入口）和 `src/runtime.mjs`（两项显式 action 与发送前守卫）。首个可审查实现应只做登记和拒绝矩阵，独立核实宿主生产者后再接周期和 sender。

## 验证记录与待验收矩阵

在合入根基线后执行了以下两组离线检查。它们分别验证已具备的证据解析和通知投递能力，尚未做新登记功能的端到端测试。

```sh
node --test --test-concurrency=1 test/agent-disconnect.test.mjs
node --test --test-concurrency=1 --test-name-pattern='periodic checks explicitly|report fault and operational notice|uncertain notice attempts stay uncertain|queued report notices recheck|report notice final clock reentry|proven native failure alerts only|native failure notices reject old' test/runtime.test.mjs
```

模拟宿主 9/9、模拟收发及临时状态库 10/10 通过。覆盖等待、queued、重复告警、外来回执、原任务结算，以及原有通知跨重启、重复 tick、发送不确定和撤权。没有在线故障注入、发送登记信或业务消息。

未来登记功能的验收需用真实临时 Store 和模拟宿主/发送器证明：

| 操作顺序 | 可接受的结果 |
| --- | --- |
| 已绑定负责人声明，精确角色/代次/项目/dispatch 回执一致；两个检查同时看到同一故障 | 一个登记、一个持久 noticeId、一条 owner 通知 |
| 另一项目持有自己的合法 token，提供同一真实 runId、dispatchId 或复制的登记回执；同项目普通成员向 run 写 status | 固定拒绝，零收件人信息、零发送 |
| 宿主只给旧 coordinator_handle；原负责人报告新 handle 的 run-current 成功但不能给出可核验的跨代证明 | 仅可诊断，不登记；本案为直接反例 |
| 准备/核验/宿主读取/物理 send 前取消、换 owner 或 ABA；未消费挑战跨重启 | 原操作失效，旧接收者零发送 |
| 首次告警写入后崩溃、重启、手动和定时重复触发；另测发送后丢回执 | 至多一条消息记录，uncertain 不重发；无连续性证明时暂停 |
| 长时间等审查、只收到继续邮件、worker 已退出但缺完成回执 | 无虚构失败、续跑或结清 |
| 原任务结算先于初次登记或晚于告警但先于送达；外项目/旧 pane 的 worker_done | 原任务已完成时取消未尝试通知；外来回执不能结清 |

人工登记是显式操作，只涉及选中的项目和一个调度。实现这些验收不需要真实 Feishu 消息、模型、弹窗自动确认或对正在运行的用户会话做故障注入。

2026-11-22 的[安装版登记回执核验](agent-disconnect-host-receipt-audit.md)补充了 dispatch-show 的历史创建者证据、公开 run 投影主动移除的字段，以及两个 consumer_generation 的不同语义。当前仍只开放原 dispatch 只读诊断。
