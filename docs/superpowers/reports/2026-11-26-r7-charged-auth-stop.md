# R7 后继首次登录后停止

**现场结论。** 同一物理账本累计一份登录意图、零会话、零模型提交、零发送回执。后继原生进程有退出回执，launch 有停止回执。登录意图继续占用。原始 dispatch 仅保存 `store_unavailable`，无法从这一行还原服务端响应或断言用户是否在网页完成认证。

| 北京时间 | 可核实的事实 |
|---|---|
| 08:02:20.121 | 原项目 transport 最近一次已记录状态变更，generation 25。事后脱敏投影为 connected；没有观察到覆盖认证时段的另一条状态变更。 |
| 08:04:35.439 → 08:06:35.439 | 从后继 operation 的截止字段复算的 **私聊开立命令** 有效窗口。它只限制新输入的选入。 |
| 08:05:54.779 / 08:05:55.236 | 依据 SQLite 的两个真实 PID 和原生可执行路径过滤的系统事件，分别为 probe 和 app-server 的首条留存时间。原授权时钟已在启动 probe 之前建立。 |
| 08:06:40 / 08:07:46 | 负责人已核实面板 login；随后原账本仍为一份登录意图，零会话、零提交、零发送。 |
| 08:10:53.994 → 08:10:54.005 | 同一 app-server 的最后一组系统事件。原 SQLite 文件最后修改于 08:10:54.003，08:10:55 首次观察到后继 dispatch 阻断及原 app-server 退出回执。系统事件及整库文件修改时间不能给出精确的 `exit(2)` 调用时间。 |

从 probe 首条留存记录至整库末次写约 **299.224 秒**。这与 R7 从原控制器首次开立起计算的五分钟截止高度吻合。没有留存本次原始登录完成通知、account/read 回包或父方拒绝原因。没有证据说明工作区错配、远端设备码过期或飞书 WS 换代确实发生，也无法排除同时发生的服务错误。没有把挑战内容、身份明文、私聊正文或 provider 原文写入报告。

## 四种独立的时限

- 原 R7 的 executor 在开进程之前固定 900 秒 grant；Context 和父挑战门均取 `grantDeadline - 600000`。这五分钟来自本产品。旧面板从挑战送达时再计五分钟，既没有显示原剩余时间，也可能多显示一段已经失效的码。只清面板不会使原生进程退出。
- 受限原生 app-server 固定源码在设备轮询开始后最多等待 900 秒。原程序收到 403 或 404 会继续轮询；其他失败 HTTP 状态会终止。设备码响应没有供 JS 核验的远端绝对到期字段。原进程寿命不足十五分钟，不能把本案称为原生轮询耗尽，也不能由本地时间推断官方已宣告令牌过期。 [固定源码](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/login/src/device_code_auth.rs)
- 真实固定 v5 在全新空 HOME、只允许本地替身的沙箱中进行了独立反例。模拟设备轮询分别返回 HTTP 400、503 时，两例均在约 0.02 秒后收到对应的失败完成通知；持续返回 403 时，原生 monotonic 900.03 秒后收到其固定轮询超时通知。三例均未进入账户读取或模型回合。后者证明本机原生轮询期限，未测量真实服务端令牌寿命。
- 同一 native 登录成功通知之后才进入实验性 account/read。工作区、backend origin、用户摘要、订阅级别和回包形状要逐项核对，account/read 仍有独立 15 秒上限。账户验证完成后仍要等原父方挑战回执和原授权。Feishu WS 的原代际检查属于父方来源有效性；原协议的通用 revoke 不携带哪条具体传输条件变化，不能仅凭 revoke 报告 WS 断线。

## 修复后的行为

仅对已测量的受限 v5，设备认证可以使用**原 grant 尚余的时间**。它从原首次开立起最多十五分钟，包括启动、等待用户、账户核对、父回执以及后续工作；面板刷新、重新展示、重启或认证成功均不能把截止点往后移。其他既有 profile 的五分钟认证行为及 stock 启动门保持原合同。

Main 用原 run 的截止点限制挑战缓存和每次取码，面板回包提供绝对截止时间和剩余毫秒。界面逐秒显示本地原授权剩余时间，到期抹去码；时限不能确认时不展示。倒计时不是官方服务端对设备码仍然有效的承诺。 [父来源](../../../src/managed-interactive-auth-source.mjs) · [Main](../../../src/main.mjs) · [面板](../../../ui/panel.mjs)

R7 的真实错误先经过 stdio 与设备状态机（原生失败原文主动丢弃），随后受管 open 清理子进程。executor 在还没有 session handle 时把未认可的错误归为 `store_unavailable`，原 dispatch 第一次写入的 code 保留。修复仅把**原登录占用确已提交**的同一次 open 所产生的固定分类写入现有 dispatch.code，不保存错误文本、账号、URL、token 或码。确定回滚和历史行不回填、不重算。 [设备状态机](../../../src/codex-device-auth.mjs) · [原始 open](../../../src/codex-interactive-auth.mjs) · [原账本写入边界](../../../src/managed-conversation-executor.mjs)

| 观察到的边界 | 下一次可检查的固定分类 |
|---|---|
| 原生失败完成通知 | `auth_native_poll_timeout`（原生轮询上限），`auth_native_poll_http_rejected`（轮询端返回明确非待定 4xx）、`auth_native_poll_http_failure`（轮询端 5xx），或 `auth_native_completion_failed`（未能进一步分类）；这是原生报告，不等于远端证明过期。 |
| RPC 失败 | `auth_login_start_rpc_failed`、`auth_account_read_rpc_failed`、`auth_account_read_deadline`；没有可信回执时占用继续保留。原 app-server 明确返回 JSON-RPC error 时则分别记录 `auth_login_start_rpc_rejected` 或 `auth_account_read_rpc_rejected`，不保存上游原文。 |
| 已到达账户核对 | `auth_workspace_witness_mismatch`、`auth_account_witness_mismatch`、`auth_account_metadata_unavailable` 分别覆盖路由不符、用户或方案不符、回包不具备精确核对条件。 |
| 原始期限或父来源终止 | `auth_grant_deadline`、`auth_parent_receipt_at_grant_deadline`、`auth_parent_source_revoked` 等，仅标记所观察的截止或原来源撤销，不冒认由用户、WS 或某个服务端触发。 |
| 已验证账户后的其他 open 失败 | `auth_postverification_open_failed`；登录已占用但开会话失败且原因未明时以 `auth_charged_open_failed` 保留。 |

## 验证与后续授权

受控 fork 测试在同一物理 fixture SQLite 中逐项核对实际占用和脱敏 code，覆盖缺路由与不同工作区、服务拒绝、丢失和超时、原父来源撤销、持有父回执直到原期限、原 executor 自身计时器与 open 竞态、过五分钟仍能核对及到 grant 截止拒绝。原先两个无外网、五分钟真实等待的尝试在观测循环结束时仍没有终态 code，不能用它们来证实历史根因；其失败记录保留。后续用可控时钟及原框架计时回调重现并验证上述边界。一个打包面板用例首跑未在 fixture 期限内得到挑战；独立复验及随后串行复验保留了相同期限。 原挑战已显示后，在本地替换原 Feishu 连接身份也会得到 awaiting_receipt、无可显示的挑战、1 登录意图和 0 提交；该面板形状并不能证明是哪项校验失败。 [连接替换反例](/private/tmp/cingcing-19e8448c.HDQtlLxN/post-challenge-binding.log) · [本次脱敏日志和复现](/private/tmp/cingcing-19e8448c.HDQtlLxN)

**恢复条件。** R7 原登录已经占用授权槽，原进程及临时认证环境已结束，既有 R7 面板、旧输入和原 grant 不能开启第二次隔离登录。若仍要试跑，负责人需取得用户对**额外一次**同账户、同工作区的隔离登录的明确授权，并从另行评审的新开立入口消费；保留旧登录与两个历史来源的全部事实，原只读模型总额度最多两次，未确认结果继续占用。该新入口由独立任务处理，本补修不创建它。实际运行前另行核验宿主官方账户观察器：本机 `codex --version` 为 0.172.0，现有观察器没有该版本资格；版本字符串不足以取代官方制品与身份见证核对。受限执行器仍为固定 v5，未更改既有 pin。本次没有正式登录、模型提交、飞书发送、部署或线上写入。

## 可复查的证据

- 原 PID 只读系统事件和既有观测只输出时间、阶段及计数。 [系统时间](/private/tmp/cingcing-19e8448c.HDQtlLxN/os-metadata.log) · [原始监测](/private/tmp/cingcing-follow-first.Nh3yq2QN/counts.log) · [项目连接事实](/private/tmp/cingcing-19e8448c.HDQtlLxN/current-transport.json)
- 原生 v5 离线反例的结果单独留存。 [HTTP 400](/private/tmp/cingcing-19e8448c.HDQtlLxN/loopback/http400/result.json) · [HTTP 503](/private/tmp/cingcing-19e8448c.HDQtlLxN/loopback/rejected/result.json) · [原生轮询耗尽](/private/tmp/cingcing-19e8448c.HDQtlLxN/loopback/pending/result.json)
- 在项目依赖和受审只读 v5 已就绪的工作区执行下面的命令，可重跑原 fork 诊断和面板截止边界。已完成的八文件串行回归 **302/302**，浏览器面板 fixture 已验证倒计时和到期移除；最后增加的明确拒绝与回执丢失对照 **4/4**，最终打包 Context 组 **22/22**，挑战展示后的 Feishu 连接身份替换 **1/1**，均无跳过。 [串行回归](/private/tmp/cingcing-19e8448c.HDQtlLxN/last-regression.log) · [明确拒绝与丢失](/private/tmp/cingcing-19e8448c.HDQtlLxN/reject-vs-loss-green.log) · [面板检查](/private/tmp/cingcing-19e8448c.HDQtlLxN/ui-green.log) · [最终打包复验](/private/tmp/cingcing-19e8448c.HDQtlLxN/final-package-diagnostics.log)

```sh
node --test --test-concurrency=1 \
  --test-name-pattern='charged fork retains redacted|original parent auth-source revoke|original executor grant timer retains|verified account still waiting on the original parent|panel-original-cutoff' \
  test/context-worker-interactive-auth.test.mjs test/prompt-integration.test.mjs
```

合入生产主线源基线 `46ef905` 时保留了普通 enrollment 的原清理策略。合并后的打包 Context 串行 **23/23**。另一个受控时钟反例在原 grant 第 899 秒确认同一账户，只剩 1 秒时成功完成；第 900 秒即报 `GRANT_EXPIRED`，并且全程只发起一次模拟登录。 [合并后包复验](/private/tmp/cingcing-19e8448c.HDQtlLxN/integrated-package.log) · [剩余 1 秒的正常完成与硬截止](/private/tmp/cingcing-19e8448c.HDQtlLxN/remaining-grant.log)
