# 负责人后继试验联合验收

**负责人第一步操作**　如果当前 R5 仍显示第一轮 `awaiting_receipt`，先在 Cingcing 面板点击「查看本轮输入或登录码」，再点击「结束试运行」，确认原请求正常结束。已结束时直接核对原记录。联合测试实测，直接卸载可能留下 Core 路由为 enabled，即使 SQLite 已有进程退出回执也不能准备后继。前序输入保持封存。

新入口需要另行完成站点复核、配对回退包检查和真实写入者交接。交接后，在同一项目选择「准备后继试验指令」。负责人从已登录的本机飞书，在原负责人私聊发送面板刚给出的限时指令，换行写入**新的第一轮正文**。第一份飞书发送回执确认后，在面板领取第二轮新前缀，再用另一条新私聊消息提交第二轮。过期、回执未知或面板无法对账时保留原记录。 [后继入口与回退要求](2026-11-26-owner-successor-trial.md)

## 范围

从主线 `7711211` 开始，验收了后继实现 `26755fb`、账本面板修正 `0cff34d` 和最终产品代码 `5f65dde`。主线 `57741ea` 的产品文件与最终产品相同。本地打包的 Context worker SHA-256 为 `f3389544ddeddf732632756e05a73aa533a6554d094c66c38a555c83d1b92a81`。测试经过真实 Main、隔离 WS 回调、实际 fork 和同一个物理 SQLite 文件，包括关闭及重开。原生进程使用已挂载的受限 v5，SHA-256 为 `2a46804752d7722bb3f1b321e77ea36b6f2abfc71e490e457e995854cccce62f`。

原生进程在禁网沙箱里执行版本探测、初始化、config/read 和 configRequirements/read。首次 account/login/start 在实际 stdin 写出前切换到本地替身；登录、账户、inventory、线程和模型响应来自替身，后续配置查询仍由同一原生进程处理。替身在每次提交边界从原 SQLite 读出已提交的登录意图或 turn submission。飞书入站走隔离 Worker，外发由本地 SDK 替身返回独立消息 ID。表中的发送回执是实际 sender 写进临时账本的测试回执。另用同一挂载文件运行了独立的 loopback HTTP 与 WS 验收，两种传输分别在同一原生线程完成两轮及两种 MCP 调用，WS 四帧没有回落到 HTTP。这项单独验证覆盖原生模型传输。真实账户登录、真实模型提交、飞书发送和线上写入均为零。

## 原账本的四个检查点

| 负责人面板检查点 | 登录意图 | 已提交 | 已接纳 | 终态回执 | 已确认飞书发送 |
|---|---:|---:|---:|---:|---:|
| 原输入认证前停止 | 0 | 0 | 0 | 0 | 0 |
| 新第一轮已完成，扣留其 SDK 回执 | 1 | 1 | 1 | 1 | 0 |
| 新第二轮已提交，扣留其模型响应 | 1 | 2 | 1 | 1 | 1 |
| 两轮发送完成，以及再次重开后 | 1 | 2 | 2 | 2 | 2 |

- 原 dispatch、task、message、目标、停止与退出回执、旧 enrollment 生命周期及 Core 原路由均按原记录核对。前序 ID 和 sourceKey 由面板单列，模型输入列表只列两条新输入。旧来源、错误发送者和复用旧 eventId 均未取得新的执行资格。
- 并发到达的两个入站事件使用相同新 messageId。只产生一条开立操作、一个新 dispatch 和一个登录意图。第一份外发仍在 sending 时面板没有第二轮前缀。两轮共享同一新 provider session；两条新 source、提交、provider turn、接纳、终态、outbox 和飞书外部消息回执分别与各自原行关联。
- 已消费标记的额外消息没有形成第三次提交。单独丢弃登录或 turn 响应时，原用量在重开后仍被计入，两种情况均拒绝再开后继。另在已完成临时库的私有备份上验证，任一 enrollment 的已有登录意图会阻止第二次登录，一个既有提交加一个未知提交会阻止第三次提交。
- 临时阻断后继 operation 的只读关联查询时，面板 ledger 和 successor 均返回 unknown；两次已提交记录原样保留。恢复读取后重新获得相同两份回执。结束后，两次 launch 都有停止回执，四个进程均有退出回执，私有 HOME 已删除，workspace reservation 为零。
- 首版 `26755fb` 的面板只读取旧 enrollment，曾在同库已有两份后继回执时显示 observed 0/0。最终版通过上述中间状态和重启检查。最终产品一次邻近回归在临时 Owner 绑定阶段报 owner_busy；该用例独立复跑通过，随后完整串行复跑 **133/133**。该失败发生在路由测试逻辑之前。

## 复跑

工作区应有项目依赖，受审 v5 镜像应已只读挂载。以下命令针对临时构建包和临时数据库。最终打包联合组 **9/9**、邻近存储、路由、前序和回退组 **133/133** 均无跳过。

```sh
export CINGCING_BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cingcing-successor-acceptance.XXXXXXXX")"
npm run build
node --import ./test/fixtures/packaged-context-fork.mjs --test --test-concurrency=1 \
  --test-name-pattern='^two fresh successor DMs|^native provider reply loss blocks a successor|^a settled native prelogin failure|^native v5 prelogin and the device-login stand-in|^owner panel observes the original native thread with disconnected PTY: (prelogin-stop|prelogin-unload|prelogin-successor|fresh)$' \
  test/prompt-integration.test.mjs
node --test --test-concurrency=1 test/managed-executor-store.test.mjs test/managed-runtime-route.test.mjs \
  test/managed-migration-preflight.test.mjs test/owner-pilot-atomic-predecessor.test.mjs test/owner-pilot-release-egress.test.mjs
```

[初版面板假零反例](/private/tmp/cingcing-e7da35c2.f3ACeaGG/operator-ledger.log) · [最终打包验收与各阶段读数](/private/tmp/cingcing-e7da35c2.f3ACeaGG/release-acceptance.log) · [邻近测试](/private/tmp/cingcing-e7da35c2.f3ACeaGG/final-adjacent-confirmation.log) · [真实 v5 的独立 HTTP 对照](/private/tmp/cingcing-e7da35c2.f3ACeaGG/native-loopback/http/result.json) · [WS 四帧回放](/private/tmp/cingcing-e7da35c2.f3ACeaGG/native-loopback/ws/replay.json)
