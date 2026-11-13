# Managed Conversation Executor Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` to implement one reviewed task at a time. This assignment is design only; do not start implementation or helper workers.

**Goal:** 为显式登记的新受众 conversation 建立可实测的 new-owned/read-only Codex controller，连接 canonical inbox、持久提交许可、真实 accepted 事件和本地 result/outbox。

**Architecture:** controller 与 ConversationStore、ContextService 共处 Node 服务进程，以同步 SQLite 事务处理 provider 事件；插件仅通过私有 IPC 发起经过授权的命令。默认关闭，逐 conversation 显式登记；不遍历旧 tasks、不接管 legacy、不实现真实飞书发送。

**Tech Stack:** Node 24+（安装器须验证实际 executable 的 SQLite 支持）、ES modules、node:sqlite、node:test、现有 Codex app-server 0.167.0 adapter 与 MCP SDK 1.32.2。

## Global Constraints

- 批准依据：`docs/superpowers/specs/2026-11-12-project-conversations-design.md`，尤其 §§5、7、8、11–13；本任务进一步收窄为“只显式新owned read-only/新受众conversation试运行”。
- “不接管legacy线程、不扫描执行现有journal queued tasks”；禁用 journal 的任务轮询、历史补发、自动 resume 和不明状态重试。
- “所有输入只当前canonical消息+必要引用”；短 contract 仅新 session 初始化确认一次，无最近 12 条、完整命令目录或全项目 prompt。
- “service端固定scope的MCPtoken不进模型/argv/日志”；本计划不读取真实凭证、数据，不运行模型、provider、网络、外发或部署。
- “store markSubmitting持久许可在provider调用前，subscribe accepted真实turnID推进”；未知结果保留 writer，不用 TTL 或无响应推断停止。
- 本地 completed 表示持久 result/outbox，绝不表示飞书 sent。真实发送单独实施，固定原 channel/owner/endpoint。

## 1. 已核对基线与精确接口差异

工作树 HEAD 是 `f812d8f`；集成分支 `feat/orca-feishu-mvp` 已有 `8cc7374` 对应 ledger，后续 `739a061`、`765f7bc`、`1f889e1` 可通过 git 对象读取。`main` 是另一条旧分支，不能把本地 `main` 当本任务所说 master。本设计只新增本文，不 cherry-pick 生产文件；下一实施从 coordinator 的集成基线开始。

| 文件/当前真实接口 | controller 所需连接及缺口 |
| --- | --- |
| `src/conversation-store.mjs`：`store.ownedSessions({runtimeOwner})`，scope 为 `{projectId,channelId,agentId}`，proof 为 `{sessionId,generation,ownershipEpoch}` | 原样使用下节 ledger API；runtimeOwner 是服务身份标签，不是授权凭证。DB 不能证明 physical freshness、stop 或授权仍有效。 |
| `src/codex-managed.mjs`（`739a061`）：`openCodexSession({executable,cwd,model,contract,requestTimeoutMs?,turnTimeoutMs?,contextMcp?})` → Promise handle | 已验证新 ephemeral/read-only thread；不注册 live executor。`contextMcp` 必须是 `{endpoint:"http://127.0.0.1:<port>/mcp",token}`；不能传 ContextJournal 或自造 tools。 |
| handle：`capabilities={providerVersion:"0.167.0",ownedThread:true,tools:boolean,images:false,resume:false}` | 目前没有 auth readiness 或配置 profile 入口；open 使用私有临时 CODEX_HOME，只传 PATH/LANG/SystemRoot 和 MCP env，不能假定有用户 auth。 |
| `submit(items)` → Promise 终态；`subscribe(fn)` → unsubscribe；`readTurn()` → 当前 state | submit Promise 不返回 accepted 许可；必须先 subscribe，消费 `{status:"accepted",threadId,turnId}`。`ready/submitting/running` 不能代替 accepted；readTurn 是本进程快照，不是远端查询/恢复接口。 |
| states：`ready/submitting/accepted/running/completed/failed/interrupted/outcome_unknown/unavailable` | completed 有 `text`，unknown/unavailable 有 `code`；失败可能无 turnId；事件本身没有持久 receiptId 或本地 submissionId，需 controller 绑定。 |
| adapter publish：`try { fn(clone) } catch {}` | 当前会吞掉 accepted 持久化失败，允许 provider 后续继续；callback 抛错/返回 Promise rejection 必须令 adapter fail closed，不能假 accepted。需先修此接口再连 controller。 |
| handle `close():Promise<void>`；transport 抛 `close_unconfirmed` | resolve 已经过 TERM/KILL 和实际 child close 等待，可作当前进程 stop 依据，但未暴露 registry/process identity；open 失败也可能 close_unconfirmed 无 handle。需下文 spawn registry hook 覆盖 version probe 和 app-server。 |
| `createContextService({store,clock?})` → `{endpoint,grant(scope,{ttlMs?}),revoke(token),revokeChannel({projectId,channelId}),close()}` | endpoint 是 origin，需追加 `/mcp`；grant 返回 token 字符串，默认 900000ms，范围 1..86400000ms、最多 512；不是 descriptor，也不是用户授权检查。过期后不透明续期。 |
| MCP `conversation_read` / `message_get`（86b1c67 与后续预算修复）；ce89dcf/739a061 注册/验证 tools | 只读 API 不添加 ownedSessions/admin。主 Agent 现有视图本来可读同 channel 全部，`canReadPeers:false` 不会收窄主 Agent；子 Agent 默认自己，首轮不开放 peer 读取。不能声称 token 已绑定 turn/generation。 |
| `src/context-worker.mjs` 的私有 IPC 只允许 init/register/append/grant/revoke/revokeChannel/close | 没有 owned controller 操作；不开放任意 method dispatch。现有 chain 串行等待控制调用，execute 若等模型终态会阻塞 revoke/close，必须改为短 admission 回应。 |
| `src/context-journal.mjs` record → `{messageId,taskId,scope}`；request 每次 grant/读取/revoke | 此为已有 journal，不是 executor。不能把其历史 append 结果当执行授权；record 返回 duplicate 的信息当前被丢弃，managed ingest 直接用服务 store 的 append。 |
| ledger outbox target 只有 project/channel/agent/conversation | 没有 ownerId/endpointId/外部 chat 或发送状态机；必须另存可信 target snapshot，单独设计发送，不从当前私聊选择重算目标。 |

`739a061` 与 `765f7bc` 的联合预算/真实 HTTP 契约是接线前依赖，不能在 controller 再设置一个与完整 RPC frame 冲突的任意 256KiB MCP 结果上限。输入预算单独检查：canonical body 可达 200000 bytes，但 adapter 单 text 最大 128KiB、输入 items 最多 16、序列化输入 192KiB；不通过则明确 `input_budget`，不截断、不 submit。

## 2. 文件划分与可调用 controller 契约（以下均为拟新增）

| 文件 | 职责 |
| --- | --- |
| `src/managed-conversation-executor.mjs` | admission/submit/event reducer/reconcile/stop；只依赖明确的 store、context、provider、policy 端口。 |
| `src/managed-executor-store.mjs` | 与 ConversationStore 同 DB 的 enrollment、dispatch admission、workspace reservation、launch journal、target snapshot；schema v3 在 constructor 的同一迁移事务调用。 |
| `src/managed-provider-config.mjs` | 解析可信 profile、显式 auth readiness；未接凭证代理时拒绝 live，不借用宿主环境。 |
| `src/managed-process-registry.mjs` | spawn 前持久 launch intent、实际 child 记录、close 证据、orphan；只接受已持有的 ChildProcess，不按任意 PID 杀进程。 |
| `src/conversation-store.mjs` | v3 migration 与窄 `managedExecutorState()` 工厂；原 ownedSessions 契约不改。 |
| `src/codex-managed.mjs`、`src/codex-stdio.mjs` | callback fail closed 与 processRegistry hook；保留既有返回状态和 submit(items) 接口。 |
| `src/context-worker.mjs`、`src/context-process.mjs` | controller 生命周期、私有短 IPC、错误 code 保留；禁止把对象/凭证传回插件日志。 |
| `scripts/build.mjs` | 将新服务模块与 provider/MCP 依赖加入既有服务构建方式；验证产物导入，不引入插件内 SQLite。 |
| `test/managed-conversation-executor.test.mjs`、`test/managed-executor-store.test.mjs`、`test/managed-process-registry.test.mjs`、`test/managed-provider-config.test.mjs` | 合成消息、临时 SQLite、可控 in-memory provider；独立窄测试。 |
| `test/codex-managed.test.mjs`、`test/context-process.test.mjs` | 扩展既有 fixture/IPC 测试，不执行真实 Codex。 |

以下类型是内部 JS 契约的 TypeScript 记法；传入对象拒绝未知字段。所有 ID 为非空、无 NUL、well-formed、≤512 UTF-8 bytes；version/epoch 为正安全整数。`Scope` 与 `Proof` 同上，`Reference={messageId,version:1,authorizationId,authorizationVersion}`，最多 32 个且同 conversation；授权 ID 是非秘密记录键。

```ts
createManagedConversationExecutor({
  store, contextService, providerFactory, providerConfig, policy,
  processRegistry, runtimeOwner, clock, idFactory
}): Controller

// 私有服务 controller 调用；绝非 MCP schema。
controller.enroll({
  scope: Scope, approvalId: string, authorizationVersion: number,
  workspacePath: string, providerProfileId: string,
  origin: "new-owned", accessMode: "read-only", audience: "new"
}): Promise<{enrollmentId:string,conversationId:string,state:"enabled"}>

controller.dispatch({
  enrollmentId:string, authorizationVersion:number,
  sourceKey:string, actorId:string, body:string,
  references:Reference[], target:{ownerId:string,endpointId:string}
}): Promise<{
  dispatchId:string,messageId:string,taskId:string,
  state:"admitted"|"duplicate"
}>

controller.status({dispatchId:string}): {
  state:"admitted"|"prepared"|"submitting"|"accepted"|"completed"|
        "failed"|"interrupted"|"uncertain"|"blocked",
  turnId?:string,providerTurnId?:string,outboxId?:string,code?:string
}
controller.reconcile({dispatchId:string}): Promise<ReturnType<Controller["status"]>>
controller.stop({enrollmentId:string,reason:"disabled"|"revoked"|"shutdown"}):
  Promise<{state:"stopped"|"orphaned",code?:"close_unconfirmed"}>
controller.close(): Promise<{state:"stopped"|"orphaned"}>
```

`dispatch()` 只等待授权与原子 admission，安排异步单队列执行后即返回，不等 provider；status 返回无正文/凭证的摘要，不吞掉后台错误。内部 `runDispatch(dispatchId):Promise<void>` 由 controller 持有并捕获失败，更新 blocked/uncertain；不对外暴露。重复 dispatch 只返回原 dispatchId，不再次安排执行；重启后也不从 journal 扫任务启动。

`policy.check({scope,approvalId,authorizationVersion,actorId?,references?,target?}):void` 为可信服务内同步授权快照检查，不调用模型；失效抛 `authorization_revoked`，版本漂移抛 `authorization_changed`，target 与授权 owner/endpoint 不符抛 `target_denied`。服务在排队、open 前、markSubmitting 前、出站 intent 前重新检查；跨 await 后重查版本。policy 未接宿主授权时所有 live enrollment 均拒绝 `policy_unavailable`。撤权后的 terminal 事实仍可由 controller 写入账本，发送授权单独检查；不能因撤权把已完成事实改写为未执行。

`providerConfig.resolve({providerProfileId,workspacePath}):{mode:"fixture"|"live",executable:string,cwd:string,model:string,contractVersion:string,contract:string,auth:"fixture"|"ready"}`。配置来自管理员服务配置/凭证代理，模型不能提供 executable/model/contract。未知 profile=`profile_unknown`；cwd 必须 realpath 且属于授权工作区；live 无凭证入口=`waiting_credentials`，无 model 配置=`model_unconfigured`。此切片只落实检查和 fixture；live auth 的注入协议须另行接线/验证，**不实现复制用户 auth.json、继承环境秘密或 shell 登录**。现有 open 参数拒绝额外 auth 字段，不虚构其已支持。

### 2.1 持久 admission 与工作区约束

`store.managedExecutorState({runtimeOwner})` 使用相同 DB connection；拟增同步方法：

```ts
enroll({scope,approvalId,authorizationVersion,workspacePath,providerProfileId}):
  {enrollmentId,conversationId,enabledAfterSeq}
admit({enrollmentId,authorizationVersion,sourceKey,actorId,body,references,target}):
  {dispatchId,messageId,taskId,duplicate:boolean}
getDispatch({dispatchId}): DispatchRecord
reserveLaunch({enrollmentId,launchId}): {launchId,workspacePath}
recordProcess({launchId,processKey,role:"probe"|"app-server",pid}): void
recordExit({launchId,processKey,receiptId}): void
markOrphan({launchId,code}): void
releaseLaunch({launchId,receiptId}): void
bindSession({dispatchId,launchId,sessionId,generation,ownershipEpoch}): void
blockDispatch({dispatchId,code}): void
```

`DispatchRecord` 含 admission 的全部固定 scope、canonical IDs、references、target、authorizationVersion、launch/session proof（未绑定时 null）；无 token/完整 contract/model 输出。enroll 仅允许无旧 canonical 消息、无旧 tasks、无 owned session 的新 conversation；重复相同 approvalId/参数返回原 enrollment，不放宽到旧 conversation。事务固定 `enabledAfterSeq` 为当前 MAX(messages.seq)，仅服务 admission 创建的新消息可执行；全局 seq 只作额外防线，不作为历史任务扫描游标。

admit 在同一 `BEGIN IMMEDIATE` 中检查 enrollment+授权版本，canonical append + task + managed_dispatch + target snapshot；必须将现有 append 的事务内部函数提取给这个事务复用，禁止嵌套 BEGIN。遇到已有 sourceKey：只有同一 enrollment 已绑定的 dispatch 且所有不可变参数完全相同才 duplicate；普通 journal 早已入库的同 key 一律 `existing_journal_task`。dispatch admission 回执丢失后查询同键返回原记录，无二次外部调用许可。DB 错误不安排 runDispatch。

v3 新表：`managed_enrollments`（UNIQUE conversation/approval）、`managed_dispatches`（UNIQUE task、UNIQUE enrollment/sourceKey）、`managed_launches`（active/orphaned/stopped）、`managed_processes`（UNIQUE launch/processKey）与 `managed_workspace_reservations`（PRIMARY KEY realpath）。launch reservation 在 spawn 前事务创建，workspace 共享目录只许一个活跃或 orphan launch；同 conversation 还由 owned_sessions 和 managed_turns 的现有唯一索引保护。首轮 read-only 也保守串行共享目录；不宣称能阻止未纳入服务调度的外部 TUI。可变工作区执行 capability 继续关闭。跨工作区路径别名须按 realpath 合并；同一物理 workspace 不能通过不同 projectId/数据库实例绕过统一服务 reservation，若部署多数据库则 live 门禁要求共享同一个 reservation store，否则拒绝启用。

reservation 不是 TTL lease。重启看到 spawning/active/orphaned 记录即 block 工作区，不新开进程，不自动重启原 dispatch；旧 runtimeOwner 不被新 boot 擅自改写。DB owner lock 只防两个服务，不证明 provider 子进程退出。无可验证 stop 的记录由显式运维核实后处理，仍不提交旧任务。

### 2.2 processRegistry：先补证据，再允许 open

新增 `openCodexSession` 可选内部参数 `processRegistry`（旧参数保留），传入范围已绑定的对象：

```ts
registry.track({role:"probe"|"app-server",child:ChildProcess}): void
registry.assertStopped(): {receiptId:string,kind:"physical-process-stopped"}
```

`reserveLaunch()` 在 open 前完成；probeCodexVersion 与 CodexStdio 在 spawn 后立即 track，挂真实 close/error 监听，并同步 recordProcess；track/持久化失败时 adapter 立即终止该 child、等待 close，再 reject；无法确认则 orphan。processKey 由 registry 生成，不能以 PID/时间单独恢复停止证明；同 launch 的 version probe 也必须关闭。spawn 和持久记录间的崩溃由预先持久的 launch intent 保守覆盖：未知即 block，而非推断没有 child。

open 成功后若 `createSession()` CAS/事务失败，必须 close 此次物理 handle，然后 assertStopped/releaseLaunch；close/exit 证据失败则 markOrphan 并保留 workspace reservation。若 DB 同时不可写，靠预存 launch intent 与服务内健康 blocked 保守保留；不得因无法写 orphan 就释放。ledger 已成功创建时必须调用 confirmStopped 才释放其 session；尚未创建则只释放 launch，不能伪造 proof。

assertStopped 只有所有受管 child 真实 close/可验证 spawn failure 才返回 receipt；超时、TTL、失联、kill() 返回 true 都不够。现有 close void resolve 仍保留，registry 提供 controller 所需结构化证据。对 restart 旧进程无 ChildProcess handle 时不提供 assertStopped 成功路径，此切片保持 blocked。

## 3. 一次执行的确切时序与错误

1. dispatch admission 成功后 runDispatch 读取该唯一记录、重查 policy；不接收用户 prompt/config 字段。解析 profile、静态能力和输入预算，失败=`blocked`，provider 调用次数为零。
2. 同 enrollment 使用现有活跃 handle（再次校验其能力、contract 确认及 launch/session 绑定），否则 reserveLaunch → `contextService.grant({...scope,canReadPeers:false},{ttlMs:900000})` → `openCodexSession({...resolvedConfig,contextMcp:{endpoint:contextService.endpoint+"/mcp",token},processRegistry})`。只传 adapter 已接受的配置字段，不 spread mode/auth/profile。
3. open ready 后 `readTurn()` 必须为 `{status:"ready",threadId}`，capabilities 必须精确匹配 ownedThread=true/tools=true/providerVersion=0.167.0/images=false/resume=false；缺字段、抛错或错误状态均 close，不登记假 session。建立 `createSession(scope,{provider:"codex",providerSessionId:threadId,capabilityVersion:"codex-0.167.0-context-v1",contractVersion,creationReceiptId,origin:"new-owned",accessMode:"read-only"})`。creationReceiptId 为 controller 根据本次已验证 thread/start 分配并持久保存的 UUID，不是模型文字。
4. 生成 proof；`confirmContract(scope,proof,{contractVersion,receiptId})`，receipt 对应 open 已验证的 thread/start 响应与其 developerInstructions 配置。确认的是 provider 初始化，不是模型口头答复、工具调用或独立用户 turn；不能为确认 contract 调一次 submit。每个新 dispatch 都须 bindSession 到该相同 proof；bindSession 成功前不执行 turn。每 generation 只确认一次，后续 dispatch 复用已确认 session。
5. `prepareTurn(scope,proof,{taskId,messageId,references})` → `{turn,duplicate}`；仅使用其持久 `turn.input.current={messageId,seq,body}` 与 references，不重新从 Runtime.prompt 取正文。provider input 为单个 `{type:"text",text:JSON.stringify({current:turn.input.current,references:turn.input.references})}`，引用原文由 message_get 按需读取；总预算先用 `buildCodexInput()` 验证。必要引用授权逐条 policy 核实，不能只信 ledger 记录的 authorizationId。当前超限拒绝，不自动拆多轮。
6. 先注册同步 reducer `subscribe(onState)`，绑定 threadId/session proof/local turnId/submissionId；subscription 注册或 readTurn 异常均停止执行。无 submit 时出现 accepted 属协议错误。按单 conversation 串行，运行中的 reducer context 不被下一 dispatch 改写。
7. 重查 policy 后 `markSubmitting(scope,proof,{turnId,submissionId})` → `{turn,shouldSubmit}`；**只有本次明确 committed 且 shouldSubmit=true** 才调用一次 `handle.submit(items)`。异常/DB response 丢失/false 一律不调用；预留的 submitting 状态即使随后本地校验拒绝也不重新授权 submit。submissionId 稳定持久，不声称 provider 支持幂等 key。
8. accepted reducer 校验 threadId、非空真实 turnId、当前提交 context 与 epoch，然后同步 `acceptTurn(scope,proof,{turnId:localTurnId,submissionId,providerTurnId:state.turnId,receiptId:"accepted:"+submissionId})`。只有此事务成功才发布 controller accepted，推进 ledger acceptedCursor；running 状态、submit 被调用、MCP 成功均不推进。
9. completed reducer 必须已有持久 accepted 且 providerTurnId 匹配，记录当前撤权状态用于发送门禁，但不以撤权抹去已经发生的执行结果，然后 `completeTurn(scope,proof,{turnId:localTurnId,providerTurnId,receiptId:"terminal:"+submissionId,result:{text:state.text}})`；同事务写 result/outbox/task，返回 `{turn,outbox,duplicate}`。未撤权时 outbox 为 pending 本地 intent；撤权后保留结果/原 target 的审计，后续发送门禁阻止外发，不能改 target。终态是合法但空白 text 时 `endTurn(...,{status:"failed",receiptId:"terminal:"+submissionId,...})` 并记录 code=`empty_result`，不伪造回答。
10. failed/interrupted 且已有相同 accepted identity → `endTurn(scope,proof,{turnId,providerTurnId,receiptId,status})`；无真实 turnId/未持久 accepted、断流、readTurn 异常、callback 异常 → `markUncertain(...,{turnId,reason:"submission_unknown"|"connection_lost"|"restart_unreconciled"})`。该写入也失败则 controller blocked，原 submitting/accepted 保留 writer，不补造 accepted/completed。

receipt 字符串均受 512-byte 限制，本地 submissionId 使用 UUID；同 accepted/terminal 重复只复用相同 receipt，冲突则 fail closed，绝不生成新 receipt 绕过冲突。terminal callback 与 submit Promise 会看到同一终态：仅 reducer 写库，Promise 只触发读取 status/报告错误，禁止第二条完成路径。事件顺序异常（terminal 先于 accepted）、foreign thread/turn、旧 generation/epoch、重复冲突 final 都不创建 outbox。

### 3.1 callback、恢复与资源退出

adapter 的 subscribe callback 契约改为同步 `(state)=>void`。publish 捕获同步异常或检测返回 thenable 时，先给 thenable 安装 rejection 消费器（只记录固定 code，不吞掉 controller 失败状态），再以 `controller_callback_failed` 进入 fail/close，终止本次事件流，最终 submit 返回 outcome_unknown；不得继续遍历并公布 running/completed。fail 内再次 publish 要防重入，错误 listener 不可递归触发 fail；listener 拒绝处理必须有测试。controller 自身 reducer catch 保存失败 code/blocked 后再抛给 adapter，不能依赖 adapter 吞错；unhandled Promise rejection 数必须为零。

`reconcile({dispatchId})` 只查询本次显式 managed dispatch。存活的同一个 handle 可 readTurn 校验 state 并去重消费已关联证据；readTurn 抛错即 uncertain，不创造 accepted。如果持久记录缺 providerTurnId，只有当前仍保留的、原提交上下文对应的 accepted 证据可补记；一个 completed 快照不能补造 accepted。服务重启无原 handle，标记 restart_unreconciled，**不 open/resume/submit**；未来正式 readTurn 查询能力单独实施。prepared 但未提交的旧 dispatch 也不自动启动，只提供审计/显式 stop。

stop：先禁用 enrollment/阻止新 dispatch，revoke(token)，unsubscribe 并 fence 本地 callback gate，调用 handle.close，等待 registry.assertStopped；有 session 则 `confirmStopped(scope,proof,{providerSessionId,receiptId,kind:"physical-process-stopped"})`，最后 releaseLaunch。ledger stop 事务失败时不释放 reservation；DB release 后迟到 callback 仍被本地 gate 和 epoch 双重拒绝。close_unconfirmed → orphaned，保留 writer/reservation。revokeChannel 撤销读取能力的同时必须触发关联 controller.stop；调用 revoke 本身不会停止模型。

grant 保存在服务闭包，配置只存 bearer_token_env_var 名，token 仅受控 child 环境，不进入 argv、模型 input、receipt、DB、IPC status、日志或错误正文。固定 token scope 不含 owner/admin；registry/adapter 禁止 shell、任意工具与 inherited env；现有 read-only 不是抵御同 OS 用户的秘密沙箱。到期、revoke、open/DB 失败、stop、close 全部 revoke；无透明轮换 API 时到期将 session 停用，不能偷偷换 token 或新建线程重放当前 task。

公共 controller 错误是 `{code,outcome:"not_submitted"|"outcome_unknown"}` 的 Error，不含上游 prose/正文/配置。pre-submit 已知拒绝用 not_submitted；commit/提交后不明确用 outcome_unknown。保留 `input_budget/capability_unavailable/waiting_credentials/model_unconfigured/profile_unknown/policy_unavailable/authorization_revoked/authorization_changed/target_denied/existing_journal_task/workspace_busy/session_conflict/store_unavailable/controller_callback_failed/close_unconfirmed`，未知 SQLite/provider 错误映射 store_unavailable/provider_unavailable，原 error 不写日志。not_submitted 是本次调用事实，不能推导旧 submitting task 可以重试。

## 4. 服务调用入口与权限边界

私有 parent IPC 新增白名单：`managedEnroll`→enroll、`managedDispatch`→dispatch、`managedStatus`→status、`managedReconcile`→reconcile、`managedStop`→stop；args 就是上述确切参数。`runtimeOwner`、proof、token、factory 和 config 不接受 IPC 覆盖；父进程来源仅限现有私有 fork IPC。enroll 的 approvalId 必须匹配当前受信授权快照，不是任意字符串即可扩权。原 MCP HTTP 和工具列表维持两项读取，不允许以 action/method 字段绕过。

init 阶段在取得服务 owner SQLite lock 后构造 controller；默认无 enrollment 调度，不扫描旧 tasks。先保留 admin 操作为测试控制入口，live Runtime 路由接线另一个审查提交；接线时只有明确 allowlist 的新 conversation 事件走 managedDispatch，禁止对同一事件同时调用 legacy provider 路径。shutdown 必须 controller.close 完成/记录 orphan 后才关 contextService/store；status/revoke/stop 不能排在等待模型完成的长 IPC chain 后。

实际 Feishu sender 留给后续任务：managed_dispatch 的 target snapshot 与 ledger outbox 做固定关联，发送前重验原 endpoint 下的 owner 映射与原 channel 授权；schema 必须补 endpoint/owner 快照和持久 sending→sent/uncertain 才能发送。禁止读当前桌面选择或换 endpoint、原 channel 失败改私聊。此计划中的 pending outbox 无任何网络副作用，不接原 Runtime deliver 方法。

## 5. 分步 TDD 计划（本轮不执行）

每个任务独立红→绿→窄验证→commit；共享 hostload 高时仅执行指定 test 文件，`--test-concurrency=1`，使用安装器认可的 Node executable。以下预期均是未来实施验收，非本次已通过结果。

### Task 1：可信配置与 capability 门禁

**Files:** Create `src/managed-provider-config.mjs`, `test/managed-provider-config.test.mjs`。

- [ ] 写红例：`resolve({providerProfileId:"live",workspacePath:tmp})` 在代理未接时抛 `{code:"waiting_credentials",outcome:"not_submitted"}`；未知 profile/model 缺失分别抛上述 code；fake factory 计数恒为 0。
- [ ] 运行 `node --test --test-concurrency=1 test/managed-provider-config.test.mjs`，确认因缺少 resolver 失败。
- [ ] 最小实现可信 profile 解析与 auth 门禁；fixture 显式 mode，不可由 IPC 参数把 live 降级 fixture。只输出 adapter 所需字段。
- [ ] 同命令变绿；增加 images/resume/tools=false/providerVersion 漂移拒绝，预算 128KiB 边界和 JSON 转义膨胀拒绝。commit `feat: gate managed provider configuration and capabilities`。

### Task 2：admission 与跨 DB 工作区 reservation

**Files:** Create `src/managed-executor-store.mjs`, `test/managed-executor-store.test.mjs`; Modify `src/conversation-store.mjs` constructor migration/append transaction boundary。

- [ ] 红例用临时真实 SQLite：enroll 新 audience、admit 一次、第二次相同 sourceKey 返回同 dispatch；已有 journal task/旧 conversation 拒绝且没有 managed row。两个 connection reserve 同 realpath 只一个成功，失败者 spawn=0。
- [ ] 运行 `node --test --test-concurrency=1 test/managed-executor-store.test.mjs` 确认失败。
- [ ] 实现 §2.1 精确 API、v3 原子迁移、原子 admission；迁移 DDL fault 注入后 user_version/旧 v2 数据保持原状。
- [ ] 同命令变绿；补跨 enrollment key、正文/target/授权版本冲突、admission/target 插入失败全部回滚、重启 launch intent 仍阻塞的用例。commit `feat: persist explicit managed admissions and workspace reservations`。

### Task 3：adapter 回调失败及物理进程证据

**Files:** Create `src/managed-process-registry.mjs`, `test/managed-process-registry.test.mjs`; Modify `src/codex-managed.mjs`, `src/codex-stdio.mjs`, `test/codex-managed.test.mjs` 及既有 fake fixture。

- [ ] 红例：accepted subscriber 抛注入 DB error；submit 不得 resolve completed、不得继续 terminal listener、不得产生 unhandled rejection；async subscriber 返回 rejected Promise 同样 fail closed。
- [ ] 运行 `node --test --test-concurrency=1 test/codex-managed.test.mjs test/managed-process-registry.test.mjs` 确认缺 hook/吞错失败。
- [ ] 实现 §2.2 hook 与 §3.1 publish 行为，覆及 probe 与 app-server；不增加真正 provider 调用。
- [ ] 同命令变绿；fake child close 未确认、recordProcess 失败、probe close 未确认、assertStopped 在只有 kill ack 时拒绝、close 成功才 receipt。commit `fix: fence managed callbacks and track physical process stops`。

### Task 4：controller 首轮及重复输入

**Files:** Create `src/managed-conversation-executor.mjs`, `test/managed-conversation-executor.test.mjs`。

- [ ] 用 in-memory 可控 provider 写红例；真实临时 SQLite+ContextService 的 grant/revoke spy，factory 不建 socket。核心断言示意：

```js
const first = await ctl.dispatch(input);
await harness.waitForSubmit(first.dispatchId);
assert.equal(ledger.turn(scope, proof, localTurnId).status, "submitting");
assert.equal(provider.calls.submit, 1);
assert.equal(ledger.sessions(scope)[0].acceptedCursor, 0);
provider.emit({ status: "accepted", threadId: "new-thread", turnId: "real-turn" });
assert.equal(ledger.turn(scope, proof, localTurnId).providerTurnId, "real-turn");
provider.emit({ status: "completed", threadId: "new-thread", turnId: "real-turn", text: "ok" });
assert.equal(ledger.outbox(scope, proof, localTurnId).result.text, "ok");
assert.equal((await ctl.dispatch(input)).dispatchId, first.dispatchId);
assert.equal(provider.calls.submit, 1);
```

`harness.waitForSubmit` 为测试自带 deferred，resolve 只在 fake submit 被调用，超时失败；无轮询/真实进程。fixture 输出的 scope/proof/localTurnId 来自真实 ledger 查询，所有 ID/text 为合成。

- [ ] 运行 `node --test --test-concurrency=1 test/managed-conversation-executor.test.mjs` 确认缺 controller 失败。
- [ ] 最小实现 §§2–3，store 许可先于 submit、subscribe 先于 submit、只 reducer 写终态；精确 grant 参数与 endpoint `/mcp`，一个 session 两轮 contract 仅一次，reference 只 ID，不注入旧历史。
- [ ] 同命令变绿；断言 model items/argv/DB/诊断无 fixture token，tools 列表无 admin，主/子 scope 行为如实；commit `feat: connect explicit managed turns to owned ledger`。

### Task 5：故障矩阵与重启不重放

**Files:** Modify `test/managed-conversation-executor.test.mjs`、`test/managed-executor-store.test.mjs`、对应 controller 最小修复。

- [ ] 对下表逐项先加红例，再运行对应单文件命令，观察准确失败断言。

| 故障注入/输入 | 绿例必须断言 |
| --- | --- |
| markSubmitting commit 前失败；commit 后回应丢失 | 本次 submit=0；后者 DB 为 submitting，重入/restart 不拿新许可 |
| accepted reducer/acceptTurn DB fault；readTurn 抛错；subscription 注册抛错 | acceptedCursor 未伪进；提交后 uncertain/blocked，提交前 submit=0；无 completed/outbox |
| accepted 后断流、submit Promise reject、无 turnId unknown | 原快照/writer 保留；同键 dispatch/reconcile submit 计数不增 |
| result INSERT/outbox INSERT/task UPDATE 失败 | 整个完成事务回滚；task 非 completed、无孤立 result/outbox；持有原 turn，不重复模型调用 |
| terminal callback 与 Promise 同时成功、相同 final 重复 | 一个 result、一个 logicalDeliveryKey；冲突 final 报错，不覆盖 |
| session create CAS 失败/confirmation DB 失败 | 此次新 child 关闭；confirmed stop 才释放 launch；close_unconfirmed 留 orphan+workspace reservation |
| 两 controller/两 SQLite connection 同时 admission/submit | 最多一次 markSubmitting true/一次 provider submit，第二进程不能启动同 workspace |
| 旧 epoch/旧 thread late accepted/final；stop 后迟到回调 | cursor/result/outbox 不变，新 generation 不被污染 |
| 100/1000 条旧 journal queued tasks，重启 | provider open=submit=0；无旧任务 adoption/扫描执行 |
| 撤权发生在排队/open 后/submit 前/accepted 后 | 未提交时不 submit；已提交停止并保留不确定事实；token revoke；不外发 |
| token 到期、grant 拒绝、MCP inventory 不匹配 | 不透明换 token/线程重放；停止/阻塞，全部 open 失败路径 revoke |
| stop DB 失败、process 只有 kill ack、TTL 到期 | 不 release，不创建第二 provider process，不能宣称 stopped |

- [ ] 每个红例仅做必要修复后跑同一窄文件变绿；重启保留 prepared/submitting/accepted/uncertain 的真实 SQLite 断言。commit `test: cover managed submit uncertainty and epoch fencing`。

### Task 6：私有服务接线与构建验收

**Files:** Modify `src/context-worker.mjs`, `src/context-process.mjs`, `scripts/build.mjs`, `test/context-process.test.mjs`；新增 `test/managed-executor-build.test.mjs`。

- [ ] 红例使用 fake provider injection 的测试服务入口：managedDispatch 立即返回 admission，等待 provider 时 managedStop/revoke 仍可响应；未知 action/proof/token 注入拒绝，HTTP tools 无 managed*；parent IPC 丢回执后重复请求不 submit。
- [ ] 运行 `node --test --test-concurrency=1 test/context-process.test.mjs test/managed-executor-build.test.mjs` 确认缺 action/产物导入失败。
- [ ] 实现短 IPC 白名单及关停次序；fixture 注入只能从测试专用构造入口，生产 IPC 不接受 executable/factory/env override。构建使用独立临时 output，不重载插件。
- [ ] 同命令变绿，检查产物服务可 import controller 与 provider/MCP 模块。commit `feat: expose managed controller through private service commands`。

## 6. Live 切换前的具体验收门禁

以上六个任务通过只代表离线 controller 切片；此任务不运行这些测试，也不启用 live。master 下一实施需先消除 §1 缺口，逐任务审查；最终验收记录必须包含：

- [ ] 单文件测试命令、Node 实际版本、失败注入对应断言与合成 DB 迁移证据；高负载期间不并行全仓测试。集成窗口再由 coordinator 安排既有 ledger/MCP/adapter 回归与 build/check，不能以本文代替测试结果。
- [ ] 真实服务 owner lock、workspace reservation、未确认 orphan 的操作规程经过演练；服务重启即使 child 幸存也不能开第二 writer；没有 TTL 自动解锁。
- [ ] 宿主凭证代理有具体实现/受认证通道/重启 waiting_credentials 行为，model profile 有可信配置入口，私有 CODEX_HOME 的实际 auth readiness 已验证。当前均未接完，属于 live 阻断项，不能用用户既有登录推断通过。
- [ ] 独立授权的单个新受众 conversation allowlist：owner/endpoint/群权限版本固定，旧私聊与其他群保留，Runtime 同一输入不双路执行；真实用户仅当前消息+引用，不导入历史 queued tasks。
- [ ] 针对锁定 Codex 0.167.0 的实际 auth/model/open/MCP inventory/accepted/final/stop 验证有证据，images/resume/compact/reset/interrupt 未实现就明确不可用；不因基础 parser 接受 localImage 宣称 images 可用。
- [ ] 验证无 token 进入模型、argv、日志、DB，工具只两项读取且跨私聊/群失败；主 Agent 可读同群是批准的权限，不能包装成 task 级保密。
- [ ] 真实飞书发送另有批准的原 channel/owner/endpoint target snapshot、sending/sent/uncertain 持久状态、原 endpoint 对账与去重测试。没有此验收时，只展示本地 completed/pending，禁止调用 sender。
- [ ] 切换与回退都保留新账本：禁用 enrollment、撤 token、确认物理停止/记录 orphan；不恢复旧 JSON 快照重放、不自动退到 legacy 重执行同 task。

**本轮结论：** 可以按上述文件/API 开始离线 TDD；callback 吞错、process registry/admission 持久约束是 controller 接线前的必须实现项。凭证代理、可信模型配置、真实 provider 与飞书发送尚未接入，不满足 live 开关条件。本轮只提交设计文档，无生产代码、测试运行、真实凭证/数据/provider/网络/外发/部署。

## 后续实施进度（2026-11-14）

- Task 1 已提交 `60aaba4`；Task 2 已提交 `3bed211`，迁移测试跟进为 `05bab95`。
- Task 3 基础实现已提交 `57a8f78`，异步进程登记 hook 的拒绝与 rejection 处理已提交 `d225de0`。
- 本次续接补齐状态订阅回调的同类边界：原生 Promise 即使隐藏 `then` 或使 getter 抛错，也不能充当同步持久化成功；提交、接受与完成三阶段均先复现失败，再验证修复。进程登记与订阅共用同步结果检查。
- 验证环境为 Node v25.2.1：新增六例先全部失败，修复后定向 21 例通过；单并发完整测试 1049/1049 通过，无失败或跳过。`npm run check`、`npm run build`、修改代码的 Prettier 检查与 `git diff --check` 通过；独立代码审查无待修问题。测试仅使用合成数据、临时库和 fake provider。
- Task 4–6 尚未实现；下一步是 controller 首轮与重复输入，依照 Task 4 的临时 SQLite、受控 provider 和 ContextService 测试推进。当前没有在线 controller 接线，不接管旧会话、不重放旧任务、不启用 live 或外发。
