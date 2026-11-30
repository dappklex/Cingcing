# Cingcing MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Deliver an installable Orca plugin connecting project owners to Feishu, with persistent communication and proactive follow-up.

**Architecture:** Pure core state and policies, provider adapters, a worker runtime and an Orca panel. Agent calls use a local scoped CLI; no extra planning model.

**Tech Stack:** Node >=22 ES modules, node:test, Feishu Node SDK, esbuild, Orca manifest v2.

## Global Constraints

- Orca plugin, minimum Orca 1.4.248; no automatic host upgrade.
- One bot per project; Codex first, provider-neutral core.
- Explicit project/session binding; never route through current UI focus.
- Persist decisions and follow-ups; reject duplicate, expired, superseded decisions.
- Store app secrets in Orca secrets; local project token is 0600 and git-excluded.
- No real external messages during tests. Owner and allowed-group checks precede execution.
- User approved implementation; continue without intermediate approval requests.

### Task 1: Persistent collaboration core

Files: src/core.mjs, test/core.test.mjs.

Interfaces: export Store with constructor(file), async load(), async transact(fn), snapshot(); state {version:1,projects:[],messages:[],decisions:[],deliveries:[],events:[]}. Export createProject(input,now), communicationPolicy(profile), decisionCard(decision,project), applyDecision(state,{projectId,decisionId,version,choice,actorId,eventId},now), nextFollowUps(state,now), canNotify(state,project,urgency,now), ownerPrompt(project,history,connectionPath).

- [x] Write failing behavior tests for restart persistence, authorization, duplicate/expired decisions and scheduler suppression: `assert.equal(applyDecision(...).status, 'expired')`; verify missing implementation fails.
- [x] Implement immutable-ish validated project records, atomic serialized Store transactions, card v2 JSON, safe plain text context envelopes, and due-followup selection without mutation.
- [x] Run `node --test test/core.test.mjs`; inspect every failure; review tests for wrong routing/state mutations.

Project shape: {id,name,workspacePath,worktreeId,terminalHandle,harness:'codex',appId,ownerId,allowedChatIds:[],profile:'standard',status:'active',createdAt,nextCheckAt,lastContactAt:null,lastUserAt:null,snoozedUntil:null}. Policy fields checkMs/reportMs/remindMs; profiles focus/standard/routine. Decision {id,projectId,title,context,recommendation,options:[{id,label}],version:1,status:'pending',expiresAt,createdAt}. Message {id,projectId,direction,kind,text,createdAt,source,status,urgency}.

### Task 2: Feishu boundary

Files: src/feishu.mjs, test/feishu.test.mjs. Only these files owned by implementer.

Interfaces: export FeishuConnection with constructor({appId,appSecret,onMessage,onCard,onComment,onError,sdk?}), async connect(), async close(), async sendText({receiveId,receiveIdType='open_id',text,uuid}), async sendCard({receiveId,receiveIdType='open_id',card,uuid}), async updateCard({messageId,card}), async readComment({fileToken,fileType,commentId}), async replyComment({fileToken,fileType,commentId,text}); export registerProjectBot({name,onUrl,signal,sdk?}). Returns sends {messageId}; readComment returns readable object. SDK injection only for external-boundary tests.

- [x] Inspect installed SDK types/API before writing contract tests; normalize incoming to {eventId,messageId,chatId,chatType,actorId,text,mentionedBot,source}; cards to {eventId,actorId,chatId,messageId,value}; comments to {eventId,actorId,fileToken,fileType,commentId,replyId,isMentioned}.
- [x] Write tests asserting exact request shape, API errors, callback normalization; run red.
- [x] Implement SDK long connection and authentication, bounded response handling, correct card/drive endpoints, supported app registration or explicit capability-unavailable error. No credentials in thrown errors.
- [x] Run tests; document supported scopes and real API limitations in module comments/report.

### Task 3: Worker, local tools, lifecycle and UI

Files: src/runtime.mjs, src/orca.mjs, src/server.mjs, src/cli.mjs, src/main.mjs, ui/*, orca-plugin.json, scripts/*, test/runtime.test.mjs, test/server.test.mjs, test/orca.test.mjs.

- [x] Write failure tests for explicit terminal routing and ambiguous receipt behavior; implement execFile adapter using known Orca CLI flags.
- [x] Write runtime tests for incoming authorization/dedupe, durable outbox, follow-up recovery and archive. Implement serial state operations and network work outside state mutations; delivery uncertainty must not cause blind duplicate submission.
- [x] Expose project-scoped CLI actions `send`, `decide`, `history`, `policy`, `schedule`, `resolve`, `reply-comment`, `create-project` over authenticated loopback POST. Reject cross-project access and invalid inputs.
- [x] Bootstrap owner using rendered policy and CLI path; provide rebind/rebootstrap on session replacement. Create project via registration URL then Orca repo/add and agent/launch; persist onboarding status and failures.
- [x] Implement panel with project binding, encrypted credentials, policies, pending decisions, history, connection health and archive/restore. No raw shell input or secret display.
- [x] Build plugin bundle and validate official manifest schema; run integration tests with fake transport and real persistence; preview UI locally with sample data.

### Task 4: Review and delivery

Files: README.md, docs/acceptance.md, LICENSE.

- [x] Run `npm test`, `npm run check`, `npm run build`.
- [x] Request independent code review; fix material findings and rerun affected checks.
- [x] Document install, scope configuration, offline semantics, manual acceptance, and genuine unverified external dependencies.
- [x] Commit reviewable implementation on feat/orca-feishu-mvp; no publishing or host upgrades.

Local implementation and automated verification completed. Live Orca/Feishu acceptance remains tracked separately in docs/acceptance.md.
