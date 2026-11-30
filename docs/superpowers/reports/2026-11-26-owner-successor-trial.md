# 原项目负责人开立后继试验

**本次交付是新版本的操作。** 当前 R5 仍持有原试验和第一条失败记录。后继代码基于合入原生认证前修正的 7711211，产品提交依次为 26755fb、0cff34d、5f65dde。生产 R5 和已定版的 R6 备用包均没有这个按钮。本次未切换服务、重发消息、认证或调用真实模型。

## 负责人怎样操作

1. 在负责人安排的窗口正式结束 R5 原试验，核对原进程退出及同库封存，然后按已验收的 atomic 单写入者交接装入含本次修正的版本。保留原 Core、SQLite、批准、enrollment、dispatch、两项进程退出回执和旧源。若结清、原物理库、项目绑定或收件状态无法确认，暂停交接。
2. 在新版本的原 Cingcing 项目管理面板选择「准备后继试验指令」。对应的只准备入口是 `prepare-owner-pilot-successor({projectId})`。它显示原失败 dispatch、一次登录和两次模型提交的共享剩余额度，以及两分钟内有效的完整命令。面板调用方无法凭 projectId 或布尔参数开立试验。
3. 原负责人在原飞书项目私聊发送**一条新消息**：第一行粘贴面板原样给出的命令，第二行填写新的第一轮正文。命令形式为 `/cingcing-pilot 恢复这次零提交试验 开立后继 <前序 dispatch ID> <一次性随机值>`。这条真实私聊消息同时授予独立后继试验权限、选入第一轮。旧正文和旧消息 ID 均不重放；这一步无需另一张审批卡。
4. 用「查看本轮输入或登录码」完成同一次受限设备认证。第一份发送回执持久化后，面板才显示第二轮的新前缀。用该前缀在同一私聊发送另一条新消息。两轮使用同一新建的隔离 provider thread；普通输入继续走原路径。核对两组新 source、dispatch、各自的飞书发送回执后结束。

## 证据与额度

- R5 读取到的当前账本和原来批准范围决定前序是否可核对。旧路由必须收束为 closed，唯一来源必须已确认 admitted 并与同一物理账本的 message、task、enrollment、dispatch 和私聊目标一致。只接受本次未绑 launch/session 的 store_unavailable，要求唯一 launch 的停止回执、probe 与 app-server 各自的退出回执、无在途占用、无旧登录意图、无旧 session/turn/外发结果。缺记录、歧义及未知提交均拒绝开立。
- 对 R5 做了两种验证。原 relay 接收末次关闭以后的明确撤权后，持久 Core 和 12 张 SQLite 表未出现新的撤权原因。独立调用真正的 A1.transition 得到 revoked，同样未产生第二条持久原因。两者验证的是不同入口；原记录及 cached ended 都无法证明从未发生业务撤权。后继的授权来源是当前真实 Feishu 入站中的新命令。原 enrollment 始终保持 revoked。项目级封锁、权限或绑定无法验证时，新的命令也不会开立。
- 新授权必须来自当前受控 Feishu 槽的已核验回调。普通对话、HTTP/历史 DTO、群聊、错误 actor/chat、已入账的 source/event、过期或已消费命令均不授予执行权。项目、账户和工作区沿当前真实启动观察重新核验。第一条正文由原 Runtime 私有输入关联和受限 fork 派发。
- Core 持久记录操作 ID、原批准、前序 dispatch/enrollment、当前参与者与新 event/source 摘要。SQLite 在第一条新 dispatch 的同一事务中复核前序、目标、时限及操作 ID，写入唯一的 `managed_owner_successor_operations` 关联；后续修改或删除该关联会被数据库拒绝。任一端缺原回执都只可对账，不产生自动重试或新额度。
- 每次受限登录意图和每次提交都在原 SQLite 写事务内按原始与后继 enrollment 合计计数，限一次登录、两次模型提交。原 store_unavailable 的 dispatch 是零提交证据，完整保留。已有或未知的实际提交占额度。临时副本中把登录意图放到另一 enrollment 后，真正的 reserveRestrictedLogin 被拒；把一个未决提交放到前序、留一个已提交在后继后，真正的 markSubmitting 被拒。
- 原 `inspect-owner-pilot.ledger` 报告合计登录意图、提交、接受和终态回执。新增 `successor.operationId`、`predecessorDispatchId`、`predecessorSourceKey`、`firstDispatchId`、`firstSourceKey` 关联旧失败和首个新输入。第二次提交尚无模型 ACK 时，预期为 1 登录、2 提交、1 接纳、1 终态，第二份飞书回执为空。两轮确认后为 1/2/2/2，有两份独立发送回执；在同库重开后仍可读取。不能关联时返回 unknown。

## 验证范围

原 Main、Runtime、隔离 WS、Context 子进程和物理临时 SQLite 联合回归覆盖前序失败、关停、重启、挑战过期、错误来源、旧输入拒绝、并发与重复选入、第一份回执后解锁第二轮、第三条拒绝及重启对账。另核对缺少停止或进程回执、目标缺失、正文冲突、生命周期不明、已有登录意图和残留 workspace reservation 均拒绝。生产截止交接前无需发送测试正文。

可复跑 `node --test --test-name-pattern='prelogin-successor|withdrawn-after-close|successful business revocation' test/prompt-integration.test.mjs test/managed-runtime-route.test.mjs`。真实受限程序的独立验收 worker 另行报告；该验收仍使用合成认证及外部回执。

在最终产品树上，上述相关套件串行复跑 396/396 通过，另通过离线构建、主进程与 Context 实包语法核对和面板 UI 冒烟测试。一次早期并行回归的既有 scoped-stop 用例报 owner_busy，定向重跑及最终串行整套均通过。

**回退版本要求。** 发布时应从同一新源码构建配对的普通 v6 回退包。后继开立后，Core 将保留两个不同授权在原私聊的路由，SQLite 也有不可改写的前后操作关联。旧 R5/R6 程序的多路由校验不能读取这种新状态；不要在后继已经入账后用旧程序或覆盖旧库来恢复服务。配对回退的 reconcile 会核对原、新 Core 关联及 SQLite 操作、消息、提交和发送回执。
