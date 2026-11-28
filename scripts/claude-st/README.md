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

退出码：`0` 全部场景通过；`1` 有失败或监督器故障。失败时站点默认保留。典型耗时约 20–25 秒（含打包；有失败场景时更长）。

已归档的 Tier A 证据：`docs/validation/claude-2.1.81/st-tier-a-4886ef0.json`
（基线 `4886ef0`，15/15 场景通过，退出码 0，`node scripts/claude-st/run.mjs --evidence <file>` 的原样输出；
复跑命令 `node scripts/claude-st/run.mjs --evidence /tmp/claude-st-evidence/st-run.json`）。

已归档的 Tier B 证据：`docs/validation/claude-2.1.81/st-tier-b-0c215df.json`（基线 `0c215df`，16/16 场景通过，
退出码 0；第 4 项 gate 当时固化的是“live profile 指向经审阅网关与模型时，fixture 入口仍 `waiting_credentials`”，
入口接线后该 gate 已被下文的 live 场景取代）。两次 ST 都只用回环模型夹具与 Feishu 替身，未发出任何真实模型请求。

已归档的 live 证据（入口接线后，同一 ST 工具版本，`toolSha256` 相同；ST 文件叠放在产品谱系的临时工作树上运行，
故 `preflight.repo.clean:false`）：

| 证据 | 被测提交（`shuli/claude-feishu-product`，未推送） | 结果 |
|---|---|---|
| `docs/validation/claude-2.1.81/st-live-f236424-red.json` | `f236424`（仅接线，无收口） | **红证**：17/21，缺凭证四项全红——launch `orphaned/close_unconfirmed` 且工作区预约不释放、后续来源 `session_conflict`、恢复凭证后新来源仍 `session_conflict`、关闭报“后台关闭未全部完成”、重启后新来源 `workspace_busy`。 |
| `docs/validation/claude-2.1.81/st-live-e8fcca4.json` | `e8fcca4`（启动前收口） | 21/21，退出码 0。 |
| `docs/validation/claude-2.1.81/st-live-a0b5477.json` | `a0b5477`（收口 + 组合期凭证引用检查，拣选终点） | 21/21，退出码 0。 |
| `docs/validation/claude-2.1.81/st-live-42b3392.json`、`…-r2.json`、`…-r3.json` | `42b3392`（a0b5477 之后的分支头，仅作证据、非门禁；该分支自带的是 Tier A 版工具，叠放时两文件都被本分支版本覆盖） | 三次都是 21/21，退出码 0。与 a0b5477 绿证逐叶比对，除时间戳/耗时/临时路径/回环端口/pid/随机 id 外只有一处不同：graceful restart 场景重启前的健康快照里 fixture 项目入站计数为 `seen 9 / parsed 8`（归档绿证为 9/9）。同日对 a0b5477 的新导出重跑一次（`st-live-a0b5477-recheck.json`，21/21）也是 9/8，故这是快照时序（`parsed` 的健康推送经串行事务落盘，晚于快照），不是被测提交的行为变化；该场景不对这两个计数断言。 |

复跑（任一产品提交）：在临时 detached 工作树 `npm ci` 后，把本分支的 `scripts/claude-st/run.mjs`、`worker.mjs`
复制过去，`node scripts/claude-st/run.mjs --evidence <file>`。各份证据里 `model.requestCount` 均为 7（全部来自
fixture 场景的回环模型），live 场景 0 次模型请求、0 次网络连接；凭证合成值不出现在任何证据文件中。
ST 站点按设计不进入 pilot / 受管 / 挂起 / 交接路由，所以 `42b3392` 新增的 stderr 诊断行、`claude_withdrawn_turns`
表与 Core `claudeLedger` 记录不在本 ST 的证明范围内。

## 站点与隔离

每次运行建立一个临时站点 `<TMPDIR>/cingcing-claude-st-XXXX/`：

- `home/.local/share/cingcing`：独立状态目录 + 独立 Orca profile（`HOME` + `ORCA_USER_DATA_PATH`）。
  由 `worker.mjs` 强制校验：状态目录必须是该隔离 HOME 的默认派生路径且位于站点根内，`site.json` 标记匹配。
- 用 `src/core.mjs` 的 `Store`/`createProject` 直接种入三个合成项目（`st-project`、`st-other`、`st-live`），
  **断言不存在** pilot 账本（`ownerPilotLedger`）与受管激活（`managedRuntimeRoutes`）：ST 不依赖生产库，
  也不依赖任何 Codex 设备授权 / formal pilot 世系。`st-live` 有自己的工作区、owner、app 与私聊：一个会话的
  enrollment 只绑定一个 profile（`managed-executor-store.mjs` 的 `enroll` 对同会话换 profile 报
  `enrollment_conflict`），live 场景因此不能复用 fixture 项目。
- `claude-routing.json`（0600）由监督器写入，内容为指向回环模型夹具的 fixture profile 与一条绑定
  （项目 / owner / app / 私聊 chat）。`worker.mjs` 以 `CINGCING_ST_ENTRY` 指向打包入口，
  `activatePlugin` 走 `src/main.mjs:688` 的 `readClaudeRoutingSelection(directory)` 组合路由。
- live 场景段（fixture 场景之后）把选择文件改写为 live profile：确切网关 `https://open.bigmodel.cn/api/anthropic`、
  模型 `glm-5.4`、`mode: "live"`，但 `executable` 是测试本地的替身 `test/fixtures/claude-env-probe.mjs`
  （`--version` 应答 `2.1.81 (Claude Code)`，其余走脚本流 `fake-claude-stream.mjs`；只记录非敏感事实，
  从不打开网络连接）。凭证是 ST 自己的合成值：worker 的宿主桩只对 `claude:st-live:claude-live-standin` 这一个
  引用、且只在监督器经 IPC `restoreCredential` 之后返回它；`secrets.get` 被问到的键名全部记录（值永不回传、
  永不入证据，证据只含合成值的字节数与 sha256）。
- 工作进程环境仅 `PATH`（站点 bin + 系统目录）、`HOME`、`TMPDIR`、`LANG`、`ORCA_USER_DATA_PATH` 与
  `CINGCING_ST_*`；无任何生产凭证。CLI 子进程由产品自身以临时 HOME/`CLAUDE_CONFIG_DIR` 拉起
  （`src/claude-managed.mjs:177–216`），fixture 密钥固定为 `local-fixture-only`，不读取任何凭证。
- 回环模型：`scripts/claude-validation/model.mjs`，`http://127.0.0.1:<port>`；记录每个请求的字节数与
  最后一条用户文本（证据 `model.*`）。`WORD-hold*` 请求会被挂起直到监督器放行，用于中断/崩溃演练。

## 场景（Tier A + Tier B + live，本地隔离；live 五项在收口提交 `e8fcca4` 起通过）

| 场景 | 证明的事实 |
|---|---|
| gate ×4 | 正常入口的四项拒绝：live profile 未指向经审阅网关 → `invalid_options`；live profile 指向经审阅网关但模型未经审阅（`glm-4.6`）→ `invalid_options`；fixture + 非回环端点 → `invalid_options`；绑定 owner 与项目不符 → “binding does not match”。拒绝的激活不留下子进程。 |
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
| live activation | 确切网关 + `glm-5.4` 的 live profile 在普通入口组合成功（账本打开）；首个来源之前 0 个 launch、0 次凭证读取（`secrets.get` 只被问到 `token:`/`app:` 键）、构建探针未运行、无替身子进程、0 次模型请求。 |
| live missing credential | 首个来源 `waiting_credentials`：dispatch `{code:"waiting_credentials", launch/session/generation/epoch: NULL}`，无 turn、无 session、无 outbound、不走普通路径、0 次模型请求、无 `.claude-env-probe-session.json`（`.claude-env-probe-version.json` 存在且 `baseUrl:null`，即探针已跑、子进程未起）、`managed_processes` 0 行、live 工作区 0 条预约；launch **结清**：`state:'stopped'`、`code:NULL`、有 `stop_receipt`（不留 orphaned 行）。凭证仍缺时的第二个来源是**又一次** launch 与**又一次**读取（各结清，`claude:st-live:claude-live-standin` 共两次），不是 `session_conflict`。 |
| live credential restored | 同一路由实例上恢复凭证：被拒的旧来源重投 → `duplicate`（无新 dispatch、无读取、不走普通路径）；新来源 → 新 launch `active`、新 owned session、turn `completed`、回复 `sent`，恰好多一次读取；第二回合复用同一会话（无新 launch、无新读取）。替身记录：`baseUrl` = 确切网关、`ANTHROPIC_AUTH_TOKEN` 字节数/sha256 与合成值一致、`ANTHROPIC_API_KEY` 缺席；合成值不出现在 worker 日志或任何 disposition 中；恰好 1 个替身子进程且父进程就是 worker。 |
| live close | 收口之后路由正常关闭：`close()` 不抛、无 `worker.lock`、无“后台关闭未全部完成”；两次被拒 launch 与一次 live launch 全部 `stopped` 且有 stop receipt，live 子进程有 exit receipt 且已退出，live 工作区无预约。 |
| live restart | 新一代 + 凭证在位：被拒与已服务的旧来源都是 `duplicate`；新来源打开**新的** owned session 并 `sent`（恰一次读取）；关闭正常，4 个 live launch 全部 `stopped`。 |
| hygiene | 站点无孤儿进程（按 session id / worker 模块 / 包目录 / 站点根匹配，排除监督器自身祖先）；生产目录未新增任何 Claude 文件、`worker.lock` pid 与 `~/.claude/settings.json` mtime 不变（生产插件自身会改写 `state.json`，仅记录不断言）。 |

账本读取：`node:sqlite` 只读打开站点内的 `managed-claude.sqlite`（busy timeout 10 s，避免 turn 进行中
`database is locked`）。launch id 是随机 UUID，**不要**按 `ORDER BY id` 断言顺序。

监督器自身的回收：场景失败时，该场景自己启动且未自行停止的 worker 由监督器回收（优雅 `close` → 断开 IPC →
超时 SIGKILL）。失败的运行不会把监督器 worker 留在机器上，hygiene 的孤儿判定因此只针对产品留下的进程
（首版把 `live-2` 的启动放在场景之外，live 场景失败时它活到 hygiene，出现一次与产品无关的 hygiene 红项）。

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
- 缺凭证的收口（`e8fcca4`）：适配器只在 spawn **之前**的拒绝上打 `neverStarted`（可执行文件解析失败、版本探针、
  取凭证失败），执行器仅当注册表 `assertNeverStarted` 也成立（本次 launch 从未跟踪任何子进程）才 `releaseLaunch`
  ——launch `stopped`/`code NULL`/带 never-started 回执、工作区预约删除、enrollment 的 `one_enrollment_launch`
  启动位空出。任一证明缺失仍是原 orphaned 路径（硬崩溃场景即如此）。`unsupported_version` 同样在 spawn 前收口，
  但执行器把它映射为既有的通用码 `store_unavailable`（ST 未覆盖该码）。
- 未达会话的 dispatch 行 `launch` 列为 NULL：`managed_dispatches.launch/session/generation/epoch` 只在会话绑定时
  写入（`src/managed-executor-store.mjs:1155`），被拒来源的 launch 只能经 enrollment 与工作区对应到它。
- 插件级 `instance.close()` 对“关闭未确认”**不抛**：路由的拒绝在 `main.mjs` 被捕获，只留下日志
  `[Cingcing] 后台关闭未全部完成，请检查宿主连接。`。ST 判定一次关闭是否干净看三处：该日志行、账本
  （orphaned 行 / 未释放的工作区预约）、`worker.lock`。路由级 `close()` 的 “shutdown unconfirmed” 异常只在
  单测（直接持有路由实例）可见。
- 一个会话的 enrollment 只绑定一个 profile（`enroll` 对同会话换 profile 报 `enrollment_conflict`）：live 场景
  首版复用 fixture 项目时，该异常未被捕获，worker 以 exit 1 退出——这是 ST 的站点设计错误，不是产品缺陷；
  现在 live 场景用独立的 `st-live` 项目。

## 真实联测入口 real.mjs（已复核 a0b5477；真实飞书 WS/REST + 真实 GLM）

`scripts/claude-st/real.mjs`（监督器）+ `real-worker.mjs`（一代工作进程）是 `run.mjs` 的真实资源对应物：同一个
打包入口 `activatePlugin(host, options)`、同一种隔离（独立 HOME / 状态目录 / Orca profile、`site.json` 标记、
`real-worker.mjs` 校验状态目录必须是隔离 HOME 的默认派生路径且在站点内、拒绝真实 HOME），但 Feishu 连接是**产品自己的
默认组合**（不传 `connectionFactory`，SDK 来自包内，真实长连接 + 真实 REST 发送），模型是**真实 GLM 网关**（真实
Claude Code 2.1.81，`ANTHROPIC_AUTH_TOKEN` 来自下文的凭证文件）。`run.mjs` / `worker.mjs` 不改（三份归档证据钉住其
`toolSha256`），共用基础代码在此按最小集复制。

**工具自己从不发送任何消息。** 绑定探针只监听一条事件取 owner `open_id` / `chat_id`；之后由产品入口处理人在测试
私聊里发出的业务消息，监督器只读产品账本并记录可核对的回执（进/出的飞书消息 id）。

### 凭证文件（模式 0600，仓库之外；只由 worker 读值，监督器只取标识符）

```json
{
  "appId": "cli_…",
  "appSecret": "…",
  "glmCredential": "…",
  "owner": { "openId": "ou_…", "chatId": "oc_…" }
}
```

`owner` 可省略：省略时运行先做绑定探针并把两个 id 写回同一文件（模式保持 0600）。创建：

```bash
install -d -m 700 ~/cingcing-st-secrets && chmod 600 ~/cingcing-st-secrets/live.json
# 用编辑器写入上面四个字段（不要用 echo/cat 回显）；确认：stat -f '%Lp' ~/cingcing-st-secrets/live.json  →  600
```

### 启动命令（任一提交；默认 `a0b5477`）

```bash
node /Users/shuli/orca/projects/Cingcing/.claude/worktrees/claude-st-tier-b-credentials/scripts/claude-st/real.mjs \
  --sha a0b5477 --secrets ~/cingcing-st-secrets/live.json --evidence /tmp/claude-real-a0b5477.json
```

`--sha` 把该提交导出到临时 detached 工作树、`npm ci`、复制 `real.mjs` + `real-worker.mjs` 后在导出内重跑自身
（约 1.5 分钟含安装），结束后移除导出（`--keep-export` 保留）。退出码 `0` = 观察到的回合全部完成且回复均有真实
`om_` 回执、关闭确认、卫生检查通过；`1` = 任一不满足或监督器故障。

### 人的三个步骤

1. 等终端出现 `probe: long connection ready; send ONE message …`，在测试私聊里发**一条**消息（任意文本）。
   工具打印 `probe: captured open_id ou_… chat_id oc_…` 并写回文件，随后自动构建、建站、启动产品入口。
2. 等终端出现 `ready: Feishu long connection up …`，在同一私聊里发**两条**业务消息（例如“记住 WORD-x，回复 OK”，再
   “返回刚记住的词”）。每条消息终端依次打印 `claim` / `dispatch` / `turn` / `reply` 四行，`reply` 行带真实回执 `om_…`。
3. 两条回合结清 30 秒后工具自动关闭路由、写证据并退出（`--turns N`、`--tail S`、`--duration S` 可调；Ctrl-C 提前结束）。

可选：`--probe-only` 只做探针并写回 owner 后退出；`--keep` 保留站点与包目录供检查（`evidence.json` 在站点根）。

### 证据内容与判读

`evidence.json`：`toolSha256`、`preflight`（node / claude / 生产只读事实）、`package`（构建来源、`main.mjs` 与
`managed-claude-routing.mjs` 的 sha256）、`handover`（文件路径、`appId`、owner ids、凭证引用；**不含值**）、
`site`（目录、种入事实）、`worker`（`secretsPresent`）、`activation`（连接状态）、`timeline`（带时间戳的
`claim/dispatch/turn/reply` 行）、`ledger`（认领 / 会话 / 回合 / dispatch / 投递 / launch / 进程 / 预约）、`checks`
（`turnsCompleted`、`everyClaimAnswered`、`oneOwnedSession`、`closeConfirmed`）、`final.closed`、`hygiene`、`workerLogs`。
判读要点：`everyClaimAnswered.ok` 为真且每条 `reply` 的外部 id 形如 `om_…`，即真实 REST 发送已被飞书确认；
`ledger.sessions` 恰一条 `claude` 会话说明两条消息在同一会话；`hygiene.production.claudeFilesAdded` 为空、
`workerLockPidUnchanged` / `gatewaySettingsMtimeUnchanged` 为真说明未触生产。联测结束后删除凭证文件
（`rm ~/cingcing-st-secrets/live.json`）。

### 离线自检（无账号即可执行）

```bash
node …/scripts/claude-st/real.mjs --self-check --sha a0b5477 --evidence /tmp/real-selfcheck-a0b5477.json
```

三段：真实 CLI 无凭证 → `waiting_credentials`（launch 结清、无子进程、无外发）；合成 0600 文件 + 替身可执行文件 →
两回合 `completed`/`sent`、凭证只到子进程 `ANTHROPIC_AUTH_TOKEN`（字节数 + sha256 对上）、值不出现在任何日志；
0644 文件 → worker 在激活插件之前拒绝启动（exit 1，日志 `secrets file must be readable by its owner only (chmod 600)`，
无 `worker.lock`）。归档证据：`docs/validation/claude-2.1.81/st-real-selfcheck-a0b5477.json`。

### 已验证 / 首次真实运行才能证明的

离线已验证（自检）：导出/安装/构建、站点隔离、选择文件、真实 CLI 的 `--version` 探测与缺凭证收口、凭证文件注入与
脱敏、宽松权限文件被拒、关闭与卫生。**首次真实运行才能证明**：绑定探针捕获、真实长连接、真实入站解析、真实 GLM
往返、真实 REST 回执。本工具未发过任何真实请求；真实运行由协调者发探针与两条业务消息。

## 证据文件

`evidence.json`（每个场景结束后即写盘）：`toolSha256`（监督器与 worker 的内容哈希，证据可追到确切的工具版本）、
`preflight`（node/claude/orca/网关/生产只读事实/飞书测试应用审计）、
`package`（构建来源 commit、`main.mjs`/`managed-claude-routing.mjs` 的 sha256、`orca plugin validate` 结果
`valid:true, pluginKey local.cingcing, version 0.1.0`）、`site`（目录、PATH、种入状态、选择文件模式）、
`live`（live 项目与绑定、profile、替身 sha256、凭证引用与合成值的字节数/sha256——不含值）、
`model`（请求计数/字节/最后用户文本）、`scenarios[*]`（先记事实后断言，失败也保留观察）、
`workerLogs`、`productionBefore`、`failures`。

## 证明范围与不证明的内容

**证明**：正常打包入口在独立 HOME/profile/账本、无 pilot/Codex 前置下可以启用 Claude 私聊路由；同一
Claude Code 会话两条新消息各得一份独立回复；认领、去重、发送不确定性、CLI 断连、优雅重启、硬崩溃的
持久化决定；live profile 在普通入口的组合；缺凭证的来源以 `waiting_credentials` 结清（无 writer/子进程/
模型请求/外发，launch 释放、启动位空出），路由可关闭，凭证恢复后仅新来源在新 owned 会话上执行、被拒来源
不重放；凭证值只到达子进程环境；对生产零影响。

**不证明**（需 Tier B）：真实 Feishu 应用/私聊收发；在线 GLM-5.4 网关（live 场景的可执行文件是从不联网的替身，
live 通路的离线单测与版本探测见 `docs/validation/claude-2.1.81/README.md`）；真实
Orca 宿主（`secrets.get`、panels/commands/events、原生终端传输在 ST 中为替身）；`orca plugin install`
之后的实际加载；普通入口下 `open` 观察记录里的 `credentialRef`（选择文件路径没有观察器，ST 以替身记录的
环境事实证明同一件事）；`unsupported_version` 的收口码。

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

仍待原实现者完成（路由 / 执行器 / main 调用点，ST 不改）——**已在产品谱系完成**（`shuli/claude-feishu-product`，
未推送；拣选顺序 `f236424` → `e8fcca4` → `a0b5477`）：

- `f236424`：路由允许键加 `"credentials"`、服务模式随 profile、providerFactory 对 live Claude profile 传入
  项目绑定凭证读取器；执行器放行 `provider === "claude" && mode === "live" && auth === "credential"`；
  `main.mjs` 三处组合点传同一读取器 `credentials: { get: (key) => secrets.get(key) }`。
- `e8fcca4`：spawn 之前的拒绝打 `neverStarted`，执行器凭注册表 `assertNeverStarted` 释放 launch（见上文产品事实）。
- `a0b5477`：组合期对每个绑定检查 `claudeCredentialRef(projectId, profile.id)` 非 null（含冒号的 id 在打开任何
  账本之前被拒）。

ST 的 live 场景以这三项为绿证基线（见上文证据表）。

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
