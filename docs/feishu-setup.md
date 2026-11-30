# 飞书应用配置

使用中国版飞书企业自建**应用机器人**，不是群 Webhook 自定义机器人。目前国际版 Lark 会明确拒绝。每个项目使用独立应用，应用数量、可用范围与 API 配额由你的租户配置决定。

## 绑定流程

在 Orca 面板选择项目和明确的 Codex/Claude Code 核心终端后，使用创建应用授权链接；已有应用可填写 App ID、App Secret 和 owner 的 open_id。Secret 只在本机 Orca secrets 保存，不写入项目代码。

open_id 属于特定应用：必须使用**此应用下**你自己的身份，不可从其他项目应用复制。只接受该 owner 的指令；同一租户或同群成员不会因此获得授权。群聊还必须在项目设置允许对应 chat_id，并由 owner @ 机器人。请避免在公开截图、示例或 issue 中暴露真实 ID。

授权链接有期限。超时只表示插件没有拿到成功结果；先检查飞书是否已经创建应用，已创建则走已有应用接入，避免重复创建。

## 权限、事件与回调

确认机器人能力已开启、应用版本已发布、可用范围包含 owner。消息与卡片均使用长连接：

| 类型     | 配置项                        |
| -------- | ----------------------------- |
| 消息事件 | `im.message.receive_v1`       |
| 评论事件 | `drive.notice.comment_add_v1` |
| 卡片回调 | `card.action.trigger`         |

现有消息、附件和评论路径请求以下租户权限：

- `im:message:send_as_bot`
- `im:resource:upload`
- `im:message.p2p_msg:readonly`
- `im:message.group_at_msg:readonly`
- `docs:document.comment:read`
- `docs:document.comment:create`

**云文档发布还需要以下租户权限**：`docx:document:create`、`docx:document:write_only`、`docx:document.block:convert`、`docs:permission.member:create`、`drive:drive.metadata:readonly`。新应用注册预设会请求这些权限，用于 Markdown 转换、文档创建和写入、授予 owner 查看权限及读取实际文档 URL；应在授权时明确审阅。已有应用不会因更新代码自动得到权限，需在飞书控制台批准并发布新的应用版本。源码和单元测试通过不代表实际租户或 owner 文档访问已验证。

注册会预填配置，但平台可能忽略未支持的项。以飞书控制台实际批准、发布的权限为准，不要仅凭授权页显示成功判断连接完整。启用评论还需要应用具备相应文档访问范围；首条新评论需 @ 机器人，已接入线程随后允许 owner 继续对话。

## 首次验证

收到机器人报到后发送一条不会修改项目的文字请求，桌面确认到达选定终端，再让负责人显式回复。再验证一次选择卡片；Codex 可额外验证原生异步问题表单。Claude Code 与 Pi 的原生问题桥接不在当前支持范围。入站图片、音频和富文本不会进入执行链路；外发图片和文件使用[工具动作](usage.md)。

在明确授权的测试项目内，用 `publish-document` 发布一份小型 Markdown 报告，确认返回的 URL 能由绑定 owner 打开、内容完整、聊天仅出现标题和链接。若返回 `plain_text`，应看到纯文本说明；本地图片不会自动嵌入。权限或部分创建失败只保留安全阶段、错误码和已知文档 ID，不会自动重建或改发 PDF。结果不明时先核查已有文档，不要换键盲目重试。若正文确认写完且仅分享或元数据权限明确被拒绝，补足经明确授权的对应权限后，可按[手动完成已有文档](usage.md#已写完文档的手动完成)使用原出站消息 ID；该动作只处理现有文档，不创建新文档。

问题请先查看[排障指南](troubleshooting.md)。不要反复创建应用或重发可能已经执行的指令。
