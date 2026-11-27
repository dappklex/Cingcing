# R9 首轮已接纳后的结清与下一次验收

2026-11-27，基线 `130cf83`。R9 原授权家族合计提交 1、接纳 1、终态 0。10:20:23 的只读联表中，dispatch 指纹 `f7924762e7`、来源指纹 `72692efa52` 对应的 launch 和 session 都是 active，probe 与 app-server 都已有退出回执。10:21:27 再读，launch 已 stopped、session 已 released，各有停止回执；原 turn 保留提交 ID、provider turn 和接纳回执，仍为 uncertain，writer_held 为 0。停止后原因是 physical_stop_unreconciled。业务结果、outbox 和发送回执均为 0。单写释放指该轮 writer 与 launch 的 workspace 占用。读取时 Core 的原 activation 仍为 enabled/enabled，原来源与 SQLite dispatch 对得上。单凭该字段无法认定可以继续或重投。现场改变发生在两次读取之间，本次工作全程只读，触发方未核实。

## 两项离线实证

1. 使用原产品面板 handler `end-owner-pilot-input({projectId})`、真实 Main/Context 和临时 SQLite。只在测试边界替代飞书和模型；等真实持久化 acceptance 后让模拟 provider 退出。结束前同时验证两项退出回执、active session/launch、uncertain/submission_unknown、writer=1、workspace reservation=1。结束返回 ended，两项占用均降为 0，session/launch 的停止回执一致，原两项进程退出回执不变。原 turn、submission、provider turn、accept receipt 的 ID 不变，状态为 uncertain/physical_stop_unreconciled。重复结束，再重启测试插件，重送相同来源与旧口令、请求原 start 和 prepare-successor，仍只有原一次登录及一次提交，零终态、结果、outbox、发送，无新增接纳。源代码无需修复。面板正常入口是「结束试运行」。已结清的现场无需操作。
2. 对原 Core 和 SQLite 做只读关联，在无 WAL/journal、复制前后原文件元数据一致时，通过 SQLite backup 取得临时副本。同一副本分别启动并关闭两个全新的产品 Context 子进程。外来进程按 owner_conflict 拒绝控制旧 dispatch；两次启动前后全库逻辑导出逐行一致。临时真实数据副本随验证结束删除。此项验证原数据重启，第一项另行验证 Main 与原入口重放。

本机最短复核命令如下。临时目录保留的是基线源码、合成演练与日志。

```sh
cd /tmp/r9-offline-settle.cJNYTe
node --test --test-name-pattern='R9 accepted-exit' test/prompt-integration.test.mjs
python3 copy-check.py
```

## 独立两轮所需的决定与实现边界

原家族上限 2，已花 1，账面余 1。未知也计费；余量无法完成两轮，也不能解锁旧来源或旧 activation。现有 prepare-successor 只接受无提交且无 owned session 的指定前序失败。原试验的零提交门禁、共享上限、历史收据和重放拒绝均应保留。当前基线的 ownerPilotApprovalId 源自固定的一对决定，Core 已有 ownerPilotLedger；仅换消息、运行 ID、项目或旧续期口令都不能建立独立试验。

独立验收需先有单独审阅的产品入口，把新决定 ID、费用批准、试验 ID、独立预算和范围绑定到新的 enrollment，并追加可审计记录。新入口应先核实旧 launch/session 已停止释放、无旧 writer/工作区占用，隔离仍 enabled 的旧路由，保留原物理账本和旧未知记录。预演应验证同一 workspace 单写、重启拒绝旧输入、两次上限和原失败后继拒绝。主发送方负责的传输修复需另行验收。当前没有可执行的新试验授权命令。

负责人可另行明确授权同项目、原私聊、同账号和工作区的**全新**独立试验，指定模型/订阅与费用承担，最多一次新的临时登录、两次新的模型提交，以及各轮一次向该私聊发送答复。每次已提交或结果未知均占用该轮，首轮无可核验送达回执即停止。新预算 2 独立于旧余额 1；如新试验两轮均提交，两次试验实际累计 3 次。准备文案不生成授权、登录或模型输入。

正式执行还需负责人本人提供两条不同来源 ID 的新私聊输入。第一条绑定新试验及第一轮正文；核对该轮 submission、accepted、terminal 与飞书成功回执和 external message ID 后，才发带第二轮新标记的第二条。逐轮校验独立 dispatch/turn 与发送回执。旧 R9 的输入、接纳回执和剩余额度均不能充作其中一轮。
