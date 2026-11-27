# malformed 夹具在 ACK 前停止的原因

主工作区样本 `/private/tmp/cingcing-owner-wire-so40wmr5` 的真实合成 app-server 产生了接纳回复。测试桥在转交第 1 帧时已被控制器拒绝；排在第 5 帧的 ACK 和第 13 帧的配额通知均未到达原故障注入点。SQLite 的 1 提交、0 接纳与该顺序一致。

| 实验进程的原生 stdio 顺序（从 1 开始） | 已核实的关联 |
| --- | --- |
| 1：thread/started | 嵌套的 params.thread.id 等于模型实验进程的线程 ID，与控制器所属进程的线程 ID 不同 |
| 2–3：MCP startupStatus，starting、ready | 两条均来自实验进程自己的 cingcing_context 和同一线程 |
| 4：warning；5：turn/start 回复 | ACK 含 inProgress，provider turn ID 与第 19 帧的终态一致 |
| 13、17：account/rateLimits/updated；19：turn/completed | 首次拒绝记录是 thread/started；未生成 accepted-observed 标记 |

原始 `turn-1.reply` 的 SHA-256 是 `56ecec3838d1093f2a617baf2a78c375cfca67cf6a57ff65a4cc7a9d3a4dd8ba`。原夹具在 thread/start RPC 返回后打开 turn 采集，同一原生进程异步送出的三个启动通知落入了下一段。桥只映射 turn 事件顶层的 params.threadId，外来 thread/started 仍然携带自己的嵌套线程 ID。控制器按已有的 foreign_thread 校验关闭传输。调度可以改变通知到达的先后；这次 8 秒超时是等待已无法到达的接纳回执。本样本不能用于归因生产 R9。

## 修复和验证

仅修改离线夹具。在模型实验进程发起 thread/start 前开始记录，由同一个接收循环按原生顺序采集。真实 thread/start 回复、同线程 thread/started、同线程同服务 MCP starting/ready 四项齐备后才允许发送第一个 turn/start。只有这四个经过关联校验的原始对象留在启动阶段。其他帧保持原顺序。控制器所属进程仍通过自己的管道直接投递它的启动通知。

两份独立的原生管道记录都核验了线程身份。一次正常两轮中，模型进程依次给出 thread/start 回复、MCP starting、thread/started、MCP ready；控制器所属进程依次给出 thread/start 回复、thread/started、MCP starting、MCP ready。夹具允许这两种顺序。两端不必碰巧以相同的顺序启动。

故障从明确的接纳边界注入。注入前，夹具用该 dispatch 和 submission_id 查询临时 SQLite，区分 submitting 且无接受回执、accepted 且 provider turn ID 和接受回执匹配两种状态。原 post-ACK 用例仍须等到宿主独立核实同一 source、同一 provider turn 的持久接纳并释放标记。新增的 pre-ACK 用例独立检查零接纳，并在拒绝后实际递交迟到的原始 ACK 和终态。

| 输入 | 持久接纳前 | 持久接纳后 |
| --- | --- | --- |
| 同一份合法配额通知 | 继续处理 | 继续处理；两轮各自取得接受、终态和 sent |
| 缺字段的配额通知 | 1 提交，0 接纳，provider_unavailable | 1 提交，1 接纳，accepted_protocol_invalid |
| 未知通知 | 1 提交，0 接纳，provider_unavailable | 1 提交，1 接纳，accepted_notification_unsupported |

四项负例均保持 uncertain、writer_held=1，结果、终态、outbox、发送均为零，也没有第二轮标记。正常用例有两份分别关联的 sent。固定原 R9 worker 的另一次对照也通过了它原有的 post-ACK 拒绝断言。生产适配器、既有超时和生产账本均未修改。

## 复跑

在已挂载受审 v5 的原 macOS 工作树执行：

```sh
/usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py
for fault in malformed-before-ack malformed unknown-before-ack unknown; do
  /usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py --fault "$fault"
done
```

每次正常退出都复查两个线程的启动顺序与标识、每个注入点的持久接纳状态以及相应账本结果。私有证据保存在本工作树的 `.superpowers/evidence/ack-order-910967ac/`。
