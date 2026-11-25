# R5 第一轮在登录前停止

## 现场记录

从 R5 站点清单核对到同一物理 SQLite 文件，以 immutable、只读方式读取原 dispatch 的状态投影。读取前后核对了文件身份、大小和修改时间，未见 WAL 或未完成的回滚日志。原 dispatch 摘要前缀为 `04c7a7d6580eb7f0`。其任务为 queued，dispatch 的 session 和 launch 关联均为空。沿同一 enrollment 有一条 stopped launch 及停止回执，probe、app-server 各有退出回执。登录意图为 0，managed turn 为 0。

生产记录没有保存第一条失败的 RPC 帧、原生退出状态或具体配置值。当前 executor 在尚未取得 handle 时会把多种未分类错误映射为 `store_unavailable`。单凭这个值无法断言数据库写入失败。 [Executor](../../../src/managed-conversation-executor.mjs)

## 本地同路径复现

部署来源是 `9a3c0a0`。从 R5 候选目录复制的 Context worker 与发布清单 SHA-256 一致，为 `d94509529af9c064d8084b8659c0efae5a1b0dad778f063434588b976b9fbc0f`。原 A2、独立 Context fork、JS controller 和本地 SQLite 使用新建 fixture，子进程来自项目持久只读挂载的实际 arm64 可执行文件 `2a46804752d7722bb3f1b321e77ea36b6f2abfc71e490e457e995854cccce62f`。设备认证写入在测试管道边界被拦截，原输入未进入 fixture。

| 阶段 | 未修改的 R5 与因果对照 |
|---|---|
| 启动 | 观察到独立程序的 `--version` 和固定 `--listen stdio:// --strict-config`。使用原 Cingcing 生成的私有 HOME、cwd、存储目录、四项禁用 feature 及 Context MCP 配置。initialize 成功。 |
| 首个拒绝 | initialized 后发出 config/read。原生随后发送无请求 ID 的 `remoteControl/status/changed`，status 为 disabled，environmentId 为 null。通知根部带官方 `emittedAtMs`，R5 的根字段白名单在进入通知处理器之前抛错，stdio 标成 `invalid_protocol`。在只认识时间戳的对照中，这条没有 threadId 的状态通知仍被拒绝。 |
| 读取策略 | 仅接受上述精确 disabled 通知后，真实 config/read 和 configRequirements/read 都有回包。唯一 Context MCP 服务器返回 `environment_id="local"`，配置返回内建的 `https://chatgpt.com/backend-api/`，其配置来源表里没有覆盖键。R5 的服务器键白名单、任意非空 ChatGPT base URL 拒绝分别挡住了这两个值。唯一非空 requirements 项为 `allowedLoginMethods=["chatgpt"]`。 |
| 登录边界 | 未修改 bundle 的本地账本复现 store_unavailable、两份退出回执和 0 登录意图。补修后用同一构建脚本生成的独立 worker，在合成 SQLite 中记录 INSERT 尝试和成功提交 1 行。随后测试在 account/login/start 触及实际 stdin 之前截住写入；真实登录帧、挑战和 turn 均为 0。这个刻意中止同样能产生 store_unavailable，但账本为 1，展示了该错误码的歧义。 |

补修只在已测量的受限 profile 上解析时间戳、精确 disabled 状态、local MCP 环境和无来源覆盖的默认 URL。响应上的时间戳、非法时间戳、额外根字段、活动远控、不同环境、不同 URL 或带显式来源的默认 URL 均在本地反例中于登录意图前遭拒。原有预算事务、真实 challenge 等待和模型提交逻辑沿用原实现。 [原生通知定义](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/app-server-protocol/src/protocol/common.rs#L2183) · [固定上游默认地址](https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/model-provider/src/chatgpt_base_url.rs#L6)

## 原请求与重试边界

原输入匹配时 Main 已消费第一轮 marker，只有原发送返回 sent 才生成第二轮 marker。没有完成的 turn 或 outbox 时，面板读到 awaiting_receipt，不能据此推断仍有模型回合在运行。重复 source 返回原 admission，executor 只给非重复 admission 排队；reconcile 只核对原 handle 或已绑定的 turn，本案没有可核对的原 handle/turn。修复协议处理不会恢复这条已停止的请求。 [Main](../../../src/main.mjs) · [原路由](../../../src/managed-runtime-route.mjs) · [Executor](../../../src/managed-conversation-executor.mjs)

**本次可交付的是修复，现有 R5 没有安全的原请求重试入口。** 不应重发飞书输入、清除 marker、删除账本行、手动写回第二轮或把 store_unavailable 当作重试许可。若另行实现原请求恢复，必须由负责人核实原授权、Owner、源关联和期限仍然有效，在原唯一 dispatch 上以原子方式领取一次恢复资格，并复核全部旧进程已退出、登录意图为零、没有提交意图、在途或未知结果。重启后缺少原关联、过期或任何提交不确定时维持封锁。本次没有操作生产服务、启动真实登录、提交真实模型或发送飞书消息。

定向复跑需已挂载受审只读文件，在含项目依赖的工作区运行：

```sh
node --test --test-concurrency=1 --test-name-pattern='real binary admits the login intent|restricted prelogin refuses' test/context-worker-interactive-auth.test.mjs
```

最终七个相关测试文件串行通过 **426/426**，零跳过。其中真实只读制品的八个认证前定向用例全部执行。正式构建脚本生成的本地 Context worker SHA-256 为 `54b154e0aeba4c083c3b0f0650fb7cd63938bd01bc882fc62b3293029386d335`，在同一合成场景中测到一次已提交的登录意图，登录帧在写出前被截住。 [最终串行日志](/private/tmp/cingcing-612d31c2.6fGcvskp/final-serial.log) · [打包 worker 的边界记录](/private/tmp/cingcing-612d31c2.6fGcvskp/final-bundle-trace.jsonl)

复现脚本、脱敏现场投影、逐阶段日志和打包结果保存在本次 [本地证据目录](/private/tmp/cingcing-612d31c2.6fGcvskp)。曾有两项额外的 fixture 故障：临时测试手工构造的 bundle 缺正式构建 banner，改用独立源码副本与真实 node_modules 后正式构建通过；一个已有 wire 单测的 fakeState 缺少原 assertNewThread 回调而等待清理，补上精确线程断言后通过。这两项均未用作现场根因证据。
