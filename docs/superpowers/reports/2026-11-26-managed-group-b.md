# 群聊 B 模拟集成验收

B 沿用 A 的群账本、Agent ID、conversation 和外部消息 ID。启用 B 时给同一群配置固定的 `tenantKey` 和 `endpoints`。保留 A 的项目、应用、owner、bot、群和默认 Agent 绑定，用于校验项目授权以及查找 A 已确认的发送回执。

每个 B Agent 对应一个独立应用连接。配置记录应用的 owner open ID、bot open ID、逻辑 Agent、可选的绑定版本以及其他观察应用看到的 bot open ID。应用凭证由宿主按 `group-app:<appId>` 提供。连接用 REST 返回的 bot 身份校验配置，入站还检查事件头的应用、租户、连接代次和该应用的 owner open ID。默认要求 @ 观察应用。只有明确配置 `requireMention: false` 的端点才允许无 @ 入站。

同一租户和群对应账本中唯一的渠道。来自两个应用的事件按同一个外部消息 ID 进入这条渠道，合法端点各留一条观察记录。只有一份消息能进入原有的事务性消息、任务和派发账本。缺失 @ 身份的副本可留下观察记录，等待具备完整身份的副本。机器人发言不会启动回合。群内普通消息仍交给默认 Agent，回复旧 A 或其他 B 端点已确认的消息会找到原 Agent，并按该 Agent 当前绑定的 B 应用发送。未确认的旧发送保留原归属，B 不重发。

## 模拟证据

[入口测试](../../../test/group-routing-entry.test.mjs) 先通过 A 的模拟发送写入本地账本，再用同一 SQLite 文件启动 B。测试经过飞书 SDK 的模拟 WS 与 REST、实际插件入口、SQLite、MCP 服务及模拟 Codex 子进程。它核对了应用和租户不符、其他应用的 owner、机器人发送、重连前失效的回调、缺少 @ 身份的副本、两个端点的并发观察、重启后去重、原 A conversation、跨 B 端点回复、点名冲突和撤权。出站断言核对实际使用的模拟应用、owner 和绑定版本。

相关范围回归通过 829 项。包括最终入口和飞书 WS 的串行回归通过 311 项。独立临时构建的入口测试通过，`npm run check` 通过。全量并行测试在 180 秒截止时显示 2366 项通过、2 项失败、17 项取消。两项失败为 Codex 认证取消时的临时目录和凭证测试的 owner 锁，逐项重跑均通过。全量仍未核实。

## 离线复跑

在仓库根目录使用 Node.js 22 或更高版本。首次运行先执行 `npm ci`。

```sh
node --test test/group-routing-entry.test.mjs
node --test --test-concurrency=1 test/{group-routing,group-routing-entry,feishu-inbound,feishu,feishu-rest,feishu-ws-host,feishu-ws-worker,managed-outbound-sender,managed-migration-preflight}.test.mjs
npm run check

group_build_dir=$(mktemp -d)
CINGCING_BUILD_DIR="$group_build_dir" npm run build
CINGCING_GROUP_TEST_ENTRY="$group_build_dir/main.mjs" node --test test/group-routing-entry.test.mjs
```

## 正式接入点

- 宿主在 `activatePlugin` 提供经批准的 `groupRouting.groups` 和 `groupRouting.profile`，并通过 `group-app:<appId>` 提供凭证。恢复阶段打开独立的 B 应用连接。正式宿主需接入其应用授权和撤销流程。[宿主启动](../../../src/main.mjs#L506) · [连接启动](../../../src/main.mjs#L1228)
- 飞书连接检查实际 bot 身份、入站应用和租户及连接代次。用测试群捕获的事件确认真实 `mentions` 和 `parent_id` 的字段形态。[飞书连接](../../../src/feishu.mjs#L144)
- 群接线负责受管 provider、目标绑定和发送前校验。现有构造显式使用 `fixture`，正式接入要换成经批准的群 provider 和运行授权，继续按原目标落发送回执。[群执行入口](../../../src/managed-group-routing.mjs#L252) · [派单和出站](../../../src/managed-group-routing.mjs#L570)
- 专用群账本保存租户和群绑定、端点观察及原发送映射。旧 A 的真实引用验收需要同群的已确认发送回执和原 conversation。[群账本](../../../src/conversation-store.mjs#L317)

## 负责人需协调的现场条件

1. 确定获准的独立测试群及同一租户的应用，确认 owner 在每个应用中的 open ID、REST 返回的各 bot open ID、接收和发送权限，以及已有 A 回执所属的应用。当前独立入口只接受 fixture provider，现场使用模型前还需确定获准的受管 provider 与宿主入口。
2. 由测试 owner 实际发送单个 @、双 @ 和普通消息。核对每个应用收到的 `app_id`、`tenant_key`、`message_id`、`mentions` 与占位符。只有许可无需 @ 的群事件后，才验收普通消息。使用无敏感内容的标识核对两个 endpoint 的观察身份、单次派发和实际发送者。
3. 由测试 owner 回复同一群里的旧 A 结果，再回复 B 结果，并核对真实 `parent_id`、原逻辑 Agent 与 conversation。通过指定不同 Agent 验证冲突提示。测试结束后撤销临时授权和群绑定，并核对连接和 provider 的关停结果。

当前项目尚未绑定测试群，B 应用身份、旧 A 真实发送回执及正式群 provider 均待提供。真实群的权限、事件、旧回执路由、送达和撤权由负责人统一验收。此次交付未创建群或应用，也未发送业务消息。
