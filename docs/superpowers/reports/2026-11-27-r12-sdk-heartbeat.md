# R12 SDK 心跳诊断

## 现场证据

R12 的停机后观察档 22:53:34–22:58:43 有 62 次取样，八项保护中同时在线的峰值为 7。随后 23:00:54 生成了实际候选完成回执，记录了全部 9 项。当晚 23:05:43 对同一 writer 的新快照显示 7/9 connected，保护项中 instabox 当时未在线。完成回执证明记录时的恢复。当前就绪以新观察为准。

核对了 R12 隔离 Worker 打包的 `@larksuiteoapi/node-sdk` 1.76.0、工作区锁定的同版本和 R12 目前可读的连接元数据。R12 没有逐 socket 的关闭分类，也没有心跳计时器的实际执行时间。这些现场数据无法区分本地回调延迟、无入站帧和其他 socket 关闭。

## 受控复现

- SDK 完成 WebSocket 升级后会马上发应用层 ping。每次 ping 设一个 30 秒 watchdog，SDK 的任意应用层入站帧会清除它，连解码失败的帧也会先清除。Pong 可更新服务端给出的后续 ping 和 reconnect 参数。这个计时器与 10 秒升级握手、SDK 的 15 秒 endpoint discovery 各自独立。
- 在同一真实 SDK、实际隔离 Worker、本地 WebSocket 和现有 IPC 上，把心跳窗口缩短到 300 毫秒。静默服务端引发 watchdog，正常 Pong 使连接通过原窗口，随后由本地对端主动关闭产生另一类事件。
- 在 Worker 中阻塞事件循环约 650 毫秒，模拟处理停顿。静默连接的 watchdog 只在 Worker 恢复后执行，实测报告的单调耗时超过 600 毫秒。另一用例让 loopback 对端在暂停期间送出有效 Pong；该运行中，Worker 恢复后先处理了排队帧，维持 connected，后来对端主动关闭时能看见 SDK 已处理过的 Pong。两条路径说明时间窗口内的网络往返与 SDK 处理时间是独立事实。真实系统休眠没有在现场复现。
- SDK 每发一次 ping 就会撤销上一轮 watchdog，再从头计时。单独用同版本 SDK 对不会回答的本地 socket 测试，200 毫秒超时配 50 毫秒 ping，650 毫秒内发出 13 次 ping，watchdog 为零，仍显示 connected。改为 1 秒 ping，330 毫秒后已有一次 watchdog，状态为 reconnecting。这是可复现的漏判边界。现场没有证据表明 R12 在这批掉线中使用了比 30 秒还短的实际 ping 周期。

## 修复与现场使用

实际 SDK 在 `onReconnecting` 返回后才写入新的 `nextConnectTime`。旧 Worker 在回调栈内读到上一轮时间。三条本地实 socket 用例均在第一条 reconnecting 报告复现。补丁把观察移至当前调用栈之后的微任务，第一条状态即可报告当前 SDK 退避；实际尝试和换代条件沿用原路径。

补丁在既有同代健康帧和面板快照中增加可选的 `transport.lastDisconnect`。每代只保留最近一条，含观察时间、SDK 最后记录的 ping 时间、经过 SDK Pong 处理路径的最后时间及固定原因。SDK watchdog 发出关闭命令后报告 `heartbeat_timeout`，其余 SDK socket 关闭回调报告 `socket_closed`。前者还报告从最后 ping 到 watchdog 回调的单调和墙钟耗时。IPC 严格校验字段，只投影固定原因和时间戳，无逐 ping 上报。观察数据不参与连接准入。

复发时在同一项目、同一代关联 `lastDisconnect.at`。接近 30 秒的 `heartbeat_timeout` 表明 watchdog 到期前 SDK 未处理入站应用帧，可与原时点的网络或服务端证据对照。显著超出 30 秒时，比较单调和墙钟耗时，并查同一时段的宿主挂起或事件循环停顿。若为 `socket_closed`，从对端或路径关闭方向查证，单靠该标记无法归因。第一条 reconnecting 上的新退避时间用于安排同代复查。任何就绪结论仍需当次连接和对应 Core 状态。

如果后续读到服务端实际 ping 间隔短于 watchdog 窗口，可在 SDK 端修复为仅为首个未获入站帧的 ping 启动截止时间。用实 socket 复验连续静默能触发截止、及时帧能撤销、重连和 dispose 能清除旧代计时器。本次已有的现场证据支持诊断和退避投影修复，心跳时长和重试策略保留现值。

首轮并行回归有一项既有非法序列用例因测试端提前送出坏帧而在 startup 先收到 `protocol_error`。在未修改的 R12 基线重复同一用例 10 次，2 次复现。以 `f13ef55` 为基线的修后串行回归中，Host/Runtime 组 157 项及 Worker/SDK/面板组 126 项均通过。Manifest、JavaScript 语法检查和离线打包通过。
