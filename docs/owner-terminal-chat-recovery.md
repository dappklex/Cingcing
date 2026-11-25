# 负责人终端退役后怎样找回原线程

适用情形：Cingcing 的默认负责人仍绑定一个 terminal handle，Orca 中同一工作区已打开结构化聊天。先核实原生线程，再决定如何投递。检查可以在原聊天保持打开时完成。

## 只读核对

1. 从可信的绑定前检查点选定**原项目的默认负责人**。保存 projectId、原 worktreeId、workspacePath、harness、terminalHandle、bindingRevision，以及 `nativeSessions.owner` 中的绑定 handle 和 anchor。先确认两处 handle 和工作区一致。原 PTY 恢复还要比较完整 anchor，包括 providerKey、providerId、transcriptPath。保留队列与原 delivery/request 回执。不要用聊天标题、消息片段或仓库名代替原锚点。
2. 指定精确的目标，不使用当前焦点。下列命令展示的是只读操作；显示或保存结果时只投影身份和状态字段，省略预览及消息正文。

   ```sh
   orca terminal show --terminal "$old_handle" --json
   orca terminal list --worktree "id:$worktree_id" --json
   orca agent list --worktree "id:$worktree_id" --json
   orca agent show "orca_session_id:$chat_id" --json
   ```

   核对本机 host、工作区 ID/路径，以及旧 terminal 的 orphaned、connected、writable、incarnation。显示了 handle 仍需核对可写性。若已出现可写 Codex **终端**，交由现有 `NativeSessionAdapter.locate` 比较完整原锚点；它两次核对工作区和进程身份，要求唯一匹配。原 handle 仍在终端页、候选重复、证明不全或身份变化时都会拒绝迁移。[原生身份检查](../src/native.mjs)
3. 对本机结构化 **chat**，Orca 1.4.267 可用安装版 RuntimeClient 定向读取 `session.tabs.list({worktree:"id:"+worktreeId})` 和 `agentSession.history({sessionId:chatId,direction:"tail",limit:1})`。后者仅提取 `result.providerSession.{key,id}`、`result.page.sessionId` 和 `result.page.fence`。不要输出 history items。对照旧锚点的 providerKey/providerId、同一工作区和 Codex harness；聊天的 Orca session ID 和底层 Codex thread ID 是不同字段。同一宿主实例做前后两次检查，若原线程有多个候选或 fence、位置、线程发生变化，重新检查。chat ID 可在 /clear 后继续存在。这个核对能确认同一原生线程所在的聊天，不能补出一个新的 PTY 或 transcriptPath。
4. 本机旧 handle 若是 retired surface，`terminal.agentStatus` 或精确 incarnation 的进程查询返回 terminal_gone 且工作区没有可写终端，现有接口没有可验证的同 handle 收件路径。安装包里的 `terminal.adoptOrphans` 需要原 live、connected 的 PTY 和匹配的 handle、ptyId、incarnation、tab/leaf、拓扑；`terminal.recoverPane` 对断开的 pane 使用最近的已过期 SSH lease 创建替代终端。这些内部操作不能把本机原 handle 转接到结构化聊天。插件的 `agent.resume` 会尝试在新终端打开历史会话，也不承诺交回原 handle。

## 恢复选择

**已有可写终端匹配原锚点时**，使用原 terminal 恢复路径。Runtime 的 `recoverNativeBinding` 会在提交前重新核对原项目、绑定及锚点，并记录 binding-restored。只对其现有条件允许的 queued 或可证实未提交的 terminal_binding_missing 记录恢复投递；已接受、结果不明、原生命令等保留各自回执。[运行时恢复逻辑](../src/runtime.mjs)

**只有匹配的结构化聊天时**，可继续在那个聊天内工作。宿主文档支持按 `orca_session_id:<id>` 定向发送编排邮件，但存储邮件的回执只证明收件箱已有记录。Cingcing 当前的 OrcaAdapter 只会选择匹配 harness 的 terminal、读取其屏幕并使用 terminal send；面板 rebind 也只接受工作区内经验证的终端。把 chat ID 写进 terminalHandle 会继续阻塞。当前没有从上述操作直接恢复自动飞书投递的产品入口。[适配器](../src/orca.mjs) · [面板绑定](../src/main.mjs)

若要保留这个聊天作为长期负责人目标，最小确认是：**仅把本项目默认负责人的后续新输入指向列明的本机工作区、Orca chat ID 和原 Codex thread；旧投递维持原状态**。该变更需要支持结构化目标的适配器。实施时以原绑定修订作条件，最后一次重新验证唯一位置、原线程和当前 fence，然后保存独立的 chat 目标类型和新修订。发送前须再核对原线程；定向提交要有原 delivery 关联的稳定操作/消息 ID、宿主 fence、可区分排队与实际提交的回执，以及丢回执后的只读查询。安装版存在内部 `agentSession.send` 和 `sendRecorded`，须先验证其权限、幂等与回执语义，才能作为产品 sender。普通编排邮件、当前画面或 UI 焦点都不能作为投递成功回执。

若必须使用当前版本的终端 sender，则需先由操作者完成受控的原线程交接、取得一个真实可写终端，再走上面的完整锚点核验。在没有这样的终端前，没有可确认的新 terminal handle。不要为验证而在仍被 chat 使用的同一 Codex 线程上启动第二个 writer。

结构化目标的离线接收实现、宿主排队与提交证据，以及保持原线程或创建副本的具体操作见[适配与交接步骤](owner-chat-intake-offline.md)。

同线程新 PTY 的两阶段操作、旧投递保护及失效后核对步骤见[默认负责人只接收切换后的新输入](owner-terminal-future-only.md)。本机原结构化 writer 的排他释放仍需真实来源。
