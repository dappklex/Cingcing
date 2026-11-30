# R5 第一条试运行输入的恢复边界

**当前 R5 没有继续这条 dispatch 的受支持操作。** 已复验运行中的控制入口和正常退出后的行为。修复执行器可以消除下一次启动的故障，现有 R5 仍不会重新调度已接收的输入。无需负责人重发当前消息；重发不会恢复。

## 现场证据

只读检查匹配到了同一项目、批准、enrollment、Core 来源、dispatch、SQLite message/task 和 conversation。Core 来源已 admitted，dispatch 的 code 为 store_unavailable，launch/session/generation/epoch 均为空。唯一 launch 已 stopped，有 stop_receipt，两项子进程（probe、app-server）均有 exit_receipt。检查时没有 workspace reservation、登录意图、turn、模型回执或飞书发送回执。此时 enrollment 没有生命周期终止记录。

受限登录路径先通过 reserveRestrictedLogin 提交同库唯一意图，再写 account/login/start；真实模型提交先持久化 markSubmitting 后才 invoke。上述证据支持本次尚未发出这两种请求。原生握手可能已写，生产失败的具体原生步骤由执行器调查确定。dispatch.launch 在绑定 provider session 时才写，所以本行不能单独出具与 launch 的直接关联证明；此处是同 enrollment 内唯一 launch，另外核实了整个账本的零登录和零提交。

## 在原 R5 产品代码上的复跑

从生产 R5 构建提交 9a3c0a0 解出未修改的产品代码，使用原 Main、Runtime、Context 子进程、SQLite 与隔离 WS 入口。临时库注入合成选入输入，替身 app-server 在 initialize 后退出。此注入用于到达相同的失败与清理状态。替身只记录到 initialize，登录和模型请求数始终为零。另复跑已有丢失提交回执反例。测试计数 4/4（含子测试）。

| 操作 | 实际结果 |
|---|---|
| 同进程再次 start-owner-pilot | 返回 enabled，launch 数仍为 1。 |
| 读取 owner-pilot-input、调用 managedReconcile | 第一轮保持 awaiting_receipt；reconcile 返回 blocked，原 dispatch 保留。 |
| 通过真实测试 WS 入口重复投递原消息，或用新的 message ID 套用已使用的第一轮前缀 | dispatch、原 task/message、launch、进程数及写出计数均不变。没有第二轮前缀，也没有外发回执。 |
| 在面板结束后关闭，或直接正常关闭实例 | 两条独立用例中，原 enrollment 均持久变为 revoked。 |
| 在同一物理 SQLite 文件上重启 | 原批准锚点及行 ID 保留，start 拒绝，输入状态为 inactive；无登录、模型或飞书写出。 |

原路由的来源去重持久化，重启后已有 ID 只能用于核对。Runtime 入站 proof、关联当代 Feishu 槽的检查、已消费 marker 对应的选入证明、Context attachment/association、outbound commit 通知和原消息发送来源绑定均属于原进程。R5 的普通去重路径只排队非 duplicate；对账入口不能从历史行构造这些能力。R6 的正常交接要求原会话已结束，且其新 Main 拒绝为已有 anchor 再次 attach。换版本能保留审计进度，不能恢复该输入的执行权限。

## 最小替代路线

现有范围下应保留原输入和账本，等待执行器确认修复；单独替换二进制、再点启动、重新发原消息或另发第一轮消息都无法完成当前试运行。也没有理由在已撤权的 enrollment 上恢复执行。

若负责人接受改用一次新的、独立可审计的生产试验，最小产品变化是支持同项目原负责人显式开立后继试验并选入**一条新消息**。前序失败事实、原审批和配额记录继续保留，后继试验必须有区别于原已消费授权的明确依据，并把已用与在途额度计入原总上限。这是替代方案，现有 R5/R6 没有该开立入口，既有两条决定也不能改 ID 再签一次。新消息用于取得真实的当代来源和对应飞书回执能力；它本身不足以开立后继试验。若必须继续同一条输入、同一 enrollment，又必须保持 R5 正常交接及撤权语义，则当前部署没有可执行路线。

本次仅提交离线回归与报告。生产 R5、原消息、原批准和原账本均未修改。
