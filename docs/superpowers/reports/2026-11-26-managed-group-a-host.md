# 群聊 A 正式宿主接线与离线验收

## 当前现场

只读检查正式 Core 的绑定元数据时，9 个活动项目中 4 个显示已连接。所有项目的 `allowedChatIds` 为空，当前也没有 `managedGroupAudiences`。已有项目应用和 owner 身份绑定，原 R7 的私聊授权及账本有历史记录。它们没有授予某个群的 provider 使用权。群聊消息权限和测试群成员资格未从本机证据确认。注册器请求 @ 群消息权限的代码只能说明申请项，不能证明现有应用已获该权限。此次未调用飞书控制台、宿主秘密库或现网模型服务。

## 正式入口与授权

- 正式发布准备增加可选的 `--managed-group-proposal <绝对路径>`。它把提案编进候选包的站点配置，并在准备时核对项目、应用、owner 和现有群 allowlist。候选的安装、前序 writer 和站点核对沿用原正式入口。
- 提案包含 `groups` 和 `accountWitness`。群字段沿用 A 的 `projectId`、`chatId`、`appId`、`ownerId`、`botOpenId`、`mainAgentId`、可选 `requireMention` 及 `agents`。每项 Agent 使用绑定中的稳定 `agentId`、真实工作目录 `workspacePath` 和显示 `label`。账户凭据由设备流程取得。提案的账户见证包含 `userIdSha256`、`workspaceId`、`backendOrigin` 和 `planType`。
- 选定群默认等待面板确认。项目详情独立显示群、应用、机器人、发起人、账户见证、Agent 与工作目录。批准绑定到当前提案指纹，同时核对已发布的原飞书连接代次、当前应用凭据、bot open ID、群允许项和项目工作目录。默认需要 @。候选启动后，该群的入站受群专用路由约束，等待批准时不会进入旧桌面会话。
- 第一条已授权的群文本为目标 Agent 启动受限 Codex。复用已审查的限制参数、二进制测量、登录前配置和工具核对、设备挑战、账户回执相关性检查。登录意图在写入设备登录请求前保存到 `managed-groups.sqlite`。确认账户后，先记录原登录 launch 和 enrollment 的回执，再创建群 thread。设备码仅从专用宿主面板取用。群 SDK 确认在本地入账后完成，设备确认和后续发送由已跟踪的群任务继续持有。
- 当前每个已批准的群 Agent enrollment 只可记录一次登录意图，受限进程最多提交两轮。绑定工作目录参与范围核对和预留，受限进程在专用临时目录内运行，只通过群 MCP 读取当前受众。群授权撤销时，面板清除挑战，撤销 MCP grant，停止 provider，保留登录和发送账本。关停后不会自动再次发起设备登录。原 R7 的授权参数、会话、登录槽、两轮计数和私聊数据库路径维持原流程。

## 离线验证

从构建后的正式 Owner 组合入口 `createAtomicPlugin` 启动临时宿主。测试提供临时站点见证，在合成应用上运行真实的隔离飞书 Worker 和 SDK 边界，替身实现飞书 REST 及受限 app-server 外部 stdio。实际生产 adapter 走同一套测量、初始化、设备协议、群专用 SQLite、MCP、发送与回执路径。测试覆盖默认未授权、不匹配的提案指纹拒绝、明确授权、发送登录帧前的独立群登录意图、账户回执先于模型、两个同群结果、认证中途撤权及子进程退出。在两个场景中分别比较独立私聊 v6 数据库前后字节。原 A 路由入口测试继续覆盖引用旧发送回执、目标冲突与群私聊隔离。

```sh
timeout -k 5s 65s node --test --test-concurrency=1 test/managed-group-host.test.mjs test/group-routing-entry.test.mjs test/group-routing.test.mjs
```

群路由、存储、会话和发送范围回归 226 项通过，R7 私聊登录、续办与预算定向回归 10 项通过。常规打包、模块加载和 manifest／语法检查通过。站点见证和订阅账户响应来自测试边界，真实站点交接、远端权限、账户及设备确认由负责人安排。

## 需要负责人完成的现场操作

1. 选择已绑定的项目应用与限定测试群，确认机器人在群内，并取得应用下实际 owner 和 bot open ID。通过产品入口确认该群进入项目的允许清单。先按 @ 方式验收。只有要验证普通无 @ 消息时才核对并申请相应的群消息权限。
2. 明确选择用于群聊的订阅账户及工作区，核对账户 ID 摘要与计划。准备并审查上述提案，依原发布流程安装候选并核对 writer 和连接。
3. 查看项目详情显示的群与账户范围，完成一次面板授权。由负责人在限定群发送首条可识别测试消息，再在官方页面完成只对该群有效的设备认证。核对群账本的登录意图、账户回执、模型轮次及飞书发送回执。使用下一条消息核对同 thread 和引用路由，最后在面板撤授权并查验退出。

## 与 B 的合并边界

A 的 `startManagedGroupRouting` 保留 `profile` 的原离线接口，增加可选 `live`。A 的 `receive` 调用入口、外部消息 ID、`group:<chatId>` 和旧发送回执映射维持原样。正式授权当前限定单应用，暂不接入 B 的多 endpoint 权限。如要将离线 fixture enrollment 所在的物理群库用于正式 provider，原 enrollment 的 profile 绑定需要单独迁移，当前保留原回执且拒绝覆盖绑定。

A 和 B 分别在 `src/conversation-store.mjs` 增加群专用表，两组表需要共存，并保持私聊库的精确 schema。合并 `src/managed-group-routing.mjs` 时，保留 B 的 endpoint 和 canonical 去重逻辑，且在观察入账之前检查 A 的批准、当前绑定和应用下的 bot 身份。正式 A 保留入账即确认的逻辑，群任务继续持有认证和发送回执。B 的额外应用启动保留在其离线接线，等正式 B 单独定义每个 endpoint 的授权范围和发送所有权。
