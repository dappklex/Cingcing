# Claude 私聊路由 ST（系统测试）启动与验证工具

`scripts/claude-st/run.mjs` 是 Claude 受管私聊路由的系统测试监督器。它**复用正常产品的打包入口**
（`scripts/build.mjs` 产出的 `main.mjs`，即 Orca 默认导出的 `activatePlugin(host, options)`），按正常包的
启用方式（隔离状态目录里的 `claude-routing.json`）组合路由，用合成的 Feishu 私聊事件驱动真实的
入站解析器、受管账本、真实 Claude Code CLI 2.1.81 和一个隔离的回环模型夹具，并记录可核对的回执。

不触碰：Feishu、在线模型网关、生产状态目录（`~/.local/share/cingcing`）、真实 Orca profile / 宿主、`src/`。
只负责 ST 启动/验证工具与说明；发现需要入口改动的事项交协调者（见下文「Tier B 前置」）。

## 运行

前置：Node ≥ 24（`node:sqlite`）、Claude Code **2.1.81** 在 PATH 上（`claude --version`）、
`git` 可用。`orca` 仅在存在时用于只读的 `orca plugin validate`。

```bash
node scripts/claude-st/run.mjs                        # 完整运行，临时站点，结束即清理
node scripts/claude-st/run.mjs --keep                 # 保留站点供检查
node scripts/claude-st/run.mjs --root DIR             # 使用（并保留）指定站点
node scripts/claude-st/run.mjs --audit                # 仅做只读资源审计
node scripts/claude-st/run.mjs --package DIR          # 测试给定包目录（仍会重新构建到该目录）
node scripts/claude-st/run.mjs --package DIR --skip-build
node scripts/claude-st/run.mjs --evidence FILE        # 证据副本（默认 <site>/evidence.json）
```

退出码：`0` 全部场景通过；`1` 有失败或监督器故障。失败时站点默认保留。典型耗时约 10 秒（含打包）。

已归档的 Tier A 证据：`docs/validation/claude-2.1.81/st-tier-a-4886ef0.json`
（基线 `4886ef0`，15/15 场景通过，退出码 0，`node scripts/claude-st/run.mjs --evidence <file>` 的原样输出；
复跑命令 `node scripts/claude-st/run.mjs --evidence /tmp/claude-st-evidence/st-run.json`）。

已归档的 Tier B 证据：`docs/validation/claude-2.1.81/st-tier-b-0c215df.json`（基线 `0c215df`，16/16 场景通过，
退出码 0；新增第 4 项 gate：live profile 指向经审阅网关与模型时，当前 fixture 入口仍 `waiting_credentials`，
激活被拒且不留下子进程）。两次 ST 都只用回环模型夹具与 Feishu 替身，未发出任何真实模型请求。

## 站点与隔离

每次运行建立一个临时站点 `<TMPDIR>/cingcing-claude-st-XXXX/`：

- `home/.local/share/cingcing`：独立状态目录 + 独立 Orca profile（`HOME` + `ORCA_USER_DATA_PATH`）。
  由 `worker.mjs` 强制校验：状态目录必须是该隔离 HOME 的默认派生路径且位于站点根内，`site.json` 标记匹配。
- 用 `src/core.mjs` 的 `Store`/`createProject` 直接种入两个合成项目（`st-project`、`st-other`），
  **断言不存在** pilot 账本（`ownerPilotLedger`）与受管激活（`managedRuntimeRoutes`）：ST 不依赖生产库，
  也不依赖任何 Codex 设备授权 / formal pilot 世系。
- `claude-routing.json`（0600）由监督器写入，内容为指向回环模型夹具的 fixture profile 与一条绑定
  （项目 / owner / app / 私聊 chat）。`worker.mjs` 以 `CINGCING_ST_ENTRY` 指向打包入口，
  `activatePlugin` 走 `src/main.mjs:688` 的 `readClaudeRoutingSelection(directory)` 组合路由。
- 工作进程环境仅 `PATH`（站点 bin + 系统目录）、`HOME`、`TMPDIR`、`LANG`、`ORCA_USER_DATA_PATH` 与
  `CINGCING_ST_*`；无任何生产凭证。CLI 子进程由产品自身以临时 HOME/`CLAUDE_CONFIG_DIR` 拉起
  （`src/claude-managed.mjs:177–216`），fixture 密钥固定为 `local-fixture-only`，不读取任何凭证。
- 回环模型：`scripts/claude-validation/model.mjs`，`http://127.0.0.1:<port>`；记录每个请求的字节数与
  最后一条用户文本（证据 `model.*`）。`WORD-hold*` 请求会被挂起直到监督器放行，用于中断/崩溃演练。

## 场景（Tier A + Tier B，本地隔离，全部已通过）

| 场景 | 证明的事实 |
|---|---|
| gate ×4 | 正常入口的四项拒绝：live profile 未指向经审阅网关/模型 → `invalid_options`；live profile 指向经审阅网关 + `glm-5.4` 但当前入口硬编码 fixture → `waiting_credentials`；fixture + 非回环端点 → `invalid_options`；绑定 owner 与项目不符 → “binding does not match”。拒绝的激活不留下子进程。 |
| activation | 打包入口组合路由：账本 `managed-claude.sqlite` 打开、项目 active、选择文件 0600。 |
| two turns | **同一 Claude 会话两条消息、两份独立回复**：`["stored WORD-st1","recalled WORD-st1"]` 两条出站、恰好 2 次模型请求、第 2 次请求只带新问题、1 个 owned session（`claude` / `claude-2.1.81-stream-json-v1` / `private`）、turn `completed` seq 1,2、回执 `sent` 且 id 有序、1 个 launch active、恰好 1 个 CLI 子进程且父进程就是 worker。 |
| duplicate | 重投递的来源只被认领一次，不再回答（账本/出站/模型均不变）。 |
| wrong sender | 绑定私聊内非 owner 来源 → `ignored`。 |
| wrong chat | owner 来自其他聊天 → 不进受管路径，走普通终端路径（`dm-terminal`）。 |
| other project | 选择之外的项目保持普通路径（`other-terminal`）。 |
| unknown send | 发送无回执 → `uncertain`，永不重发；下一条正常 `sent`。 |
| disconnect | CLI 在 turn 中被 SIGKILL → 该 turn 结果未知、无回复；下一条来源被认领但不再用该会话，0 出站、0 新模型请求。 |
| graceful restart | 优雅关闭：所有 launch `stopped`、无 `worker.lock`；新一代：旧来源仍 `duplicate`，新来源打开**新的** owned session 并 `sent`（回执 `om_out_2_1`）。 |
| hard crash | worker 在 turn 中被 SIGKILL：新一代不接管、不停摆——崩溃 launch 保持 `active`（无 stop receipt、无 exit receipt，pid 已死）、turn 保持 `submitting`/`writer_held=1`、session `active`；新来源被拒绝 `workspace_busy`（无 turn、无出站、无模型请求）；崩溃 turn 绝不重放。 |
| close | 优雅关闭：自己的 launch `stopped` 且有 stop/exit receipt；崩溃 launch 被记为 `orphaned`/`close_unconfirmed`（无 stop/exit receipt），worker 日志出现 `[Cingcing] 后台关闭未全部完成，请检查宿主连接。`（`src/main.mjs:480`）；所有记录的 pid 均已退出。 |
| hygiene | 站点无孤儿进程（按 session id / worker 模块 / 包目录 / 站点根匹配，排除监督器自身祖先）；生产目录未新增任何 Claude 文件、`worker.lock` pid 与 `~/.claude/settings.json` mtime 不变（生产插件自身会改写 `state.json`，仅记录不断言）。 |

账本读取：`node:sqlite` 只读打开站点内的 `managed-claude.sqlite`（busy timeout 10 s，避免 turn 进行中
`database is locked`）。launch id 是随机 UUID，**不要**按 `ORDER BY id` 断言顺序。

### 已确认的产品事实（ST 期间发现，均为产品设计，未改 src）

- 发送链路：`deliver()`（`src/managed-claude-routing.mjs:368–415`）→ runtime 的 `sendText`
  （`src/runtime.mjs:919–923`，`createFeishuEgressDiagnostic(...).run(() => connection.sendText(input))`）→
  `FeishuRestClient.send`（`src/feishu-rest.mjs:559–580`，`startFeishuTextAttempt` + `MISSING_RECEIPT`）。
  任何抛出都变成 `markUncertain({code:"DURABILITY_UNKNOWN"})`，从不重发。
- 账本拒绝复用的外部消息 id：`#recordReceipt` 对已存在的 `(endpoint_id, external_message_id)` 抛
  `receipt_conflict`（`src/managed-outbound-store.mjs:469–482`）。ST 的 Feishu 替身因此按代际生成唯一回执
  `om_out_<generation>_<n>`（第一版替身在第二代复用 `om_out_1`，被产品正确判为冲突 → `uncertain`）。
- 硬崩溃后的 launch 永远不会被新一代接管（`src/managed-process-registry.mjs` 无 PID 查找 / 租约 / 重启接管；
  `test/managed-process-registry.test.mjs:191`）：项目的新来源持续 `workspace_busy`，直到带外对账；
  `orphaned`/`close_unconfirmed` 只在**尝试停止**时（下一次优雅关闭）写入。
- 首条模型请求会被 CLI 自行前置 `<system-reminder>` 上下文（证据 `model.lastUserText[0]`）。
- `ps` 看不到 `--session-id`（CLI 改写进程标题为 `claude`）；唯一可信句柄是账本
  `managed_processes`（role `app-server`，`exit_receipt IS NULL`）并按存活过滤。

## 证据文件

`evidence.json`（每个场景结束后即写盘）：`preflight`（node/claude/orca/网关/生产只读事实/飞书测试应用审计）、
`package`（构建来源 commit、`main.mjs`/`managed-claude-routing.mjs` 的 sha256、`orca plugin validate` 结果
`valid:true, pluginKey local.cingcing, version 0.1.0`）、`site`（目录、PATH、种入状态、选择文件模式）、
`model`（请求计数/字节/最后用户文本）、`scenarios[*]`（先记事实后断言，失败也保留观察）、
`workerLogs`、`productionBefore`、`failures`。

## 证明范围与不证明的内容

**证明**：正常打包入口在独立 HOME/profile/账本、无 pilot/Codex 前置下可以启用 Claude 私聊路由；同一
Claude Code 会话两条新消息各得一份独立回复；认领、去重、发送不确定性、CLI 断连、优雅重启、硬崩溃的
持久化决定；对生产零影响。

**不证明**（需 Tier B）：真实 Feishu 应用/私聊收发；在线 GLM-5.4 网关（ST 只配置回环夹具；live 通路的
离线单测与版本探测见 `docs/validation/claude-2.1.81/README.md`）；真实
Orca 宿主（`secrets.get`、panels/commands/events、原生终端传输在 ST 中为替身）；`orca plugin install`
之后的实际加载。

## Tier B 前置（协调者事项，ST 不自行创建任何应用/项目）

**1. 入口改动（live GLM-5.4 不可达，均在 src/，ST 不改）**

已完成（可拣选，独立提交，均已含离线单测；详见 `docs/validation/claude-2.1.81/README.md` 的 Tier B 节）：

- `ab2f627`：`src/claude-managed.mjs` —— 端点按确切 URL 限定为回环夹具或经审阅网关
  `https://open.bigmodel.cn/api/anthropic`（变体、userinfo、query、fragment 一律拒绝）；live 端点必须
  同时给出经审阅模型 `glm-5.4` 与项目绑定凭证 `{ projectId, profileId, get }`；`get(ref)` 只在
  `--version` 构建探测之后、建立临时 HOME/子进程之前调用一次，取不到 → `waiting_credentials`；
  凭证只注入 Claude 子进程的 `ANTHROPIC_AUTH_TOKEN`，回执只含 `credentialRef`（`claude:<projectId>:<profileId>`）。
- `0c215df`：`src/managed-provider-config.mjs` —— live Claude profile 按确切网关 URL + 经审阅模型登记，
  仅在 live 服务模式下 `resolve()` 出 `auth: "credential"` 的配置（不含凭证值）；fixture Claude profile
  仍只限回环夹具与 fixture 服务模式。

仍待原实现者完成（路由 / 执行器 / main 调用点，ST 不改）：

- `src/managed-claude-routing.mjs:219–227` 允许键增加 `"credentials"`；`:230–235` 服务模式随 profile
  （`profile.mode === "live" && profile.provider === "claude"` → `"live"`，否则 `"fixture"`）；
  `:258–264` providerFactory 对 live Claude profile 传入 `credential: { projectId: binding.projectId, profileId: profile.id, get: (key) => credentials.get(key) }`。
- `src/managed-conversation-executor.mjs:604–608`：放行 `config.provider === "claude" && config.mode === "live" && config.auth === "credential"`。
- `src/main.mjs:693–697` / `:709–713`：把 `credentials: { get: (key) => secrets.get(key) }` 传给路由。

ST 的 gate 场景已把当前拒绝固化为可复跑证据；入口改动落地后，`--package` 指向新包即可回归。

**2. 唯一最小外部前置：专用 Feishu 测试应用 + 私聊**

磁盘上没有任何专用测试应用的声明（证据 `preflight.feishuTestApp.testAppIdentified:false`；加密 secrets
库只有 9 个生产项目的 `app:`/`token:` 键）。需要：

- 一个专用 Feishu 自建应用：App ID / App Secret（只配置进隔离 ST profile，不进生产 secrets）。
- 机器人能力启用且版本已发布；可用范围包含测试 owner。
- 权限：`im:message:send_as_bot`、`im:message.p2p_msg:readonly`；事件 `im.message.receive_v1`（长连接）。
- owner 在该应用下的 `open_id`；一个 owner↔机器人 已存在的私聊 `chat_id`（ST 不主动发消息建聊）。
- 授权使用的 GLM-5.4 网关凭证的**测试**配置（不得把 `~/.claude/settings.json` 的生产凭证当测试凭证）。

**3. 与生产受管入口的剩余差异**

- 生产路径经 `atomic.managedClaudeRouting` 组合（`src/main.mjs:705–727`，含 `suspendedClaudeRouting`），
  普通实例不暴露 `claudeRouting`；ST 的 `observe` 钩子只能经 `options.claudeRouting` 注入，选择文件路径没有观察器。
- 真实安装链路 `scripts/install.mjs`：`npm ci` → `npm run check` → `npm test` → `npm run build`
  → `orca plugin validate` → `orca plugin install <staging> --environment local --json [--approve <fingerprint>]`
  （需要人工批准指纹）。ST 只做其中的 build + validate（只读）。
- 真实 Orca 宿主接口（secrets、panels、commands、events、原生终端传输）在 ST 中为替身；p2p 事件由
  `FeishuConnection` 直接派发 `onMessage`，无 group `check` 上下文（`src/feishu.mjs:211–213`）。
