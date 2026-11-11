# 使用与通讯工具

## 会话路由

项目绑定明确的核心 worktree 负责人终端：Codex 或 Claude Code。普通飞书文本默认投递核心负责人，也可通过已支持的工具设置默认业务 Agent。`/sessions`（别名 `/agents`）列出该项目及子 worktree 的 Codex、Claude Code、Pi 终端，选择对当前聊天持续生效；`/owner` 返回核心负责人。已经接收的任务、决策和回复继续使用原目标，不因切换而改投。

`/clear` 或 `/new` 向当前终端发送原生清空命令，Pi 的 `/clear` 转为 `/new`。通讯历史保留，但不会再把旧任务历史自动注入新上下文。终端失效时需要在管理面板明确重新绑定，不会猜测其他会话。当前不支持结构化 Chat 会话或远程宿主。

决策卡片包含背景、建议和选项，点击后只回到原目标；过期、已替代或重复操作会拒绝。用户没有回复不代表批准。Codex 异步问题同步为飞书表单，每题文字最多 1,000 字符；桌面已回答或替代的问题失效。工具执行授权仍需桌面处理。

## 主动跟进与免打扰

检查、汇报、催办间隔分别保存。重点项目默认 15 分钟检查，普通 1 小时，例行 6 小时；例行汇报和催办默认 7 天。到期唤醒负责人判断是否需要联系你，不自动生成进度内容。

默认上海时区 22:00–08:00 免打扰，每天全局最多 10 条普通进展。直接请求的回复、决策卡片和首次报到即时发送，不受免打扰、预算或暂缓主动联系限制。项目暂停或归档仍会停止发送；urgent 不能绕过暂停、归档或暂缓联系。归档保留身份和历史，恢复不自动重放结果不明的任务。

宿主与机器须在线。退出后没有云端代收保证；重启恢复连接并合并到期检查。飞书历史收件补取是管理员明确发起的恢复操作，不是自动同步保证。

## Agent CLI：JSON 从 stdin 读取

使用已构建包中的 `cli.mjs` 和当前项目的连接文件。以下路径和 ID 均为占位符，替换为桌面初始化提供的实际值；不要复制别的项目令牌。CLI 请求本机 loopback 服务，每次 stdin 只提供一个 JSON 对象。

```sh
node '/absolute/path/to/built-plugin/cli.mjs' \
  --connection '/absolute/path/to/project/.cingcing/connection.json' <<'JSON'
{"action":"send","text":"已完成核对，下一步整理变更。","replyTo":"<delivery-id>"}
JSON
```

`replyTo` 使用当前输入的交付 ID，回复自动沿原会话/聊天返回。省略则属于主动消息；可选 `chatId` 必须是本项目已启用的群，不能与原始交付目标冲突。不要把本地文件路径当作手机可用附件。

将上例的 JSON 替换为下表动作即可；真实授权、项目创建和外发动作只能根据用户指令执行。

| 动作         | JSON 示例                                                                                                                                                                     | 含义                                                                         |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 文字         | `{"action":"send","text":"进展","urgency":"normal"}`                                                                                                                          | 主动进展；`urgent` 仅用于紧急事项                                            |
| 图片         | `{"action":"send-image","path":"/absolute/project/screenshot.png","replyTo":"<delivery-id>"}`                                                                                 | PNG/JPEG/GIF/WebP，最多 10 MB                                                |
| 文件         | `{"action":"send-file","path":"/absolute/project/report.pdf","replyTo":"<delivery-id>"}`                                                                                      | 最多 20 MiB                                                                  |
| 云文档       | `{"action":"publish-document","path":"/absolute/project/report.md","title":"每周报告","replyTo":"<delivery-id>","deliveryKey":"weekly-2026-11-11"}`                           | 创建文档、确认或授予 owner 查看权限，成功后在原聊天发标题与链接              |
| 检查已有文档 | `{"action":"inspect-document","messageId":"<outbound-document-message-id>"}`                                                                                                  | 只读检查相关权限、精确 owner 协作者证据和文档 URL；不创建、分享或发链接      |
| 完成已有文档 | `{"action":"resume-document","messageId":"<outbound-document-message-id>"}`                                                                                                   | 仅手动完成明确因分享/元数据权限被拒绝的已有文档；不会重新创建或写入          |
| 报告格式     | `{"action":"report-policy","mode":"document"}`                                                                                                                                | 项目级报告偏好；也支持 chat；仅保存策略，不自动外发                          |
| 决策         | `{"action":"decide","title":"选择方案","context":"背景","recommendation":"建议选 A","options":[{"id":"a","label":"方案 A"},{"id":"b","label":"方案 B"}],"expiresInHours":72}` | 发出选择卡片                                                                 |
| 历史         | `{"action":"history","query":"关键词","limit":50}`                                                                                                                            | 新到旧，limit 为 1–100；返回 nextBefore 后用 beforeId 翻页，保持查询条件相同 |
| 策略         | `{"action":"policy","profile":"routine","checkMinutes":360,"reportMinutes":10080,"remindMinutes":10080,"snoozeMinutes":0}`                                                    | 持久化间隔；0 取消暂缓；不因此自动外发                                       |
| 单次检查     | `{"action":"schedule","afterMinutes":60}`                                                                                                                                     | 设置下一次检查时间                                                           |
| 取消卡片     | `{"action":"resolve","decisionId":"<decision-id>","status":"cancelled"}`                                                                                                      | 也支持 superseded                                                            |
| 评论回复     | `{"action":"reply-comment","commentEventId":"<comment-event-id>","text":"回复"}`                                                                                              | 仅本项目已接入的评论来源                                                     |
| 默认对象     | `{"action":"default-target","targetId":"<project-target-id>"}`                                                                                                                | 只允许本项目可用对象；不能猜测 ID                                            |
| 新建项目     | `{"action":"create-project","name":"新项目","brief":"目标"}`                                                                                                                  | 仅用户明确要求时调用；需后续新应用授权                                       |

策略的 check/report/remind 分钟数为 5–43200，snooze 为 0–43200，schedule 为 5–43200。上传只允许当前项目及已识别子工作区的文件，拒绝凭证等敏感文件；取得消息回执后才标记发送成功。

## 最终回复与限制

负责人应使用 `send` 和 `replyTo` 明确交付。原生同步每 10 秒读取明确绑定的受支持会话，对可证明对应飞书输入、已经完成的回合补转最终文字；Codex 也同步原生异步问题。快速启动下一轮后可能无法找回上一轮最终文字，所以不能以终端已有回答推断飞书已送达。Claude Code、Pi 只在可确认完成证据时补转最终文字；不是完整终端日志转发。

## 报告与重复交付

`publish-document` 读取本项目或实时识别的子工作区内的 UTF-8 Markdown 文件，拒绝凭证路径、无效 UTF-8、空内容和超过 200,000 字符的内容；标题最多 800 字符。入队时保存原文快照，排队期间修改或移除文件不会改变待发报告。文档由本项目机器人创建，先确认已有精确 owner 协作者权限，必要时授予查看权限，取得真实 URL 后才在原聊天发简短标题与链接。私信、群聊和原终端目标沿 `replyTo` 固定，不跟随当前 UI 焦点或后续会话切换；主动发布也可使用白名单 `chatId`。

优先使用飞书 Markdown 转换及云文档块写入；转换能力不可用或含不支持的块时，改为可读的纯文本文档，聊天链接会注明「纯文本」。标题、表格、强调和链接会整理为可读文字，数值、URL 和代码保留。图片引用保留为文字引用，项目内图片不会自动上传嵌入。创建、写入、授权或链接发送失败不会改发 PDF，也不会宣布文档已交付。

`deliveryKey` 最多 200 字符，表示同一次逻辑交付，作用域限定为项目、接收人和原终端目标。重复键返回原记录的 queued/sending/sent/uncertain 状态；即使内容或标题变化也不会重新发布，并返回 `contentChanged`。文档省略键时按 `replyTo` 去重，无 `replyTo` 则按标题和内容稳定去重。修订报告需明确使用新键；同一次输入显式发布的文档会抑制原生最终答复再次全文转发，结果不明时也一样。

图片与文件同样支持 `deliveryKey`。未指定键时，同一来源交付和目标最近 10 分钟内的同名同内容附件只发一次；同名内容变化会拒绝，需为修订版提供新键。并发请求也只入队一次。发送中的记录在重启后变为 uncertain；系统不会自动重建文档或重传结果不明的附件。文档回执先持久化，再发送聊天链接；若链接结果不明，已有文档 ID、URL 和格式仍保留以供核查。

`report-policy` 将 `reportFormat` 保存为项目顶层字段，默认 `chat`。只有明确设为 `document` 才会把可确认对应输入的原生 Markdown 报告（表格，或超过 2,000 字符且有标题）自动发布为文档；普通文字仍按聊天回复。建议报告生成器直接调用 `publish-document` 并带上本条交付 ID。策略设置本身不会发送消息，也不会补发旧报告。

Pi 收到原始业务输入及最小传输附注，附注仅包含本条交付 ID、本项目 CLI 和连接文件、报告格式与发送参数；不注入项目负责人人设或历史。业务回复无需提及这些配置。补收消息仍带原发送时间，原生最终回复按实际投递的完整输入精确匹配。

### 已写完文档的手动完成

若 `publish-document` 已写完正文，但在 `share` 或 `metadata` 阶段返回明确权限拒绝 `API_99991672`，先用 `inspect-document` 检查实际证据；分享接口被拒绝不等于 owner 无法阅读。仅在确实需要新增权限且获得明确授权后补足，再用原出站文档消息的 ID 调用 `resume-document`。它只允许本项目中状态为 uncertain、保留文档 ID 且确认已尝试创建的记录；owner、原终端目标和原聊天授权必须仍匹配。其他错误、创建/写入阶段失败、超时、未知结果及只有链接结果不明的记录都不能使用此动作。不要通过换键重新发布来完成同一份报告。

此动作只完成已保存文档 ID 的 owner 访问确认和 URL 元数据读取；分享前若协作者列表提供精确 owner open_id 且有 view/edit/full_access 的证据，会跳过冗余分享。列表不可用、被拒绝或结果未知时不宣称已有访问，保留原分享路径；若此前分享已确认而只缺元数据，跳过分享。它不会调用转换、创建或正文写入。成功回执先持久化，再以原消息 UUID 向原聊天发送短链接。旧记录没有格式证据时保守标注纯文本；新失败记录会保存已知格式。

每条记录只能取得一次持久化的手动完成名额。并发或重复调用返回原状态，不重复执行；重启会把尚在排队或发送中的完成请求隔离为 uncertain，不自动继续。完成请求再次失败后也不会重放，需人工核查。此动作不是通用 uncertain 重试入口，也不会重发结果不明的聊天链接。

### 只读检查已有文档

`inspect-document` 只接受本项目出站文档消息 ID，使用已保存的文档 ID 和仍匹配的 owner；不接受调用方替换文件 ID 或 owner。动作不会修改持久化状态，不创建、写入、分享文档，也不发送聊天消息。成功发布记录和部分完成记录均可检查。

返回三组独立诊断：`scopes` 仅包含本传输使用的文档能力及原始数字 `grantStatus`（不返回通讯录等无关权限，也不据此自动授权）；`ownerAccess` 仅说明精确 owner 的协作者证据；`metadata` 仅返回经过验证的现有文档 URL。每组包含固定 `stage`，查询失败时返回 `unknown` 和安全错误码，不输出原始上游错误、凭证、其他协作者 ID 或姓名。

`ownerAccess.status=verified` 表示列表中有匹配的 openid 用户并具备 view/edit/full_access；`not_listed` 只表示成功列表中未找到该精确证据，不代表无法通过其他授权阅读；列表缺失、权限拒绝或格式错误则为 `unknown`。不使用应用自身的 `auth()` 结果替代 owner 访问证据。检查不会扩大权限，也不会自动调用手动完成动作。
