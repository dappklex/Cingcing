# R10 独立试验的设备登录启动结果

**本次没有可交付给负责人的可信设备挑战。** 原登录请求在启动 RPC 取得可用结果之前失败。现场没有保存账户服务的明确拒绝，也无法确认服务端是否已经签发过设备码。已有登录意图计为一次，R10 独立试验的模型提交为零。

## 现场证据

按 R10 站点登记的物理 SQLite 身份，以只读事务核对 Core 的 ownerIndependentTrial、operation、前序 dispatch、新来源、approval、项目、enrollment 和 launch。现场负责人于北京时间 10:57:06 确认新消息来自原私聊并选入。11:01:06 的只读快照显示，独立 dispatch（摘要前缀 `2f5d13621722`）的 task 为 queued，code 为 `auth_login_start_rpc_failed`。独立登录意图 1，独立会话、turn、sent 均为 0。launch 有 stop 回执，probe 和 app-server 均有退出回执，两 PID 均已消失。前序关联仍指向原 R9 来源。没有读取账户凭证、设备码或私聊正文。

原 R10 worker 的登录意图写在首次 stdio write 前。设备挑战只可能在原请求收到符合固定登录类型、关联 ID、官方验证 URL 和代码形状的成功回复后交付。该请求的失败分支给出此次阶段码；正常收到并识别的原生 JSON-RPC 负回复会给出另一阶段码 `auth_login_start_rpc_rejected`。原版丢弃原生 stderr，固定上游设备 HTTP 客户端使用不记录请求的构造函数。该 PID 在事发区间的 8 个系统日志记录只有活动、XPC 和网络路径等元数据，没有可归属此次设备 POST 的状态、超时或断管证据。停止回执证明进程退出，不记远端签发结果或退出原因。

11:01:09 用空 HOME、无代理环境、无凭证和 Cookie 对 `https://auth.openai.com/.well-known/openid-configuration` 作一次 HEAD，TLS 验证正常，HTTP 200。它只证明稍后本机可达公开发现接口。此次诊断没有调用正式设备签发或轮询接口，不能证明 10:57 那次请求的状态、账号权限或服务端是否故障。

## 同版隔离复现

对照从 R10 发布包复制原 worker 并复算 SHA-256 `71809046643601afbad5d83d91fcfbd05c61fb019f3e654958b021a645ffd796`（发布源码 `b56f4e3`）。在临时 Owner/Core/Context 和物理 SQLite 上运行原 worker，以及已挂载的受限 v5 `2a46804752d7722bb3f1b321e77ea36b6f2abfc71e490e457e995854cccce62f`。真实原生程序使用私有 HOME、原 argv 和策略读取。沙盒只准它访问一次性本机合成签发端口。实验签发端从不授权，保留原检查的官方 URL 白名单。每例计一次独立登录，0 次模型提交、0 次面板挑战。

| 本地可观察的签发边界 | 原 R10 | 候选 |
| --- | --- | --- |
| 服务收到 POST，一直不回复 | auth_login_start_rpc_failed | auth_login_start_rpc_timeout（原 10 秒本地 RPC 截止） |
| 服务已签发，原生成功回复在到达控制器前丢失 | auth_login_start_rpc_failed | auth_login_start_transport_lost |
| 服务已返回 403，原生负回复在到达控制器前丢失 | auth_login_start_rpc_failed | auth_login_start_transport_lost |
| 控制器收到对应 400 / 403 / 429 / 503 的固定原生错误 | auth_login_start_rpc_rejected | 分别为 auth_login_start_http_4xx / http_403 / http_429 / http_5xx（同一前缀） |
| 404 触发固定原生设备端点不可用错误 | auth_login_start_rpc_rejected | auth_login_start_device_unavailable |
| HTTP 200，但服务返回无效数据，原生回复内部错误 | auth_login_start_rpc_rejected | auth_login_start_rpc_rejected；保留原生负回复，不推断远端状态 |
| 合成服务签发，原生返回含本地验证 URL 的完整挑战 | auth_charged_open_failed | auth_login_start_challenge_invalid；本地 URL 被原策略拒绝 |
| 原生成功回复被夹具损坏为无效 RPC 错误对象 | auth_login_start_rpc_rejected | auth_login_start_reply_invalid |

前 3 项在服务端发生了不同的事，落入原 R10 同一码。因此现场可以确认故障在交付设备挑战之前，无法在远端签发、拒绝或未响应三者中选择一项作为历史根因。候选从原受限进程的待处理请求和有效原生错误提取固定分类，不保存错误原文或响应体。写入 stdio 当场抛错时，在同步清理前保留 auth_login_start_write_unknown；登录意图回滚时仍不会写出登录帧。测试没有改变生产 RPC 超时、设备登录权限或预算。

## Codex 与另外两个 harness 对照时可采用的口径

| 环节 | 可核验证据 |
| --- | --- |
| Cingcing 第二轮投递 | 此前本地两轮中，第二条全新选入消息在第一条 sent 之后才放行；第二个 turn/start 只写本轮 canonical current 和 references。 |
| 模型协议的实际输入 | 本地同一条 WS 共 4 个模型帧。第三帧开始第二轮，只追加 1 个用户输入项，经 previous_response_id 继承 9 项，合成有效输入共 10 项，其中保留前轮交互、工具结果和一份规则。 |
| 会话身份 | 两个受限程序使用同一制品。模型实验进程在一个线程内完成两轮，Context 归属进程也只有一个 owned session；测试桥映射线程与 RPC 回复 ID，原生 turn ID 不变。 |
| 逐轮回执及真机范围 | 本地两个不同原生 turn ID 各关联 accepted、terminal 和 sent。真实 R9 只证实 1 提交、1 接纳，终态未知；真实 R10 尚未得到可展示挑战，没有模型提交。单个真实账号进程的两轮终态及飞书实际送达尚未验证。 |

这些两轮数字来自此前保存的原始 WS 与 SQLite 链，本次没有为跨 harness 比较重新运行模型。见 [两轮 WS 验收](2026-11-27-owner-native-ws-receipts.md) 和 [R9 现场](2026-11-27-r9-accepted-turn.md)。

## 最短恢复路径及复跑

本次原进程和轮询都已退出，没有可继续提交的设备码。R10 的独立试验已经开立；appendOwnerOperation 和 Main 后继准备条件均拒绝在它之后复用原入口。若仍需真机试验，需要负责人先取得同账号、同工作区的一次新隔离登录授权，交由受审的新入口绑定新的负责人输入与独立登录意图。旧来源、旧登录占用和 R9 未知提交均须保留。修复只改善新尝试的可诊断性，不能恢复原请求。

```sh
CINGCING_TEST_R10_CONTROL=1 /usr/bin/caffeinate -i node --test --test-concurrency=1 --test-name-pattern 'restricted native device issuer boundary' test/context-worker-interactive-auth.test.mjs
/usr/bin/caffeinate -i node --test --test-timeout=25000 --test-concurrency=1 --test-name-pattern 'restricted native device issuer boundary|charged fork retains redacted authentication cause|real binary admits the login intent|login intent rollback' test/context-worker-interactive-auth.test.mjs
/usr/bin/caffeinate -i node --test --test-timeout=25000 --test-concurrency=1 test/codex-device-auth.test.mjs test/codex-0.170-ephemeral-auth.test.mjs
```

原包对照 11/11、候选 Context fork 30/30、认证回归 75/75。开发期间同步写异常测试曾落入 auth_charged_open_failed；将固定诊断移到清理之前后，该例和意图回滚对照都通过。原始测试日志与脱敏现场快照保存在工作树 `.superpowers/evidence/r10-login-start/`。
