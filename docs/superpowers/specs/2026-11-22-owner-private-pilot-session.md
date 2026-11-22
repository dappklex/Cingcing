# 同项目负责人私聊的两轮隔离试运行

## 已可运行的入口

在使用原 atomic Main 的测试实例，打开「项目 → 管理 → 核对试运行批准」。面板仅提交 projectId。Main 从原 Core 的一次快照定位批准卡的私聊回执、原项目、应用及负责人，在同一快照执行两决定预检。结果显示匹配状态和原私聊是否已有历史。缺 Context 关联、缺决定或目标不符时返回拒绝。此操作只读，默认 legacy 实例继续使用既有面板。

```sh
node --test --test-concurrency=1 --test-name-pattern='^owner pilot preflight|^Main.s original isolated ingress automatically sends two same-thread canonical outboxes' test/prompt-integration.test.mjs
node --test test/owner-pilot-selection-design.test.mjs
```

第一个命令分别运行面板预检和原 Main 两轮 fixture。前者用两份完整回执得出 matched 且 coreFresh 为 false，缺证时没有登录声明、路由请求或 provider trace。后者走原 Context fork，模拟认证一次，以两条模拟飞书 SDK 成功回执结算同一线程的两轮输入。两个 fixture 使用各自的临时状态。第二个命令是下述设计的可执行例子，使用真实飞书解析器、磁盘 Store 和 Runtime，认证、额度、业务提交及发件未接入这个例子。

## 最小面板操作及来源

建议仅在受控 Main 提供「启动隔离试运行」。处理器只收项目 ID，在原 Main 重新核对项目、两份决定、当前原服务、绑定修订、原 owner 物理元组。由独立来源核对当前账户和精确工作区，在实际登录边界取得一次持久额度后由负责人完成官方 device-code 挑战。面板在内存中给当前负责人展示挑战；不写入 Core、日志或聊天。启动结果不明时保持占用。每次模型提交须由独立额度接口按原批准、source/dispatch/turn 在实际提交边界扣占，额度与输入槽分别对账。

会话就绪后，面板显示「复制第一轮前缀」。负责人把前缀粘贴到项目原私聊，下一行写正文。第一轮外发回执在原 outbox 记为 sent 后才签发第二个独立随机标记。格式为一行 `/cingcing-pilot <本轮随机 UUID>`，从第二行起保留原文。标记只表达本条消息选入哪一轮。真正来源仍是原 Feishu 连接上由 Runtime 持有的私有 callback proof，且需匹配当前应用、owner、项目、p2p chat 和绑定。在飞书已经接收的普通消息不能事后通过面板重投。已接入试运行的项目识别此保留指令，错误标记只拒绝本条操作；其余普通输入沿原路处理。

## 独立会话和停止语义

1. 在原项目内分配唯一 pilot session ID，记录原外部接收目标与独立的内部 conversation/channel 之间的映射。沿原 v5 restricted profile、原 Context fork 和原发送器工作。A1 的 schema、context-protocol 的 binding、executor-store 的 enroll/claim 和 Main 出站 target 投影现在都要求同一 canonical 私聊 scope。增加专用版本，仅允许原 Main 创建已批准会话的逻辑 scope，绑定原 `private:<chatId>` 和独立 session ID。模型的 MCP 历史授权仅指向新 conversation，发送目的地仍由原证明给出的真实 chat ID 确定。
2. 在原 Main 回调 / Runtime.incoming 进入整群 fence、sessionInput 和普通排队之前分流。先检查已有全项目权威封锁和旧整会话激活，再检查试运行原来源与保留指令。独立 session 使用专用启用记录与 session 范围的 fresh 检查；原审批卡、原私聊消息、默认对象及旧 route 激活记录均保留。原 managedRuntimeRoutes 的 scope 匹配规则继续生效。直接复用整私聊的 reserve 会先写入 deny，随后 activate 才发现历史不 fresh，因此不能以此探测启动资格。
3. 用原 Store 串行事务认领 slot，保存 session/slot、项目、绑定、消息 ID、event ID 和完整 canonical 输入摘要。重复回调、同 ID 内容变化和未获批准来源不能领取新的工作。实际实现还应在同一事务查原 Core 去重键和所有历史试运行来源，校验启动代际与当前权限。发布 ACK 后仅最初的原回调可继续；重启后的记录只能阻止重发。在 child 侧把该记录关联到 enrollment、dispatch、turn、outbox、attempt 和 externalMessageId。提交状态或发送回执丢失时做精确 lookup，不重新提交或重新 send。
4. 点击「结束」先同步封住本 session 的新选入，在 Store 标记停止并等待原 child/发送器/回执结算。仅可用原 source 和 attempt 完成已接纳工作。保留占用及不确定状态。普通私聊、原审批卡与既有群一直走原路径；已选入的消息即使重放为普通正文也按原 external ID 去重。恢复时读取持久的选入记录，缺失、损坏或跨代际有疑义时拦住试运行并报告未知。不得丢弃原全局封锁或重发历史业务。

## 证据与剩余验收

可执行例子在同一 Store 中竞争认领第一条，验证第二条原文、拒绝跨 chat 和第三条，模拟第二轮未知后关闭并重新加载 Store。它随后把原输入、修改正文的重复输入和新普通输入交给分流器，校验普通输入只被既有 Runtime 投递到原 terminal 一次。该例子中的 fixtureOwnerPilot 是测试状态；生产还需不可删除和不可回退的 schema 校验、原提交者证明、关闭/在途提交竞态、旧存量恢复及原出站两条真实回执的联合验收。

账户 worker 提交 4d921d0 记录了只读调查，尚未取得精确 workspaceRouting 回执。额度 worker 的 d0a2e34 已在受限 fork 内部接通 SQLite v6。Main 集成应沿原 enrollment/launch 装配：在原账本中用由这两份批准固定导出的 approval ID 取得唯一 enrollment，保持它与同一个隔离 conversation 的一对一关联。重开面板、进程重启或重新申请 slot 均不得重新生成 approval ID、创建另一份数据库或另挂 enrollment。codex-stdio 在 account/login/start 写入前走原 executor 的 reserveRestrictedLogin({enrollmentId, launchId})；ConversationStore.markSubmitting 在同一写事务核对原登录/dispatch 关联和该 conversation 历史全部非空 submission_id 后签出是否提交。面板不另行预扣，也不新建可从 IPC 调用的 reserve 接口。旧库迁移与不确定占用沿用该 worker 的实现；本分支未复制其改动，合入时由协调者配对该提交。正式入口应在缺任一来源时止于只读预检，保留零挂接、零登录与零模型提交。当前可运行命令均为本地验证，不会启动负责人真实试运行。

## 原项目批准与 SQLite v6 的同库核对

原 atomic Main 的私有装配现在把两份已核实决定映射为唯一的 `owner-pilot-<trial UUID>-<login UUID>`。批准修订固定为 1。首次挂接受限 profile 时，原 Core 串行事务再次核对两份私聊回执，在发布 A2 attachment 前保存不可改写的 ownerPilotLedger。记录包含项目、应用、原负责人、绑定修订、私聊和原 Context SQLite 的物理文件标识。请求必须使用原 Main 的 conversations.sqlite 路径。文件标识来自实际打开文件的设备号、inode 和创建时间。无法建立文件标识时该挂接拒绝。普通 fixture 无法使用该批准名。此 Core 记录仅防止重复签发；登录意图和模型提交仍由原 SQLite 写入。

进程退出、首次发布响应丢失、换库或复制库，都不允许用两份旧决定再签发一个 attachment。原项目面板从当前真实 Context 的已打开连接查询该批准的唯一 enrollment，关联 conversation、dispatch、turn、accepted 和 terminal receipt。面板仅显示观察到的计数。未形成 enrollment、物理文件不符、历史登录状态未知或来源不完整时显示未知；没有 Core 绑定时显示未绑定。该查询不会创建会话、扣额或发出写入许可。操作依赖原 Core 的不可回退记录和受信任的状态目录；本地存储的外部整体回滚不能作为可重新启动的证据。

在有 Node 24+、项目依赖及已审查只读 v5 制品的开发环境中执行：

```sh
node --test --test-concurrency=1 --test-name-pattern='^owner approval binds|^owner pilot preflight|^the reviewed owner approval' test/prompt-integration.test.mjs test/core-managed-runtime-routes.test.mjs
```

临时 Core 和 SQLite 用合成决定、模拟认证及模型响应走原 restricted fork。正常用例观察 1 次登录意图、2 次提交、2 份接纳回执和 2 份终态回执；丢失 turn/start 回包时，重启后仍有 1 次登录意图、1 次提交、0 份接纳及终态回执。停用后，普通私聊输入仅进入原负责人一次。两种用例均验证同内容的新 inode 与空库无法恢复原预算。制品未挂载时，runner 明示跳过依赖原制品校验的子用例。该 fixture 使用私有控制接口投递合成输入，尚未把显式选入的飞书输入接到生产会话；上述计数中的回执来自 provider 提交和终态接口。

本轮只读挂载制品后，上述定向命令通过 27/27，另一次 Context、协议、SQLite 和 Core 回归通过 62/62，manifest 与语法检查通过。较宽回归 207 项中 205 通过，两项 deadline fixture 超时取消；原样单独重跑通过 2/2。完整打包在 Feishu WS 模块边界检查停止，独立检出 85b0637 可复现：worker 导入 feishu-ws-control.mjs，构建白名单仅列 worker 和 feishu-inbound.mjs。本次未修改该边界，未安装或部署。
