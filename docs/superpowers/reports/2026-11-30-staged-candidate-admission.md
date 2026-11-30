# 从旧 P3 接入候选启动围栏

启用本流程的发行站点先恢复传输，再由发行器确认候选接纳业务。准备现场时从 P3 原发行站点读取完整保护名册。允许声明一个已知 blocked 槽，授权绑定该项目 ID、绑定身份、槽代次、原写者及本次发行路径。候选验收和放行始终要求原九项真实连接。

## 首次从旧 P3 切换

1. 八条原健康链路须已跨实际重连周期稳定。用已有 P3 `snapshot` 从同一写者检查实时连接，并从磁盘另取持久状态。普通维护时重新确认是否需要已知故障例外。以同一新发行绝对路径运行下列 inspect 和 prepare。使用真实项目 ID 声明故障，或用 `all-online` 要求原代全在线。

   ```sh
   node scripts/stage-owner-pilot.mjs inspect-handover-predecessor "$stage" --admission-gate "$known_fault_or_all_online"
   node scripts/stage-owner-pilot.mjs prepare-after-handover "$stage" --admission-gate "$known_fault_or_all_online" --confirm "$digest"
   node scripts/stage-owner-pilot.mjs verify-packages "$stage"
   node scripts/stage-owner-pilot.mjs verify "$stage"
   ```

2. 在获准的正常维护窗口，使用原宿主的优雅卸载、原批准制品归档及既有 `seal` 命令。最后一次 `verify` 重新确认同一故障和八个其它项目。原版宿主的快照和卸载是两个操作，正常维护的决策以最后一次有效观测及停机后对账为依据。若要求在卸载那一刻对链路原子比对，或要求旧 P3 未进入父进程的飞书帧也能逐条证明，当前 1.4.281 和 P3 缺少相应入口。P3 的 SDK 应答可能早于持久接纳，这个旧代边界无法由新 bundle 修复。发布止步于所需证据不足的阶段。
3. 停机后先证实原 worker 已退出、账本没有持有者、凭据日志已结算，再封存。封存检查原项目及绑定集合，并核对两库的执行器已退出和真实 stop/exit receipt，保留尚未确认提交的记录。P3 候选目录归档到 P3 自己的 `retired-pilot-root`。P4 接入时 P3 原路径桥用 P4 `site.cliHash` 所指的 704a… CLI 字节。沿用原批准指纹流程启动 P4。
4. `record-candidate "$stage"` 先登记真正的 Main/Context。未从实时和磁盘确认全九项时，它保留已登记的写者证据并拒绝完成。可在原代候选自然恢复后重试。通过后，发行器调用候选的 `admit-candidate`。候选自身再次读取持久状态，核对实时传输和受保护集合、宿主及进程身份、Core/owner/Claude 原文件及其写者、停机封存证据，写入本次一次性的 `candidate-complete.json` 后开始业务恢复。现有 `switch-claude-handover` 在旧交接已生效时继续按原流程核对该代并记录结果。

## 待验入站和回退

- 待验面板仅提供快照和发行放行入口。命令检查、原生同步、群端点启动、积压出站、bootstrap 和旧 Claude 来源续作均等放行。已认证的本机业务桥请求返回 503。观察项目传输仍可继续。
- 待验收到且经当前归属确认的普通正文沿用 Runtime 的原来源去重键，持久写入同一 Core 事务的来源和原目标投递行。经现有 Claude 私聊归属验证的正文写入 Claude 库自己的来源认领和原始事件，放行后由同一条路由恢复已认领且未启动的来源。命令、交互卡片、评论和归属无法确定的消息只留 `candidate_ingress_unserved`，用原来源 ID、会话、发起者、owner 和绑定代次对账。这些留存行不自动重演，面板 `candidateAdmission.unserved` 显示数量。待验 Worker 在对应父进程 ACK 后才确认 SDK 事件。正文的确认规则在放行后继续有效。等待确认的卡片返回未核验提示，常态卡片保留原有即时响应及其独立时限。
- P4 未尝试时，有完整 P4 停机封存可走 P4 自身配对回退并留用 704a… 桥。已登记 P4 writer 时保持该桥，沿用真实 writer 退出、退役 P4 candidate、`seal-rollback`、启动 `rollback`、`reconcile`。P4 自己的退役归档保留在 P4 站点，其原 candidate 路径按 P4 `site.cliHash` 保留 704a… 字节，或在调用方允许时缺席。回退对照最新封存保全原库、sent/uncertain 以及候选留存事件。原八项需双来源确认连接，原 ri 按实际状态单列。若放行后新增项目，回退按停机封存另核对这些项目。
- 有 attempt 却无法取得实际 writer 时，保存现场并停止在该阶段。没有可靠证据时无法调用依赖 `candidate-writer.json` 的回退。若尚不能走 P4 配对而拟走 P3 自身旧回退，先证明两代均无写者、外部提交状态可对账，并裁定只继续 P3 路径。P3 原路径上的 704a… 桥和 P3 自身旧退役条件不符。按原预检的同目录原子桥替换为 P3 需要的 5085… 字节，或在现有 CLI 调用方允许时令原路径缺席。两代保留原物理归档。 [原预检与双代桥](/tmp/cingcing-ef9f5f8-preflight.md)

连接窗口取决于八条原健康链路的实际稳定性。本流程承认在位故障并保留九项保护范围，无法消除网关抖动。

## 下一阶段有新增项目时

历史登记行和邀请行不能单独区分 Claude 私聊建项与原生邀请建项，两者都会生成邀请。审阅人用独立保全的原私聊回执或原生发起记录核对类别、源事件、首次登记和最终项目，再提供审核过的文件 SHA-256。私聊回执只显示登记 ID 的前八位，需结合原来源、项目名、时序和完整登记核对。原生类别需要有独立发起证据，只有邀请发送成功的记录不足以判定类别。

审核文件为 JSON，保存在发布阶段之外，使用以下字段。

- 顶层 `version: 1`、`predecessorStage`、`predecessorCompleteSha256`、`successorStage`、`origins`。两个 stage 都是绝对路径。前任摘要取原站点 `candidate-complete.json` 的文件字节。
- `origins` 必须覆盖全部且仅覆盖本次新增项目。每项包含 `projectId`、`appId`、`ownerId`、`createdAt`，以及 `sourceProjectId`、`sourceAppId`、`sourceOwnerId`。时间取对应登记记录的毫秒值。
- `kind: "claude-private"` 另填 `messageId`、`eventId`、`channel`、`claimedAt`、`fencedAt`，与同一物理 Claude 库的认领和 `project_create` 围栏一致。
- `kind: "owner-invitation"` 另填持久发送行的 `invitationId`、`externalId`、`revision`，该行的 `intentId` 须命中本项目的登记事务。

在上述 inspect 和 prepare 命令中同时传入 `--creation-review "$review_file" --creation-review-sha256 "$reviewed_sha256"`，prepare 仍需复述 inspect 的 `--confirm` 摘要。审核文件的已确认字节随本次站点冻结，核验、候选放行和回退均从该站点继续使用。换前任或发布路径需要重新审核。现有记录缺字段、审核文件变动或来源重绑均停止发行。
