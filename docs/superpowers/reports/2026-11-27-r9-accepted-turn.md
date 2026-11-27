# R9 首轮已接纳，终态未知

**当前没有受信的只读入口可以取回这一真实 turn 的终态。** SQLite 保留了关联到原 provider turn 的接纳回执。原 app-server 已退出，结果、outbox 和发送回执均为空。即使远端实际完成过计算，现有证据也无法判定或恢复其正文。两个历史失败 dispatch、已消费登录和首轮提交保持原状。

## 生产现场

只读核对 R9 站点登记的 SQLite 物理文件身份和 Core 续办记录。数据库事务按同一项目、operation、前序、enrollment、approval、source、task、message、launch、session、generation、ownership epoch、turn 和原接纳回执关联。R9 发布源码是 `130cf8379be3f19e1c6eb0beba49953c13a4fdeb`，原 worker SHA-256 为 `a5723485a7290af9ffc8b77aa93a15f9e73d1ed2d3ca0f9ef0ead8681648fab2`。以下时间均为北京时间。

| 观测 | 实际保留的证据 |
| --- | --- |
| 10:13:38.560 / 10:13:43.662 | provider thread / turn 的 UUIDv7 生成时间。数据库没有接纳回执的独立时钟，这两个时间不能用于推断退出或完成时间。 |
| 10:16:30 | 唯一 turn 已有 submission_id、provider_turn 和关联的 accepted 回执；状态 uncertain / submission_unknown。session、launch 仍记 active，writer 与 workspace reservation 各 1。原 probe 和 app-server 均有退出回执，两个 PID 均已消失。 |
| 10:26:07 | 同一 turn 仍 uncertain，原因已成为 physical_stop_unreconciled。launch 为 stopped，session 为 released，各有停止回执，enrollment 已 revoked，writer 和 workspace reservation 均已释放。 |

两次读取均为累计 3 个登录意图、1 个 turn、0 个终态、0 个结果、0 个 outbox、0 个发送。dispatch 的 code 仍为 provider_unavailable。进程退出行只保存不可推导退出原因的回执 ID，没有信号、exit code、最后一条 WS 或 stdio 事件。释放本地资源没有产生模型终态，也没有返还已消费的提交。

## 取回和重复风险

- 受限程序只允许新建 ephemeral 线程，固定 RPC 白名单排除 thread/read、thread/turns/list、resume 和 fork。本地同一制品在真实合成线程仍存活且两轮已完成时，两个只读查询都实际返回了 `-32600`。原进程退出后也没有可复用的旧 stdio。
- managedStatus / 面板只能读取现有账本。控制器的 readTurn 读取当前句柄的内存快照。managedReconcile 可归并一个仍有关联的原始观测，也可能更新 uncertain 行，因此并非无副作用的远端查询。本次没有在生产调用它。账本可接受对原 turn 的真正迟到终态，但 provider turn ID、接纳回执和退出回执本身都不提供该终态。
- Main 仅在原发送器确认首份 sent 后生成第二轮 marker。故障夹具在接受和终态之间暂扣了原始流，核对原库中的同一 provider turn ID 和首条选入消息。它在首轮尚无发送回执时没有第二轮 marker。所有不明结果用例均保留一笔提交、一个接纳，无终态和发送；没有发起第二条输入。

## 本地可复现的故障及修复

原始 R9 worker 从发布目录复制到私有实验目录并复算摘要。实验使用同一只读 v5 二进制 `2a46804752d7722bb3f1b321e77ea36b6f2abfc71e490e457e995854cccce62f`。原控制器的 origin 检查在整个试验中启用。与此前 WS 联测一样，控制器归属进程与本地合成账号的 WS 进程隔离，测试桥只映射线程 ID 和 RPC 回复 ID。真实 turn ID、模型输入、原 Context 的工具结果、通知内容和发送回执按原链对齐。

本地模型服务在第一次采样加入固定上游测试使用的 `codex.rate_limits`。受限 v5 实际发出 `account/rateLimits/updated`。原 R9 worker 已收到 turn/start 接纳，随后把这条通知交给设备认证处理器并关闭传输，留下与现场相同的粗粒度记录。**现场没有保存该帧，无法判定 R9 当时是否遭遇了这项故障。**

修复只在原受限账号验证完成、登录通道已封口、当前进程身份和授权检查通过时接受完整配额通知。通知继续受原帧大小、通知数量、期限和字段类型校验约束，内容随即丢弃，不参与账号选择、业务额度或终态判定。后续未知事件、损坏帧和传输故障只将固定分类写进已有 dispatch code；已写入接受回执的 provider turn 必须匹配。结果仍标记 uncertain。

| 注入或控制 | 原 R9 worker | 修复后的 worker |
| --- | --- | --- |
| 原生完整配额通知 | provider_unavailable | 同一帧在 ACK 前后均可接收；两轮各自取得 accepted、terminal 和 sent |
| 接纳后原 stdio EOF | provider_unavailable | accepted_transport_lost |
| 接纳后未知通知 | provider_unavailable | accepted_notification_unsupported |
| 接纳后结构不完整的配额通知 | provider_unavailable | accepted_protocol_invalid |
| 原终态入库事务回滚 | controller_callback_failed | controller_callback_failed |

单独测旧 worker 的入库回滚时，本地服务省略配额事件，以便真正到达事务。未知或损坏通知使解析器封闭后，即使测试桥随后递交同一 turn 的真正合成完成帧，也没有写入终态或发送。EOF 后的原管道无法再承接迟到帧。事务回滚的结果、outbox、发送记录均为零。

另一次独立试验只断开模型 WS，保持原生 stdio 畅通。每次采样收到 response.created 后远端连接被关闭，HTTP 模型回退返回本地错误；一次 turn/start 实测触发 6 个 WS 模型请求与 6 个 HTTP 回退请求，原生最终给出同一 turn 的 **failed** 终态并正常退出。该独立试验只描述原生客户端的行为。网络断开、原 stdio 消失和远端真正产生了 failed 是三个不同事件，生产历史仅能确认进程退出和本地终态缺失。

## 复验

在已挂载固定制品、保留 R9 发布包的 macOS arm64 工作树运行。测试使用独立临时 SQLite 和合成账号，每个命令持有随进程退出的防空闲睡眠设置。

```sh
/usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py --r9-control
/usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py
for fault in eof unknown malformed rollback; do
  /usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py --r9-control --fault "$fault"
  /usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py --fault "$fault"
done
/usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py --ws-disconnect
```

原 R9 的 5 个对照、修复版 4 个故障和 1 个正常两轮场景均符合表中结果。正常场景获得一个 WS 升级、四个采样帧、零模型 HTTP 回退、两份不同的飞书本地发送回执；数据库中的两个 provider turn ID 均匹配原生终态。认证回归 75/75、执行器和账本回归 127/127。额外的 6 项集成首跑有 1 项在取得合成 Owner 时返回 owner_busy，单独复跑该项通过。早期夹具把接纳后短暂的 login 面板态当作 awaiting_receipt、另一次未释放测试暂扣的停止回执，均已修正；两种面板态都没有第二轮 marker。

脱敏生产快照、发版对照、故障分组证据和合成 WS 原帧保存在本工作树的 `.superpowers/evidence/r9-accepted-30/`。这份离线修复可进入候选复审，无法补回历史终态，也不授权续办或重投。
