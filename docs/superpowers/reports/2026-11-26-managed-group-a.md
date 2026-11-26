# 群聊 A 离线验收

## 接入范围

基线的 `routeGroupMessage` 已能根据群授权、真实提及和引用元数据计算路由。原先的飞书消息入口仍通过桌面对象选择投递。此次在 `activatePlugin(host, options)` 增加显式的 `groupRouting` 接线。独立宿主加载该选项后，实际飞书消息回调在进入旧版会话路径之前认领配置的群。配置结构和可直接运行的样例见 [入口验收测试](../../../test/group-routing-entry.test.mjs)。

- 配置绑定 project、chat、app、owner open ID、bot open ID、群默认 Agent、Agent 稳定 ID、显示标签和各自的工作目录。还需要当前项目的 `allowedChatIds` 允许该群。`requireMention` 默认开启，可以在确认相应群消息权限后显式关闭。每个 Agent 对应独立工作目录，受现有单写入者预留约束。
- 默认负责人只来自群绑定。`/to <Agent ID> <内容>` 仅为本条消息指定目标。已发送结果的 SQLite 回执把飞书 message ID 关联到 Agent、conversation 和 turn。引用该结果按原 Agent 路由。与 `/to` 冲突或无法定位引用时，群里会显示原因和可用 Agent，用户可新发一条 `/to` 消息。当前交互采用文本提示。
- 受管执行器为群 Agent 开启只读、全新的 provider thread，MCP grant 只指向该受众。群消息及出站回执写入 `managed-groups.sqlite`。私聊继续使用现有入口和状态库。已认领的群保留拒绝回落的记录，关闭受管接线后，群消息仍无法进入旧会话。关闭后重新启用同一配置可引用上次的发送回执，继续使用逻辑 conversation，并开启新 provider thread。
- 群许可撤销会撤回上下文 grant，关停相关受管 enrollment。发送前检查原连接和当前群授权。有效发送意图先于 SDK 请求落库，SDK 返回的 message ID 确认后才可用于引用。发送结果不明时保留不确定状态。重复事件不重新执行或补发。

默认插件和现有私聊试验流程无须加载此配置。普通构建将独立接线模块随包输出，默认 Orca 入口无需加载 SQLite。此次接线接纳文本和 `/to`，引用使用父消息身份做路由，模型仍通过受众范围内的 MCP 读取上下文。群控制命令、群媒体、交互选人卡和不确定结果的人工对账入口需要后续接入。

## 离线证据

使用实际插件启动入口、飞书 SDK 的模拟 WS 与 REST 边界、实际 SQLite 账本、MCP HTTP 服务和受管 Codex stdio adapter。合成 app-server 子进程执行协议，未使用真实登录位、飞书应用或业务消息。场景覆盖普通群消息、单次点名、已确认输出的引用、冲突和未知引用、重复事件、非 owner 和机器人消息、范围外群、私聊双向隔离、关闭与重新启用、撤销群授权。模拟 REST 缺失回执时，测试核实发送前有持久意图，重投事件后仍只发起一次请求。测试关停插件并核实子进程退出回执。

```sh
timeout -k 5s 45s node --test test/group-routing-entry.test.mjs
```

构建产物可使用同一测试驱动，先将 `CINGCING_BUILD_DIR` 指向新的临时目录，再用 `CINGCING_GROUP_TEST_ENTRY=<目录>/main.mjs` 运行入口测试。

最终验证通过 870 项范围回归，覆盖群路由、飞书入站、Runtime、插件、受管执行、outbox 和私聊迁移 preflight。临时构建及其入口测试通过，`npm run check` 通过。首次全量并行运行达到 180 秒截止，也暴露了私聊迁移对精确 SQLite schema 的要求。群选择表已改为仅在专用群账本上创建，迁移回归重新通过。全量结果仍未核实。

## 限定群现场验收

以下由负责人统一安排。当前离线入口仅接受 fixture profile。现场前需要把群授权快照、当前飞书连接与发送端、具备现场许可的受管 provider 和独立会话服务组合到正式宿主入口，核对版本、真实账号许可和关停回执。现有私聊 owner 试验批准与登录槽保持在其原范围内。

1. 使用明确启用的单项目测试群和单个应用，确认实际 app、owner 与 bot open ID，以及群授权和应用事件权限。先验证实际 @ 入站，再确认该应用获准接收不带 @ 的消息后验证默认负责人。
2. 由测试 owner 各发送一条普通消息与定向消息。用飞书客户端回复子 Agent 带署名的真实输出，核对真实 `parent_id`、发送回执、原逻辑 Agent 和同群 conversation。回复同一输出并指定另一个 Agent，确认群里显示冲突，两端 provider 都没有提交。再发普通消息核对群默认值。
3. 在群与私聊分别使用无敏感内容的标识，检查实际 provider thread、MCP 读取范围和送达目标。使用测试群的重复推送与连接重建观察一次入账、一次发出和旧回执路由。完成后撤销群授权，核对形同原消息的后续投递与群 token 均被拒绝，并核实受管子进程退出。

## B 的接入依赖

| B 需要补齐 | 本次已有的接入点 |
| --- | --- |
| 每项目挂载多个真实飞书 endpoint。分别验证 app 的 owner open ID、bot open ID、授权和连接代次。使用真实 @ 解析到稳定 Agent ID。 | 纯路由器已接受 app-scoped `mentionIds` 与 endpoint 到 Agent 的映射。A 接线目前提供一个 app，endpoint 的 `agentId` 为空。 |
| 在 adapter 传递经过校验的租户与观察 endpoint。鉴权后在事务内合并 `(tenant, chatId, messageId)`，单独保留每个 endpoint 的观察身份。明确同一消息在不同应用下的观察足以确定哪个原生 @，并排除应用发言。 | A 从飞书 user 事件处理单 app 重复投递。现有唯一键是 SQLite 中的 `(project, channel, source_key)`，其中 `source_key` 为飞书 message ID。 |
| 跨 endpoint 查找和验证旧 A 的发送回执。识别同租户、同项目群的原有 conversation 与 turn。保留原 endpoint ID 和权限检查。 | A 使用 `managed_deliveries.external_message_id`、发送目标、outbox 与 conversation 联表。现行查找以观察 app 作 endpoint 键，B 必须显式接通跨 app 的旧映射。 |
| 将发送端从观察连接拆为按逻辑 Agent 固定的出站 endpoint。每轮持久化实际使用的 endpoint、授权版本和出站目标。切换 app 前排空或冻结未定任务，由旧 endpoint 对账其发出状态。 | A 已使用同一套 dispatch、turn 和 outbox，连续转发只使用当前绑定的单 app。 |
| 建立可受控变更与撤销的多端授权，加入版本化选择卡和真实 provider 生命周期。把 A 接线迁入正式 owner 持有的独立服务和发送授权链。 | A 的群绑定是可信宿主静态配置。当前群 Agent 以专用账本和新只读 thread 验收。纯路由规则、稳定 Agent ID 和已发送回执可继续使用。 |
