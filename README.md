# Cingcing

Orca 项目负责人通讯插件。每个项目使用独立飞书应用机器人，连接核心 worktree 中的 Codex 或 Claude Code 终端负责人；沟通记录、决策和跟进时间独立保存。

**状态：MVP 开发预览。** 需要 Orca **1.4.248+**（后台 worker 的持续生命周期）。已在 **1.4.254 / 1.4.255** 中验证真实飞书授权、文本与决策卡片往返，以及宿主重启后的自动重连、记录恢复和定时检查唤醒。消息回到同一个 Codex 终端会话。完整验收进度见 [验收记录](docs/acceptance.md)。

## 安装和启动

开发环境 Node.js 22+：

```sh
npm ci
npm test
npm run check
npm run build
```

可安装插件位于 `dist/cingcing`。在支持版本的 Orca 中通过本地插件开发加载该目录：

```sh
orca plugin dev watch /absolute/path/Cingcing/dist/cingcing
```

按 Orca 的插件安装界面授权 trusted-worker。它需要访问本机项目、调用 Orca CLI、连接飞书，并通过系统密钥存储保存应用凭证。启用后，右侧「项目负责人」面板和 Cingcing 状态栏会出现。

插件使用 Node worker 的 `node` 命令提供 Agent CLI，请确保 `node` 和 `orca`（Linux 是 `orca-ide`）可在 Agent 的 PATH 使用。支持 `ORCA_CLI_COMMAND` / `ORCA_DEV_REPO_ROOT` 选择正确宿主。

## 接入已有项目

1. 在核心 worktree 中启动 Codex 或 Claude Code 终端会话，打开插件面板，选择「接入项目」。
2. 选择明确的工作区和负责人会话，设置重点、普通或例行节奏。
3. 提交后在飞书授权链接中创建应用。也可填写已有应用 App ID、App Secret 和**该应用下**你的 open_id；不同应用的 open_id 不可混用。
4. 检查飞书应用的权限、事件与卡片回调均已发布，连接成功后机器人立即发送一次报到消息，同时向负责人投递沟通规范和工具说明，要求简述项目现状和下一步。

授权链接有有效期，面板会显示截止时间。链接过期且尚未创建应用时，可重新接入获取新链接；如果飞书已显示创建成功，请使用已有应用接入，避免重复创建。插件只凭收到的授权结果判断是否完成绑定，超时不代表飞书侧一定没有创建应用。

插件不会替你另外启动一个规划模型。负责人使用本机 CLI 主动组织消息，普通飞书输入交给同一会话继续执行。请在桌面验证首次初始化是否已接收。

已实现 **Codex 与 Claude Code 终端会话**接入：已有项目按终端实际身份绑定，重新绑定只能选择同一 harness；新项目仍创建 Codex 负责人。Codex 已完成上述真实飞书验收，Claude Code 已在 ri 原会话验证真实连接与初始化，用户文字和卡片往返仍待继续验证。Orca 1.4.254 自身支持聊天模式，但该版本公开 CLI 仅提供 `chat rename`，插件 Host API 尚未提供向现有聊天会话发送消息的方法。按当前迭代顺序，先完成终端版飞书联调，再补聊天接口；不要把 Chat 会话 ID 当作终端 handle。

## 飞书配置

使用企业自建**应用机器人**，不是群 Webhook 自定义机器人。应用机器人能力、可用范围和文档协作者权限应配置正确。

- 消息事件：`im.message.receive_v1`。
- 卡片回调：`card.action.trigger`，回调配置也选择长连接。
- 评论事件：`drive.notice.comment_add_v1`。
- 请求权限：`im:message:send_as_bot`、`im:resource:upload`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`docs:document.comment:read`、`docs:document.comment:create`。

授权注册会预填配置；平台可能忽略尚未支持的配置项，因此仍需确认实际获批权限。只支持中国版飞书；国际版 Lark 返回明确失败。机器人/应用数量与租户 API 额度需要按实际套餐核实。

只接收绑定 owner 的指令；群聊需要在项目设置填入允许的 chat_id，并 @ 机器人。文档新评论需 @ 机器人，后续同一已接入线程允许继续对话。当前消息适配支持文本，入站图片、音频和富文本未进入执行链路；外发图片与文件可通过 CLI 上传。

## 使用方式

- 普通消息：直接在飞书给项目机器人发消息。默认发送给核心负责人，也可配置默认业务 Agent。
- 直接交流：发送 `/sessions`（或 `/agents`）显示项目内工作区和会话选择卡片。选择对本聊天持续生效；`/owner` 返回核心负责人。已接收的任务和决策保留原目标。支持 Codex、Claude Code 和 Pi 终端；回复标明来源。
- 清空上下文：`/clear` 或 `/new` 作为原生命令提交给当前对象；Pi 的 `/clear` 映射为 `/new`。保留飞书通讯历史，之后不会把旧任务历史重新注入。
- 图片与文件：负责人可用 `send-image` / `send-file`，提供本项目或已识别子工作区内的 `path`，并用 `replyTo` 关联请求。图片支持 PNG/JPEG/GIF/WebP（10 MB），文件最多 20 MiB。上传并取得消息回执后才标记送达；本机路径不能替代手机可访问的附件。
- 决策：Agent 发起带背景和建议的选择卡片，在飞书点击选项。版本、过期和重复校验在本地完成。
- Codex 原生澄清：终端中的异步问题会同步成飞书表单，可选择选项或填写文字，再提交回原会话。桌面已回答或替代的问题会失效；表单文字每题最多 1,000 字符。
- 回复：负责人通过本项目 CLI 的 `send` 携带交付 ID `replyTo` 回复，自动沿原会话返回。对可确认结束且精确对应飞书输入的 Codex 回合，插件也会补转最终文字，避免只留在桌面。
- 新项目：告诉负责人「创建新项目……」，负责人调用 `create-project`；你完成新应用授权后，插件在 `~/orca/projects` 下创建 Git 项目、启动 Codex 并初始化沟通能力。面板也可直接创建。
- 归档保留身份和历史，停止收发与主动检查。恢复不会自动重放结果不明的指令。
- 会话更换后，在项目「管理」里明确重新绑定；不会猜测另一个终端就是原负责人。

## 主动跟进

检查、汇报、催办间隔独立配置。默认重点项目检查 15 分钟、普通 1 小时、例行 6 小时；例行汇报与催办默认 7 天。到期先唤醒负责人判断是否有必要联系你，不自动生成流水账。

默认上海时区 22:00–08:00 免打扰，每天全局最多 10 条普通进展外发。用户直接请求的回复、决策卡片和首次报到即时发送，不受免打扰、预算或暂缓主动联系影响；暂停或归档的项目仍不发送。主动进展继续遵守这些约束，urgent 仅用于真正紧急事项，不能突破暂停、归档或暂缓联系。

宿主与机器必须在线。退出插件/Orca 后不提供云端代收承诺；重启时连接恢复、到期检查合并。状态只表示已收到/输入已接收/回合已开始等可证事实，不能把网络收件冒充 Agent 已读。

可以直接告诉负责人「这个项目改成每周汇报」「两小时后再检查」或「暂缓联系一天」。负责人通过 `policy` / `schedule` 工具保存约定，重启后仍然生效。普通进展的合并与联系你的必要性由负责人判断；插件负责时间、预算和状态约束。

## 数据与安全边界

- `~/.local/share/cingcing/state.json`：项目、沟通、决策和投递记录，0600；单 worker 写入，运行锁阻止重复实例。
- Orca secrets：应用 Secret 和每项目本机能力令牌。
- `<项目>/.cingcing/connection.json`：loopback 地址和项目令牌，0600；初始化前先写入 Git exclude。该令牌允许当前项目使用通讯工具。
- 本机接口只绑定 `127.0.0.1` 随机端口；拒绝浏览器 Origin、错误 Host 和跨项目令牌。
- 提交或发送结果不明确时不自动重试。面板显示「需核对」，请检查桌面/飞书后确认，避免重复执行。

不转发所有终端日志。原生同步每 10 秒读取明确绑定的受支持会话，只同步异步澄清问题和可确认对应飞书交付的最终文字。它使用 Orca 安装包的本机读取接口（已核对 1.4.255），并非稳定公开插件 API；升级不兼容时在面板显示同步不可用，不猜测或改投其他会话。尚不能保证在下一轮迅速开始后恢复上一轮的最终文字，因此交付提示仍要求负责人显式回复。原生问题自动同步目前仅支持 Codex；Claude Code 和 Pi 在能够确认完成证据时可补转对应飞书输入的最终答复。Pi 使用已核对的本机会话文件读取，不依赖开发负责人代答。工具执行授权提示尚未桥接，仍需在对应桌面会话处理。沟通记录是持久历史，不替代 harness 工作上下文。

## 本地演示

```sh
npm run demo
```

打开 `http://127.0.0.1:4173`。这是示例数据，不连接飞书或 Orca，不能用于真实项目配置。

详见 [设计](docs/superpowers/specs/2026-11-09-cingcing-design.md)、[计划](docs/superpowers/plans/2026-11-09-cingcing-mvp.md) 和 [现场验收](docs/acceptance.md)。

运行 `npm run test:ui` 验证面板并更新 `docs/images` 演示截图。它优先使用本机 Google Chrome；没有本机 Chrome 时先运行 `npx playwright install chromium`。演示和测试均不会接触真实飞书账号。

## 宿主接口依据

插件契约依据 Orca 的 [插件开发文档](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md)、[Host API](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md) 和 [官方 manifest schema](https://github.com/stablyai/orca/blob/main/docs/schemas/plugins/orca-plugin.v2.schema.json)。仓库中的 schema 是验证时使用的快照；实际终端投递格式也对照了开发机器安装的 Orca CLI。飞书边界依赖锁定版本的官方 `@larksuiteoapi/node-sdk`，上线前仍需完成现场验收。
