# ONBOARD-01：新项目审批、信任与就绪断点调查

2026-11-13。仅调查和方案，未改产品代码，未操作真实应用、项目、账号或审批。依据合并后的代码、锁定 SDK 源码与本机版本匹配 CLI 帮助；未读取真实凭证、聊天或终端画面，也未使用外部资料。本文不授予新项目权限。

## 1. 已确认的断点

| 代码证据 | 当前行为及影响 |
| --- | --- |
| `src/lifecycle.mjs`：`run()` 的 binding 阶段；`src/runtime.mjs`：`bindNow()` | `bindNow()` 先保存项目，捕获连接/初始化异常后返回带错误状态的项目；`run()` 只取返回的项目 ID，仍无条件写 `complete`。因此“创建流程已完成”可能掩盖连接或初始化失败。`ui/panel.mjs` 的 `renderOnboarding()` 还会隐藏该记录；项目卡片可能仍显示“需检查”，并非所有界面都误报成功。 |
| `src/feishu.mjs`：`registerProjectBot()` | 固定 `createOnly:true`，成功条件是 SDK 返回凭证及本应用下的授权者身份；未查询应用发布、管理员审批或实际生效权限。`addons` 是授权页面的预填项，不能作为配置已生效的回执。 |
| 锁定 `@larksuiteoapi/node-sdk@1.76.0`：`RegisterAppOptions`、`AppAddons`、`registerApp()` | 注册成功结果没有“已发布”字段；可观察的注册进度有 polling/slow_down/domain_switched，当前 wrapper 未转发。类型注释明确：额外配置可能因平台灰度未启用而被忽略，未知配置项可能被页面丢弃。不能由“请求了事件/权限”推导“收件已可用”。 |
| `src/orca.mjs`：`OrcaAdapter.provision()` | 顺序为注册目录、取工作区身份、启动 Codex 并发送等待初始化的提示；仅凭 `launch.outcome.handle` 返回绑定。忽略 launch receipt、prompt outcome、可恢复 operation ID；未验证项目/Agent 信任、登录、模型或初始化回合。拿到 handle 只证明取得入口。 |
| `src/runtime.mjs`：`connectNow()`；`src/feishu.mjs`：`connect()`、`eventSeen()` | 身份查询和 WS onReady 后标记 `connected`，这只证明机器人身份查询与传输就绪。`lastEventAt` 在检查发送者、正文及 owner 之前更新；非任务事件也能推进它，不能用它证明 owner 收件。首条“已接入、正在整理”的问候先于 Agent 初始化完成。 |
| `src/runtime.mjs`：`flushNow()`、`recover()`；`src/orca.mjs`：`send()` | bootstrap 的 `input_accepted` 与 `turn_started` 都映射为 `bootstrapStatus:delivered`；前者不是已执行，两者都不是模型成功完成。Codex/Claude 没有单独的模型就绪验证；Pi 仅有特定屏幕警告检测。 |
| `src/main.mjs`：恢复后写 `worker.status`；`ui/panel.mjs`：项目 badge | worker 的 `ready` 只检查是否存在 active 项目的连接 error，不检查 onboarding、bootstrap、模型或信任；项目 badge 主要展示 `connectionStatus`。二者不能作为项目端到端 ready。 |
| `Lifecycle.run()` 注册后至 bind 前；`Runtime.recover()` | 凭证只在内存里，直到 provision 后 `bindNow()` 才存入 SecretStore；provision 失败会保留目录，却没有注册应用 ID/凭证引用检查点。重启将 authorizing/creating 改为 interrupted，jobs/controllers 不恢复；此处“禁止盲目重建”是正确保护，但没有原阶段继续接口。 |

注册到绑定之间尚未为新应用启动 `FeishuConnection`。如果用户在审批或 Agent 创建阻塞期间发送消息，现有代码不能保证本机已接收、持久排队；这只是代码时序结论，不是对现场漏收原因的认定。

本地合成验证：用临时 Store、假注册结果及 fake bind 返回 `connectionStatus:error / bootstrapStatus:failed`，实际 `Lifecycle.run()` 最终仍写 `onboardingStatus:complete`。没有创建真实外部资源。现有生命周期测试的 bind/provision 是替身，故其中 `complete` 断言不能证明真实平台审批或模型已就绪。

## 2. 分项证据与自动化边界

状态至少保存下表各维度，带 `checkedAt`、脱敏 `evidenceRef`、关联资源/授权版本；不使用一个 `connected` 覆盖全部事实。

| 维度 | 可以作为证据 | 不足以作为证据；确认边界 |
| --- | --- | --- |
| 应用已创建 | 注册成功的 app 身份，凭证安全落库并取得引用 | 扫码页已打开、拿到授权链接不算创建；登录/账号切换与本次创建同意由本人完成。已有登录可能被平台页面复用，本次未验证，SDK 不替用户确认。 |
| 应用已发布/权限生效 | 对应应用版本的权威发布/生效结果；另记审批 pending/denied | 注册凭证、addons 请求及 WS 就绪不算发布。是否需管理员审批、何人可发布取决于租户/应用规则，目前未知；不得自动点击、宣称所有应用都需同一种审批，或假定无需审批。 |
| owner 身份 | 新应用返回的身份映射，确认其为本项目预期 owner；后续合法入站校验 | 不比较不同应用的 open ID 判同人，不把 source 项目的 owner 或“active”状态当新应用授权。注册者不自动证明是租户管理员。 |
| 事件收件 | 当前应用/owner/受众下通过校验并持久化的入站事件 ID | `lastEventAt`、WS 心跳、出站问候成功不算收件；无事件是“尚未验证”，不是“没有消息”。不能为验证而擅自新增历史读取或普通群收件权限。 |
| 传输连接 | 当前连接实例的 WS onReady、后续健康状态 | 只显示“飞书连接已建立”；权限、收件、owner 可达性另列。 |
| 宿主/项目与 Agent 信任 | 已明确来源及对象的确认，或该绑定操作被宿主允许的限定回执 | repo 存在、setup ready、handle、无可见弹窗都不是永久信任。宿主项目安全、插件授权、provider 目录信任/工具审批分别记录；无法归因时保留 unknown。 |
| 模型可用 | 与当前 provider 会话关联、成功完成的已授权初始化回合 | CLI 进程存在、input_accepted、turn_started 不能证明模型认证和调用成功；需要登录/付费/2FA 或模型选择时由本人确认，不修改账号配置。 |
| Agent 可投递 | 精确工作区、harness、handle/会话身份及本次请求回执 | 用 requestId 分开 queued/input_accepted/turn_started/completed/blocked/uncertain，不把一次投递许可泛化为未来授权。旧 handle、信任菜单或不明结果不得换目标重发。 |

在用户**本次明确新建/接入请求**与其指定资源范围内，可自动准备独立目录/Git、调用已有 repo/provision 流程、预填已批准配置、等待平台结果、按原资源做只读核对和继续未产生副作用的阶段；本次调查没有执行这些真实操作。扩 scope、改已有应用配置/可见范围、发布审批、信任确认及登录均不是历史偏好可替代的授权。SDK 的 existing-app `appId` 流程也会要求本人重新授权，且 `createOnly:true` 会覆盖这一意图；不能把失败重试改成静默修改旧应用。

## 3. 最小状态机与断点恢复接口（待实现）

避免为每种组合新增顶层状态：保留一个阶段游标，加上述证据向量与明确等待原因。

```text
registration → credential_checkpoint → workspace → agent_launch → binding → verifying → ready
每一阶段可进入 waiting_user / waiting_platform / failed / uncertain / cancelled
重启：running → interrupted → 先 reconcile 原操作，再决定继续或等待
```

`ready` 是派生状态：创建与发布生效证据成立（或权威证实此应用无需发布）、预期 owner 已确认、传输当前健康、合法 owner 入站已记录、该资源的必要信任门已通过、精确 Agent 已启动且已授权 bootstrap 成功完成。缺任何一项显示具体等待项；只验证开发/测试可见范围时明确标为“试运行收发已验证”，不冒充正式发布。重连、重绑、应用版本/授权/模型变化须使对应旧证据失效；暂停或归档不得恢复工作。

建议接口使用内部 onboarding ID，不接受模型传入任意路径/app/终端身份：

```text
Lifecycle.inspect(id)
  → {phase, status, readiness, waitingFor, nextAction, evidenceRefs}
Lifecycle.resume(id, expectedRevision)
  → 校验本次授权与源项目仍有效；只继续已核对的原资源/原操作
Lifecycle.reconcile(id)
  → 只读核对保存的 app/workspace/launch/request 标识，返回证据或 unknown
Lifecycle.confirm(id, {expectedRevision, gateId, resourceVersion})
  → 接收宿主/平台可信确认回执后再核对；前端点击本身不算审批成功
```

- 注册成功后立即把凭证放入 SecretStore，以引用及 app 身份作检查点，再进入 workspace；不将 Secret、设备轮询码或含能力的授权链接放入诊断正文/通用 snapshot。等待卡片可通过受控入口展示短期授权链接，过期即停用。
- 目录、repo/worktree、launch operationId/handle、绑定 projectId 和 bootstrap delivery/requestId 分阶段落库。写副作用意图后、回执落库前崩溃则进 `uncertain`；当前平台没有可靠查询时停下，不按名称匹配后“重试新建”。
- `binding` 恢复先按保留的 projectId 核对已有绑定，连接错误只重连原项目；不能再调用新建注册或生成第二个 Agent。`authorizing` 仅凭 URL 无法恢复 SDK 私有轮询上下文；本版本未见公开轮询续接参数，必须先核对有无已创建应用，再由用户明确恢复/重新授权。
- trust/permission 阻塞只保存脱敏分类与本资源继续入口。用户在原平台/宿主完成确认后 `resume` 再核对；禁止自动发送选择菜单或 Enter 绕过。取消保留已确认的外部资源；与 bind 并发时保存实际结果，不假称回滚。
- 当前状态机仍在 launch 后连接飞书，不能保证信任等待之前的收件。若要前移收件，需将“渠道已接入”与“Agent 已绑定”拆开（现有 `createProject()` 必填 terminalHandle）；master 应另定该切片。仅在订阅已建立后承诺本地持久收件，之前保留 unknown，不自动扩权补历史。

## 4. 版本匹配核对与落地位置

本次实际执行：`orca --version` 得到 **1.4.255**；读取同一 CLI 的 `skills get orca-cli`、根 help，以及 `agent launch`、`repo add`、`worktree show`、`project setups`、`terminal list/read/send` 的 `--help`。只读取命令说明，没有读取运行中账号、项目清单、会话内容或执行这些变更命令。

已核对：launch 有 `outcome.kind/handle`、receipt、prompt outcome 和 `--retry-launch <operationId>`；丢失启动回复时应复用原操作而非新启动。terminal 发送有 `--wait-submit` 与绑定原 payload/进程实例的 `--retry-request`，接受输入不等于开回合；trust/permission 菜单会拒绝普通 prompt（`agent_prompt_blocked`）。该错误不能单独判断是 Orca 项目信任、provider 目录信任还是工具审批。`project setups` 的 ready 仅指项目在宿主存在可用路径；已检查帮助未列出通用 trust getter/批准接口，这不是断言不存在任何私有能力，也不是允许绕过。文档中的菜单输入能力不作为自动授权方案。

新建 Lifecycle 仅支持 Codex；已有绑定可用 Codex/Claude，Pi 警告检测不代表支持新建 Pi。插件声明最低 Orca 1.4.248，不代表其支持本次查到的全部回执/重试能力。实现前按实际宿主做能力协商；缺能力保持 unknown/人工核对，不生成猜测标志。未现场确认飞书租户审批策略、SDK 预填项灰度、应用自动发布语义或实际“Orca 信任”界面所属层，因此不能在本报告中认定哪个确认可省略。

| 文件 | 最小修改责任（本次未实施） |
| --- | --- |
| `src/lifecycle.mjs` | 分阶段检查点、inspect/resume/reconcile；bind 返回错误时进入 verifying/等待，不写 ready；不从 start 重建部分成功资源。 |
| `src/feishu.mjs` | 注册进度转发；创建/发布/生效配置证据分离。权威状态查询能力未知时返回 unknown，不擅加 scope 或调用发布写接口。 |
| `src/orca.mjs` | provision 返回完整 launch 证据及 operation ID；保留精确请求回执与能力缺口，结构化报告阻塞，不能将 handle 当 ready。 |
| `src/runtime.mjs` | 传输、合法收件、bootstrap 各自状态；复用原 delivery/request；恢复不明提交仍不重放。保留 owner/group 当前授权检查。 |
| `src/main.mjs`、`src/core.mjs`、`ui/panel.mjs` | 接入恢复入口、证据校验/版本约束及脱敏投影；创建记录可折叠但不能因 complete 隐藏等待项；worker ready 与项目 ready 分别命名。 |

必要回归：

1. `test/lifecycle.test.mjs`：bind 返回 connection error、bootstrap failed/queued 或仅 input_accepted 时不 ready；审批待处理/拒绝/过期单列；注册成功后 provision 失败、重启仍能定位原 app，恢复不再 register/create/launch。
2. `test/feishu.test.mjs`：已登录/需登录均等待真实注册回执；成功凭证无发布字段、addons 被忽略/缺事件、仅 WS 心跳或非 owner/app 事件都不能建立 owner 收件证据。注册进度/error 使用假 SDK，不模拟点击审批。
3. `test/orca.test.mjs`：有 handle 但初始化 prompt 未交付或状态未知；宿主拒绝、provider 信任菜单、模型认证失败分别保留等待；启动/提交回复丢失保留 operation/request ID，受支持时只续接原操作，旧宿主不假报成功。
4. `test/runtime.test.mjs`、`test/plugin.test.mjs` 与面板 harness：完整状态向量到卡片的投影；首问候不宣称模型 ready；合法 bootstrap 成功关联后才 ready；撤权/归档/绑定变化使旧证据失效；已建立订阅后的 waiting/interrupted 期间，合法入站持久保存且未完成初始化前不执行；订阅前不能宣称已收件。所有重启点、重复 resume、迟到回执与取消竞态均验证不重复副作用、不泄露凭证。

调查验证：现有 `test/lifecycle.test.mjs`、`test/orca.test.mjs`、`test/feishu.test.mjs` 共 **62/62 通过**；这仅证明旧契约及 mock 行为，本节新增验收项尚未实现。上文 false-complete 合成复现已执行；本次仅提交本文，不声称修复 ONBOARD-01。

## 5. 需要 master 决定

- 接受严格 ready 与“试运行收发已验证”两级文案及上述证据门槛，还是先只修复 complete 假成功并始终展示未验证项；不得继续把 connected 当整体就绪。
- 是否先落地安全凭证/资源检查点和原操作恢复，再接平台发布状态查询；任何新增查询权限、应用配置改动及真实验证必须另有具体授权。
- 对实际信任界面进行一次用户授权的定点识别，明确是宿主、插件还是 harness 门；在身份及官方接口未确认前保留人工确认，不沿用别的项目曾同意的信任。
