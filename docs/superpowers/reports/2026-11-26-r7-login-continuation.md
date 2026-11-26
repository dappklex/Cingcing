# R7 零提交后的单次登录续办

## 原现场与交接

在基线 282be94 的 R7 站点，从 site.json 绑定的原 SQLite 和 Core 只读核对到两个 enrollment、两条已选入的首轮来源。R5 登录意图为零，R7 登录意图为一且关联原 launch。两条 dispatch 都记录 store_unavailable，launch/session/generation/epoch 均为空。两个 launch 均有停止回执，四个子进程均有退出回执，原试验没有模型提交。检查时 R5 路由已 closed，R7 路由仍为 enabled，R7 enrollment 没有撤销行。临时副本模拟正式结束后，续办核对返回的 R7 operation 和 dispatch 均与原 Core 匹配。副本已删除。

282be94 的准备入口在 Core 已有 ownerPilotSuccessor 时拒绝，底层登录保留也会看到 R7 的唯一已用登录。既有 prepare-after-r5 只接受 R5 的路径及库存哈希，交接检查只接受一条路线。新版本提供 prepare-after-r7，固定 R7 的原库存摘要 a79409580944bbf269d83aabbea73c98bf31c1f275247866d7c859642f75581b，实查 candidate、rollback 各 23 个文件均匹配。交接验证会核对两条路线、登录与出站账本、原始投递、原操作、物理库和进程回执。

负责人在原 R7 窗口通过「结束试运行」正式结束，按既有单写入者流程安排新包及配对普通 v6 回退包。发布准备入口为 `node scripts/stage-owner-pilot.mjs prepare-after-r7 <新发布目录绝对路径>`。沿用原 verify、停旧 writer、R7 seal-rollback、候选 seal 及启动流程。发布前仍需重新核对项目连接。一次只读快照中 9 个活动项目有 1 个 connected，目标项目显示 reconnecting，既有 assertPilotConnections 要求原项目全部恢复。本次未操作现网发布、登录或发送。

## 负责人续办

1. 在同一项目点「准备后继试验指令」。面板从原物理库核对两段历史并生成两分钟有效的指令。第一行会明确写有「授权再登录一次 同账户同工作区」，并绑定 R7 的前序 dispatch 与随机值。
2. 负责人在原飞书私聊发送该指令，第二行填新的第一轮正文。沿用原两份决定、原始批准入站凭据、同一项目绑定，以及官方 Codex 账户与工作区核对。只有当前 Feishu 回调的原始消息能选入，收到旧消息或重复事件不会产生新的授权。
3. 负责人完成面板显示的这一次设备认证。第一轮必须有真实飞书发送回执才会出现第二轮前缀。第二轮用新消息选入，复用续办的隔离线程。检查面板可追溯两轮不同的来源、投递和回执。三次 enrollment 共享两次模型提交，累计登录为历史一次加续办一次。
4. 新授权独立记在 Core 的 ownerPilotRenewal 和 SQLite 第二条不可改写的操作关联中。登录意图在调用前以事务保留。续办认证回执丢失时，原登录保持已用；发送不确定时，对应外部消息 ID 保持空。重启后仅对账。

## 离线验证与合并

续办 fixture 从 R5 登录前故障开始，实际走 R7 入站、登录写入、回执丢失、进程退出及正式结束，再走新授权。历史 fixture 固定 R7 的粗粒度故障码，兼容更新后的诊断。成功场景覆盖两份不同的发送回执；另两场分别丢弃续办登录返回和第二轮发送回执，随后重启、重送原来源并核对计数。测试使用临时账本、合成身份与本地回执。原生边界的既有回归也继续运行。

可在工作区复跑：

```sh
timeout -k 5 180 node --test --test-concurrency=1 --test-name-pattern='prelogin-successor|two fresh successor DMs|native provider reply loss|withdrawn-after-close|successful business revocation' test/prompt-integration.test.mjs test/managed-runtime-route.test.mjs
timeout -k 5 220 node --test --test-concurrency=1 test/core.test.mjs test/conversation-store.test.mjs test/managed-executor-{store,freshness}.test.mjs test/managed-migration-preflight.test.mjs test/owner-pilot-{atomic-predecessor,recovery,release-egress,v6-fallback}.test.mjs scripts/fixtures/verify-owner-pilot-atomic-cutover.mjs
```

与 main-sender 同改 src/main.mjs、src/context-control.mjs、ui/panel.mjs、test/prompt-integration.test.mjs。本提交负责入口、账本和发布前序核验，main-sender 负责认证截止与错误分类。合并后应保留它的 challenge 截止传递和原始错误诊断，并保留本提交的 R7 历史 fixture。

运行结果为入口与认证回归 10/10、存储与交接回归 104/104、离线构建和两项 UI 冒烟通过。在临时目录将 main-sender 当时的 13 个已修改文件与本工作树三方合并，面板截止及三种续办 fixture 共 4/4 通过。正式合并和现场操作由负责人执行。
