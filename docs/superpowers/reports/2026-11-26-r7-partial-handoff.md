# R7 部分项目离线时的交接演练

本次基于 5af8c1a，仅在临时目录构建和运行发布工具。生产 R7 继续运行。16:56 负责人记录为目标第 27 代已有真实外发回执、全局 3/9 connected。本次另一次只读采样为 4/9，目标 connected。新包准备时应从当时的 Core 按项目 ID 取样。

**发布窗口尚未开放。** 负责人侧已将原 PID 的签名与已审 0.171.0 原件匹配，但旧映像路径已删除，磁盘 0.172.0 为另一 inode。当前观察器在 `before/OWNER_ACCOUNT_PROCESS_CHANGED` 拒绝。正式发布与设备认证要等负责人合入最终认证时钟及观察器，在原持久对话上正常恢复已审映像，并通过完整只读账户见证。保留受限程序的独立原生工件核验。本文演练覆盖连接和交接，不提供账户放行凭据。

## 每个入口负责什么

| 环节 | 连接检查 | 数据及写者检查 |
|---|---|---|
| 准备包 | 记录活动项目 ID 和当时 connected 的 ID。目标及其他项目可以正在重连。 | 钉住 R7 原包清单、宿主、Main/Context、端口、两库写句柄、实际库 inode、已结凭证 journal、原决定和项目绑定。 |
| 结束原 R7 | 原包的九项目检查用于启动及准备后继。结束入口会关闭路由、排空已安装发送并等待结束回执。 | `ended` 后由 verify 再核对 Core 两条 closed 路由、原 source、撤销记录、一次已用登录、零提交、停止回执及已释放的 reservation。 |
| 停机前 verify | 保留原活动名单、running/complete、目标及准备阶段已在线项目。每次成功核对时将当次在线 ID 追加到发布目录的 prestop-connections.jsonl，后续核对与新包都保护这些项目。新上线的项目不能代替掉线的项目。 | 复核宿主/原进程、同一物理库、无额外写句柄和 sidecar、源码所钉原生程序和原批准。该步骤只向新发布目录写观察记录。 |
| 旧包封存和新包启动 | 封存时计入旧 Core 最终仍在线的项目。新包可先启动普通服务并恢复各连接。 | 旧插件卸载及根目录退役、真实 PID 退出、端口释放、worker.lock 与数据库写句柄释放后，发布工具取得写者互斥和独占 SQLite 事务。它校验旧封存，并备份和比较 Core、SQLite 和 credential journal 的完整字节。在原路径以原库启动；候选 attempt 只写一次。 |
| 记录候选与授权 | 先持久记录新 writer PID，再检查完整名单、worker、目标及所有受保护连接；面板试运行入口重新检查。旧时已掉线且在准备、核对、封存时均未恢复的非目标项目可继续重连。 | 记录真实进程关系和物理库身份。原 Feishu 回调、项目绑定、账户与工作区见证、原授权、登录意图和模型提交预算继续独立生效。 |
| 回退与对账 | 部分离线允许执行 seal-rollback 并加载普通服务。reconcile 先核对原账本，再核对目标及受保护项目，包括候选最后仍在线的项目。缺失的连接 ID 会使它以非零状态退出。 | 回退读取当前原库。已启动候选必须有 writer 回执并已退出，待结算发送、未退子进程、凭证或写者所有权问题按原交接流程处理。 |

`connected` 反映 Core 的传输状态。所有项目共享一个 Main/Context，切换会中断旧 WS，恢复时各项目重新连接。以上检查可以发现已知在线项目退化、阻止登录和进一步提交；无法证明每个项目切换期间的端到端消息可用性。

## 私有副本复跑

从仓库根目录运行。演练读取原包和站点绑定的数据，为副本重建物理身份，模拟宿主、PID/端口观察和三条连接，所有生命周期修改、封存、构建及对账均在临时目录完成。它没有加载生成的插件。每条发布命令有 45 秒截止，超时回收该命令的进程组。

```sh
P=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r7
timeout -k 5 170 python3 scripts/fixtures/verify-r7-partial-handoff.py "$P" --unstarted
timeout -k 5 170 python3 scripts/fixtures/verify-r7-partial-handoff.py "$P"
timeout -k 4 100 node --test --test-concurrency=1 test/owner-pilot-{atomic-predecessor,recovery,release-egress,v6-fallback}.test.mjs scripts/fixtures/verify-owner-pilot-atomic-cutover.mjs
```

候选未启动和已记录 writer 的两个分支均通过。3/9 时准备和已结清后的 verify 成功；同计数下替换一个原在线项目被拒。第四个项目在 verify 时恢复、在最终封存前掉线，候选须等该项目恢复。故意保留旧锁时 seal-rollback 拒绝。候选之后再次退化仍可回退；在普通回退缺少受保护项目时 reconcile 拒绝，恢复到指定的 4/9 后成功，原物理库及来源记录核对通过。另有 13 项本地测试通过。

## 负责人定版后的执行顺序

1. 在已集成源码的干净工作区，为 `R` 选择现有发布归档下的新绝对路径。运行 `node scripts/stage-owner-pilot.mjs prepare-after-r7 "$R"` 和 `node scripts/stage-owner-pilot.mjs verify-packages "$R"`。上述私有副本演练可先在最终源码复跑。通过目标原持久对话的账户见证后，再安排正式窗口。
2. 通过 R7 原面板结束试运行并取得回执，运行 `node scripts/stage-owner-pilot.mjs verify "$R"`。连接、原批准、物理库、进程或回执检查失败时，保留运行中的 R7，在解决所报原因后复核。某项目恢复后请在停机前再次 verify，以便记录其 ID。
3. 按既有原子交接命令卸载并核对原 writer 退出，把旧候选归档到 R7 自己的 retired-pilot-root，原路径仅留 CLI 桥。执行 `node scripts/stage-owner-pilot.mjs seal-rollback "$P"`，再执行 `node scripts/stage-owner-pilot.mjs seal "$R" --stable-administrator-inputs --no-independent-config-server`。两项管理员条件须由负责人在窗口核实。已获准的正式 load 后运行 `node scripts/stage-owner-pilot.mjs record-candidate "$R"`。[卸载、归档与加载命令](2026-11-25-r6-atomic-handoff.md)
4. 启动时若连接退化，保留已写入的 candidate-writer.json，等待现有连接恢复后复跑 record-candidate。恢复困难时按该 writer 的回执结束工作、卸载、退役根目录并核对退出，执行 `node scripts/stage-owner-pilot.mjs seal-rollback "$R"`，加载配对的 `"$R/rollback"` 后运行 `node scripts/stage-owner-pilot.mjs reconcile "$R"`。只有账本和连接两部分都通过才报告恢复。若首次候选启动从未发生，使用该分支的无 attempt/writer 检查；若只能回到已封存 R7 的普通包，用 R7 自己的 reconcile 对账，并另行对照新发布目录已记录的目标及在线名单。启用 R7 普通回退后应重新评估候选的前任绑定。[回退分支与命令](2026-11-25-r6-atomic-handoff.md)
