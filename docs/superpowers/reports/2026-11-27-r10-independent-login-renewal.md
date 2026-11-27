# R10 原独立试验的一次额外登录

沿用 `prepare-independent-owner-pilot({projectId})`、原项目负责人私聊、同一 Core/SQLite 和原发送器。配对候选只认发布时绑定的 R10 operation。面板的「准备一次额外登录授权」返回有效期 120 秒的指令，此时登录意图和模型提交都不会增加。

**授权发生在原负责人发送一条全新私聊消息时。** 第一行是完整限时指令，明确本次面板所列的订阅账户与远端工作区、固定模型、仅订阅读取和两轮总额，并授权额外登录一次。第二行是全新的第一轮输入。原 Feishu 回调同时绑定该次授权与输入，Core 单独追加 `ownerIndependentLoginRenewal`（含 operation、前序 dispatch/enrollment、事件 ID、输入摘要和项目绑定）。原 R10 operation 保留。SQLite 复用不可改写的后继关联与按 enrollment 唯一的登录意图，成本批准始终是原 `independentApproval`。

## 准入和额度

- 原独立费用卡须在原项目、原私聊保持匹配且处于现有有效期；复核原卡消息和选择事件与 R10 开立记录完全一致。沿用设备登录、原 ChatGPT 订阅、gpt-6.1-sol 及只读权限。R10 缺少持久的远端身份见证。本次须在面板核对并重新选择具体账户和远端工作区，使用上述新私聊授权；登录方式、模型和费用上限沿用原批准。详见[身份选择修正](2026-11-27-renewal-account-selection.md)。
- 原物理账本须证明 R10 唯一 dispatch 在已识别的设备登录启动阶段停止，登录意图确属同一 launch，零 owned session、零 turn、零 outbox、零发送。两个进程及 launch 的独立停止回执、enrollment 撤销和 workspace 释放均须齐全。Core 不得有未归属的独立回复 ID。复核 R9 的原接纳及未知终态后，才把原私聊新输入与 R10 精确关联。首次选入时检查前序，在新原生写出登录前的 SQLite 事务中再次核对。
- 续办的 enrollment 与 R10 共用两次已提交模型回合上限。未知提交也计入。此前 R9 的旧账独立保留。只有第一轮原发送器确认 sent 后才发第二轮 marker。旧正文、旧事件、其他私聊或其他发送人不能代替新授权。重启、重复命令、超时和明确拒绝都不会自动重开。
- 新尝试也启动失败时，面板按受审固定诊断区分设备服务错误、登录程序拒绝和未取得可信回复，提示负责人核对设备登录或账本、勿重发，并显示额外授权已用尽。原私聊故障告知仍以对应 dispatch 去重。失败演练得到两条独立告知，每条恰好一次，原告知的 ID、状态和内容保持相同。

## 设备签发时限

受限 v5 的首次设备码 POST 在 `login/src/device_code_auth.rs::request_user_code`。原生 15 分钟等待从已取得挑战、开始 `poll_for_token` 时计算，不是首次 POST 的已知响应时间。此前所有 stdio RPC 共用本地默认 10 秒，在一次性写出后也会先于合法的较慢回复关闭。

仅对上述受原始 Context 绑定的续办登录，单次 `account/login/start` 的本地上限取 **30 秒与原认证剩余时间的较小值**。30 秒是本产品为一次性外部签发请求选择的有界等待。原授权绝对截止、撤销、RPC 次数和其他方法的等待均照旧。精确 v5 在本地合成设备端点等待 11 秒后收到 403，保留了 `auth_login_start_http_403`；一直没有回复则保留 `auth_login_start_rpc_timeout`。两种情形各自只有一次 POST，账本均为独立登录累计 2、模型提交 0。R10 现场只有旧粗码，这些实验不能判定历史上是否发生慢请求或远端拒绝。

## 配对交接

当前交付仅限开发和隔离验证。以下是协调者复审通过后在独立发布窗口使用的步骤：

1. 使用干净、包含本改动及 `c30283a` 的工作树。选新的发布目录 `R`，原 R10 目录记为 `P`。运行 `node scripts/stage-owner-pilot.mjs prepare-after-r10 "$R"`，随后运行同脚本的 `verify-packages "$R"` 和 `verify "$R"`。发布器校验原 R10 两个包的清单（SHA-256 `2870244233e8febeecc1eb9a85ad59d7386e2ad0244cb1686b00a9179527da03`）、宿主、原 writer、物理库、项目连接和前序履历。缺少真实撤销或退出凭证时保留原 writer，先在原入口核实结清。
2. 按原配对流程卸载 R10 并确认原 Main、Context、端口及写句柄均已释放。归档 `P/candidate` 至 `P/retired-pilot-root`，在原路径保留原 CLI 桥。先对 `P` 执行 `seal-rollback`，再对 `R` 执行 `seal "$R" --stable-administrator-inputs --no-independent-config-server`。两份封存使用同一个物理库。加载新 candidate、按宿主要求核验指纹，执行 `record-candidate "$R"` 并确认原受保护连接恢复。
3. 需要恢复普通模式时，卸载并归档新 candidate，等待实际退出后执行 `seal-rollback "$R"`，加载 **本次** rollback 并执行 `reconcile "$R"`。已启动和从未启动两种路径均保留历史授权、登录意图、提交及回复记录。正式包、用户认证、模型执行和飞书送达仍由协调者在相应授权窗口处理。

## 隔离验收

- 实际 Main、Context fork、临时 SQLite 和受审 v5 参与验证。正常两轮的认证与模型返回、飞书 SDK 使用本地替身。保留 R9 已接纳未知的整行和 R10 的零提交失败。新试验读出独立范围累计 2 登录、2 提交、2 接纳、2 终态、2 个不同送达 ID。另在完成态的临时备份构造一笔旧 enrollment 未知提交，执行新 enrollment 的原 markSubmitting，第三笔被共享 SQL 限额拒绝。
- 对前序缺退出回执、缺停止回执、原登录意图缺失、workspace 尚在占用、已建会话、故障阶段错误、Core 回复 ID 与账本不符、发布 operation 错配分别验证拒绝。用新来源开立后，原命令重放、重启开立第三次登录均被拒绝。慢 403 与无回复两例使用真实 v5 和仅允许本机合成设备端口的沙盒；没有使用真实账号。
- R10 发布演练复用原包库存，使用集成测试生成的合成项目、账本和临时凭证日志。两种演练均覆盖准备、清单校验、拒绝尚未结清的旧 writer、连接回退时阻止记录、封存以及同一库上的 rollback/reconcile。初次构造夹具时缺少合成项目的显式 bindingRevision 及对应 scopeDigest，发布器正确拒绝，修正夹具后通过。

复跑命令：

```sh
/usr/bin/caffeinate -i node --test --test-concurrency=1 --test-timeout=80000 --test-name-pattern 'one independent login renewal|renewed login waits for the isolated|renewed login timeout keeps' test/prompt-integration.test.mjs
P=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r10
/usr/bin/caffeinate -i python3 scripts/fixtures/verify-r7-partial-handoff.py "$P"
/usr/bin/caffeinate -i python3 scripts/fixtures/verify-r7-partial-handoff.py "$P" --unstarted
```

三项恢复用例通过，原独立试验正例和四项既有故障告知回归通过，发布、执行器、账本和发送器七文件回归 167/167 通过，manifest 与 JavaScript 语法检查通过。原始日志位于本工作树 `.superpowers/evidence/r11-login-renewal/`。
