# AGENT-DISCONNECT-01 原编排任务检查

## 项目周期检查

在 Orca 的 Cingcing 面板打开项目「管理」，在「子 Agent 原任务 dispatch ID」填入原任务的 `ctx_…`。支持宿主可确认的本机 structured worker，工作区须为该项目工作区或宿主双向确认的直接子工作区。只检查显式登记的 dispatch，每个绑定同时跟进一项。项目「立即检查」、`cingcing.check` 和现有 30 秒定时器共用同一个检查入口，多项登记轮询，每次宿主读取总期限为 8 秒。

项目面板区分宿主报告的执行、等待、空闲、退出和无法核实。宿主识别的交互提示或待答/待审批事项显示为等待人工。原回合错误按请求去重，告警记录跨检查和重启保留，本机项目面板和状态栏显示需要核对的故障。成功结算需原 pane 的 `worker_done` 和检查前后匹配的宿主终态；失败结算还需核对原 run 中的原任务也已标记 failed。确认结算后保留回执 ID 并停止该登记的宿主读取。监控保存最多 256 项登记，每项最多 64 个去重标记。邮箱截断或读取失败时保留已观察到的故障及去重记录。

项目进度诊断默认关闭。实际插件入口在状态目录（默认 `~/.local/share/cingcing`，或启动选项指定的 `stateDirectory`）读取 `project-progress.json`；只有内容严格为 `{"enabled":true}` 时启用，文件缺失或 `{"enabled":false}` 均保持关闭，非法内容拒绝启动。开启后仅项目 owner 在私聊中可用「项目进度」「进度折叠 …」「进度恢复 …」三条命令。

在本机面板登记时可选择「向项目负责人发送飞书告警」。已有本机登记可在「管理」开启后续告警，已记录的本机告警保留原状态。飞书告警只走原项目机器人和原负责人账号，使用与原 worker 和失败回合绑定的投递 ID。告警服从项目免打扰和暂缓设置。延迟发送及重启后先重新核对宿主身份和进展，结算时取消尚未尝试的发送。已进入发送的记录保留原回执，重启中断或缺少回执时在面板和发件记录中显示结果不明。飞书故障提示写明子 Agent 原任务的 dispatch ID，并以「【阻塞】」结尾。既有消息和回执保留原文。

可在原聊天使用宿主的人工「继续」入口。Orca 1.4.267 公共接口缺少绑定原 dispatch、原会话和失败回合的继续及新回合回执。项目令牌和编排邮件登记的宿主签发前提详见[登记设计](agent-disconnect-registration.md)。

## 回退前检查

停用当前候选包前，使用当前发布脚本检查同一状态库和配对普通回退包。

```sh
node scripts/stage-owner-pilot.mjs verify-rollback-state /absolute/release-dir
```

如需单独检查已审阅的目标包，可指定状态文件和实际入口。

```sh
node scripts/check-worker-outbox-fallback.mjs /absolute/state.json /absolute/fallback/main.mjs
```

检查让目标包用自己的 Core 校验器读取状态副本，并输出状态与目标包摘要。失败时保持当前插件运行，换用兼容的配对回退包并重跑检查。普通回退沿用原 Core 和 SQLite 账本。已发送及结果不明的记录保留，停机时还在发送的记录恢复为结果不明。排队且尚未发送的告警仍须重新核对原任务和发送权限。

## 单次命令

协调者在项目 checkout 中运行下列命令。第一个参数是原 dispatch。可选的 `--request` 是已经发出的定向状态消息 ID。命令使用项目的 OrcaAdapter 和本机 Orca CLI，输出一份 JSON。

```sh
node scripts/inspect-agent-disconnect.mjs ctx_a4f259ae0e2f --request msg_5f49361805d1
```

当 `notices` 含有 `providerResponseFailed` 时，按 `dispatchId` 检查原聊天并在原聊天中处理“继续”提示。相同失败请求的多封告警共用一个 `noticeId`。调用方处理本次通知后可保存返回的 `cursor`，下次通过 `--after <cursor>` 传回，用以跨调用去重。游标只供当前主机的同一 dispatch、工作区、会话和 pane 使用。它是通知消费进度，不是权限或业务回执。没有持久化游标的调用是一次新的只读检查。至多记住 64 个失败请求，超出时输出 `noticeLimit: true`，需要操作员检查。公共输出省略原消息正文、提供方错误文本和 requestId。

该命令检查最近 500 条原协调者收件箱记录；指定消息 ID 时额外检查最近 64 条 dispatch 收件记录。超出窗口的记录可能缺失。读取失败以非零状态退出。命令只在标准输出提供通知，不会改变 Orca 邮件的 handled 状态。这个命令本身只执行一次检查。

## 核实的事件

在 Orca 1.4.267 的原任务 `task_566c68504da6`、原会话和工作区上，只读复核得到以下结果：

- 同一 dispatch 的五个不同失败请求留下宿主结构化告警。最新一条为 `msg_chaterr_9f8e004ff1231f122d062718`，序号 2050。载荷给出的原因是 `providerResponseFailed`，具体网络原因未知。
- 定向状态消息 `msg_5f49361805d1` 的序号是 2054。现场发送回执报告 queued 并要求由人先继续聊天。此后查询收件箱，只能核实该信件已记录，因此返回 `request: mail_recorded`。
- 原 worker 的 `worker_done` 为 `msg_df3018dfad1b`，序号 2063。其任务、dispatch、发送 handle 和原 pane 都匹配，宿主当前记录为 completed/settled/succeeded。因此命令返回 `original_task_completed`。宿主另行报告该 worker 的资源在结算后 released、liveness 为 exited。没有证据把完成或资源释放归因于那次排队。
- `working`、`idle`、等待审查、通信读取失败和重试发出的状态消息都不能证明开始了新的模型回合。当前实现只在原任务有匹配的完成回执和结算状态时确认其完成。若要在执行中确认一次特定继续操作，仍缺少绑定该操作和原会话新回合的宿主回执。

## 官方入口与现有守卫

核对了安装版 `orca skills get orca-cli`、`orca orchestration --help`、`worker-show --help`、`inbox --help`、`agent launch --help` 及 `orca plugin types <临时目录>` 生成的 host API 声明。

- `orchestration worker-show --dispatch … --full` 可定向读取原绑定和结算记录；`orchestration inbox --terminal run:…` 与 `--terminal dispatch:…` 提供有界邮件证据。检查器仅支持本机 structured worker 的已核对记录形态。未知身份拒绝；未匹配故障证据只报告观测结果。
- 安装版 host API 1.8 的 `agent.resume({workspaceId,agent,sessionId})` 在新终端恢复历史会话，已在终端运行时可返回 started=false。它没有原 structured dispatch 或失败回合作为入参。公开 CLI 和生成的 plugin API 中没有找到能定向调用已打开聊天中“继续任务”按钮并返回该回合回执的方法。现场要求人工继续的状态仍需到原聊天处理。
- `orchestration send` 可向原 dispatch 投递邮件；向已结束的 worker 发送还可能新建后续任务。`terminal send` 面向 PTY。`worker-start --retry-of` 创建另一尝试。这三个入口都不用于此检查。
- 项目已有 NativeSessionReader 从 Codex/Pi 原生记录识别特定终止错误。Runtime 的 nativeAwaiting、queueNativeAlert 和 nativeAlertCurrent 把告警绑定到已接受的飞书投递、原目标、聊天和当前权限。结构化子 worker 的编排 ID 没有对应飞书收件人的可信映射，故本切片将告警交给原协调者。参见[既有告警边界](error-recovery-01.md)。

## 离线验证和未覆盖项

`node --test --test-concurrency=1 test/agent-disconnect.test.mjs test/orca.test.mjs` 共 22 项通过，包括 9 个新用例。新用例覆盖正常等待、重复与外来告警、原身份变化、queued、完成回执顺序和 pane、退出/不可核实、读取失败及游标容量。先记录缺模块失败，增加来源、结算和游标断言时两轮分别有 2 项失败，修正后通过。另对上面的已结束 dispatch 做了只读实测。没有故障注入、登录、业务消息发送或部署。

后续仍需宿主提供针对原活动聊天和原失败回合的定向继续/确认接口，以及经过授权的自动守卫事件订阅与通知路由。这组历史验证早于本机周期检查。

本机周期检查的离线回归覆盖实际项目入口、重复检查及重启去重、外部工作区拒绝、结算停止和 25 ms 测试超时后 Node 仍保留环回端口的复现。该夹具通过自己的 IPC 关闭监听并等待进程退出。
