# CONVERSATION-01 既有会话只读迁移预检

以 Root `a2e660c` 为代码基线。前置文档修订 `a37f28f` 明确历史预算夹具先通过真实 fresh 激活，再由同一 child 在临时 SQLite 写入 100/1000 条合成历史。报告实际封套与协议字节，另作固定封套对照，保留真实 ID/seq。

## 操作合同

`readManagedMigrationPreflight({ corePath, sqlitePath, scope, maxRows })` 是待 Root 审查的内部模块。输入是显式、绝对、规范路径指向的一致离线 Core JSON v1 和 SQLite v5 副本，以及一个精确的 `scope = { projectId, channelId, agentId }`。业务 channel ID 使用现有 `private:<chatId>` 或 `group:<chatId>`。调用方提供 1–4096 的行预算。工具检查副本是否在读取中变化。副本是否来自同一个停写检查点，需要独立的原备份证据。

- 每个输入文件上限 16 MiB，Core 集合合计与 v5 数据表合计分别受 `maxRows` 约束。仅打开普通文件，拒绝符号链接、同一 inode、WAL header、已存在的 journal/WAL/SHM sidecar 和可识别的截断。只读文件句柄在读取前后比对 inode、大小和纳秒时间，重读校验 SHA-256，并复核文件名和 sidecar。操作对象是由调用方隔离的副本，工具不能替代对原生产写入者或备份方式的核验。
- SQLite 使用原生只读打开、零等待、禁用扩展和只读事务。防护依赖 Node 提供的 SQLite authorizer，缺失时明确拒绝。固定 SQL 只允许指定读取函数、读取 PRAGMA 和 read transaction。先以版本和 70 个规范 schema 对象的目录指纹限定 DDL 演进范围，再用限量计数和限量投影读取 20 张 v5 数据表。完整性只返回 `ok/violations`，外键只返回 `ok/violations/unavailable`。全库物理检查受文件、schema 和行预算约束，SQL 输出和 1 MiB 序列化报告另有上限。这里没有声称 SQLite 提供按 opcode 中断或硬实时保证。
- Core 和 SQLite 通过原 scope、source key、actor、dispatch/enrollment 和 canonical ledger 列等比对。普通 journal 沿既有 `messageId ?? eventId` 规则，managed 需要 Core 原 managed 来源和 SQLite 原 dispatch。运用 release 后 epoch 加一的既有账本语义，turn/dispatch 仍对照接管时的原 epoch。保留 scope 内任务、会话、launch、turn 和发件关联；用目标摘要、原 router/outbox 身份、原 attempt/receipt 字段判别 v5 sent。缺少类型、来源、映射或回执等证据列为阻断项。对仅见旧 terminal 接收、缺少原任务终态或未能按原关系归属的旧历史按未决处理，禁止按正文或时间修补 join。
- 返回固定错误码或脱敏元数据报告。全库数据只汇出版号、完整性、外键结果和 20 张表的行数，原 ID 按精确范围返回。正文、结果、输入 JSON、配置/凭证、原路径和原 SQLite 错误不出报告。已保存的发送回执只能说明账本上的结果；报告的 `liveAuthority` 和 `externalWriter` 始终为 `unverified`。即使 `preflight: no_observed_blockers`，批准、外部 TUI 停写、旧 thread 续接、导入和接管仍属后续独立门槛。

有效 v5 但目录偏离该版本规范的副本、带 sidecar 的快照、超预算或无法证明原来源的旧数据均需要单独处置。此切片没有挂载 CLI 或 Main，没有写入、迁移、修复、补发、授权或调用 provider。Root 审查后才能决定后续用途。

## 验证

```sh
node --test --test-concurrency=1 test/managed-migration-preflight.test.mjs
node --check src/managed-migration-preflight.mjs
node --check test/managed-migration-preflight.test.mjs
git diff --check
```

Node 25.2.1。首轮 RED 为 0/7，临时 v5 fixture 已成功建立，断言指向缺少预检入口。首次接入暴露 SQLite 对无列子查询的 authorizer 元数据差异。复现确认 `SELECT 1 FROM table` 的 whole-table read 无数据库名，放行仅针对固定表的空列元数据，写入仍拒绝。另有跨 Agent turn 错链及伪 v5 约束的独立 RED。最终串行 13/13，零失败、取消或跳过；Node 发出内置 SQLite 实验性提示。

正例用仓库现有 DDL 建合成副本，验证原始 IDs/seq、Core/managed 来源、receipt 和同副本重复报告，以 SHA-256 检查两个输入未变且无 sidecar。反例覆盖旧/缺失/截断/非普通/符号链接文件、缺 ID、原来源冲突、不明提交和回执、外键、跨 scope、带 sidecar、变更中的任一副本、文件/行/输出上限及缺失 v5 约束。实际 SQLite 连接在 authorizer 安装前的 UPDATE 被只读打开拒绝。测试未构造 ConversationStore 或 ContextJournal，未加载生产数据、账号或网络依赖。
