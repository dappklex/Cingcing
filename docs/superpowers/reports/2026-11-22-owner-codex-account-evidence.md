# 负责人当前 Codex 订阅身份的只读证据

**结论仍为未核实。** 旧有官方 0.170 读取建立了用户匹配的历史证据，当前精确工作区和后端来源尚无有效回执。本次仅检查已保留的诊断、固定版本源码和默认控制 socket 的文件类型，结果为缺失。未连接客户端、启动服务器、读取认证文件、发起登录、切换工作区或提交模型回合。

## 来源和现有证据

| 字段 | 固定版本可用的官方来源 | 目前能报告的状态 |
| --- | --- | --- |
| 用户 | `account/read` 的可选 `userId`，及 ChatGPT 分支的 `email`。`accountSession/list` 关闭刷新时也可返回当前活动 managed session 的 `userId` 和 `email`。 | 此前读取成功且与原用户相符，暂无当前匹配证明。 |
| 计划 | `account/read.account.planType`。原连接已收到的 `account/updated` 或 TUI 账户展示可作辅助，前者只含 mode 和 plan，无法单独关联用户和工作区。 | 此前有账户元数据读回，当前计划匹配未核实。 |
| 工作区路由 | `accountSession/list` 的 `activeSessionId` 和唯一活动行的 `selectedWorkspaceAccountId` 可给出**已选择的缓存工作区**。实验性 `account/read.workspaceRouting.chatgptAccountId` 才给出经后端解析的工作区，须与缓存选择相符。 | 选择锚和实际路由都未核实。旧报告的 workspaceName 为 null，该投影不能分辨原响应缺字段与显式 null。即使显式 null，也只涉及显示名称。 |
| 后端来源 | 同一条 `workspaceRouting.backendOrigin`。固定源码收敛组织要求、已选工作区的发现结果和有效配置，并拒绝冲突及非 HTTPS。TUI 工作区标签可展示名称或 ID，未提供此已解析的 origin。 | 未核实。配置中的 bootstrap URL、网络超时、通知或 plan 不能代替已解析 origin。 |

[官方 0.170 账户协议](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/app-server-protocol/src/protocol/v2/account.rs) · [官方路由实现](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/app-server/src/request_processors/account_processor/workspace_routing.rs#L337-L620) · [此前工作区字段证据](/tmp/cingcing-account-probe-_qlfwc1p/workspace-presence.md)

### 新的窄路径和阻断点

- 固定源码的实验性 `accountSession/list` 接受 `{"refreshWorkspaceMetadata":false}`，使用 `auth_cached()`，此分支不执行成员发现、刷新或切换。只可在已获授权的、关联原负责人客户端的现有 0.170 连接上使用。对照同一响应的唯一活动行和活动 ID，要求其 `userId` 和 `selectedWorkspaceAccountId` 均存在。该方法不返回 `planType` 或 `backendOrigin`。用于切换及远程成员读取的其他分支不属于这条路径。当前默认控制 socket 缺失，未发现可证明与原负责人对应且可用的连接。 [官方缓存分支](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/app-server/src/request_processors/account_processor/workspace_switching.rs#L14-L93) · [官方方法注册](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/app-server-protocol/src/protocol/common.rs#L1408-L1416)
- 此前短窗口在 initialize 之前截止，账户请求为零。较长诊断在 38.059 秒收到 initialize，之后发了一次实验性 `account/read`，其 15 秒客户端窗口内既没有同 ID 结果，也没有同 ID RPC 错误。服务端对这段读取也设 15 秒内部截止，另有调度和发送时间。等长的客户端窗口无法区分服务端超时、配置加载、排队或传输。未来若有经证明的现成连接及安全读取条件，诊断客户端窗口应显式长于服务端截止，并分别记录 initialize、RPC 相关响应和错误类别。 [之前的初始化诊断](/tmp/cingcing-workspace-witness-47ge75us/report.md) · [之前的读取诊断](/tmp/cingcing-workspace-diagnostic-s8qr8cus/report.md) · [官方内部截止](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/app-server/src/request_processors/account_processor/workspace_routing.rs#L564-L579)
- `account/read({"refreshToken":false})` 关闭主动 refresh，缓存未命中时仍可能执行后端发现，401 分支可走 managed 恢复。官方 app-server 的启动也可发现已保存账户的路由。没有现成连接或已证明的安全条件时，启动新进程重试会引入新的认证副作用，不能从 prior 的成功读回推断没有发生恢复。 [官方服务端 401 路径](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/app-server/src/request_processors/account_processor/workspace_routing.rs#L414-L478) · [官方启动约束](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/app-server/README.md#L586-L606)

## 绑定到原 Main

1. 保持 `inspectOwnerPilotPreflight` 走原 Main 私有关联和原 Core 双回执。未来原宿主先将已验证的官方客户端 transport 绑定到原 Owner、项目、绑定版本和本次两份决定，再接受同一连接上与原请求 ID 相关的账户证据。单独的用户名、文件摘要、前端 DTO 或当前 UI 焦点都不能建立此关联。
2. 在该可信 transport 中取得当前唯一活动 managed session。要求精确用户、计划、当前选中的工作区 ID 及其已解析 HTTPS origin 均匹配预期。若通过两个请求取证，必须能证明仍在同一个账号选择代际，并核对缓存选择与实际路由。单纯前后对值返回相同无法证明代际连续。缺失、不符、变更或任一结果未知时，保持原预检的 `account_identity`、`workspace_identity` 未核实。订阅工作区与磁盘工作目录分别查验。实际回合账本仍独立。
3. 匹配应在可信宿主内完成，输出仅有字段的通过、拒绝或未知状态。原始身份元组与摘要都不进入 Core、飞书、模型文本或报告。主线 `71cc46a` 的 `src/managed-interactive-auth-source.mjs` 支持 `userIdSha256`，采用对原 ID 直接 SHA-256，旧报告的摘要使用域前缀，二者不能互换。既有 matcher 还没有工作区路由或后端 origin 的合同。不能把当前未知字段剥掉之后据旧 matcher 结果放行。 [现有 Main 预检](../../../src/managed-owner-pilot-preflight.mjs)

**当前无需用户选择。** 诊断没有观察到候选歧义。只有在已匹配的同一账号下，官方原会话无法确定活动工作区而又确有多个合格现有工作区时，才需负责人在私有渠道确认「本次批准对应哪个现有工作区」。后端 origin 与订阅计划应由可信读取对账，用户输入不能补齐这两项证据。

## 最小复跑

以下只核对已保留的非凭证摘要，并对默认控制 socket 做 `lstat`。只输出证据类别和可用性。运行结果为 `historical_account_reply=verified`、`workspace_routing_receipt=not_retained`、`default_control_endpoint=absent`。

```sh
python3 - <<'PY'
import json
import os
import stat
from pathlib import Path

def summary(directory):
    return json.loads((Path("/tmp") / directory / "summary.json").read_text())

historical = summary("cingcing-account-probe-_qlfwc1p")
early = summary("cingcing-workspace-witness-47ge75us")
late = summary("cingcing-workspace-diagnostic-s8qr8cus")

assert historical["status"] == "account_metadata_read"
assert historical["account_type"] == "chatgpt"
assert historical["account_read_requests"] == 1
assert early["stage"] == "initialize" and early["account_read_requests"] == 0
assert late["stage"] == "account_read" and late["account_read_requests"] == 1
assert late["status"] == "account_read_deadline"
assert set(late["observed_rpc_ids"]) == {"1"}
print("historical_account_reply=verified")
print("workspace_routing_receipt=not_retained")

home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
socket = home / "app-server-control" / "app-server-control.sock"
try:
    mode = socket.lstat().st_mode
    result = "socket_present_unverified" if stat.S_ISSOCK(mode) else "unexpected_type"
except FileNotFoundError:
    result = "absent"
except OSError:
    result = "unavailable"
print("default_control_endpoint=" + result)
PY
```
