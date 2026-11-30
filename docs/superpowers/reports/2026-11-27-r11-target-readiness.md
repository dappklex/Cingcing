# R11 项目连接、发布交接与普通回退

现场 R11-selection 的首次 writer 文件记录了启动恢复中。原发布命令的独立 record-candidate 步在北京时间 21:10:58 返回了同一 Main/Context、同一物理库、启动完成、9/9 连接。该复合命令的后续步骤退出码为 1。原始 writer 保留；产品执行使用当前发布者和受信宿主的现场证据。旧包把交接保护名单用于每次准备，临时库复用原包的校验函数后，在目标在线、总计 4/9 时重现了拒绝。

## 负责人交接步骤

1. 确认旧 R11 尚未选入。使用干净工作树，令 P 为已登记的 owner-pilot-v5-r11-selection 原目录，R 为同一私有 releases 目录下的新绝对路径。在旧 Main 仍在线时执行下列命令。原包清单、宿主、原进程和唯一 writer、SQLite、完整 9 个项目 ID、目标连接及旧 R10 结清记录均须通过。出现新选入时结束本次维护准备，保留真实选入和登录占用。

   ```sh
   node scripts/stage-owner-pilot.mjs prepare-after-r11-selection "$R"
   node scripts/stage-owner-pilot.mjs verify-packages "$R"
   node scripts/stage-owner-pilot.mjs verify "$R"
   ```

2. 紧邻停机取样并执行 verify。切换会中断该插件全部活动项目的连接，共用的 Main/Context 均须退出。维护窗口内暂停准备、选入和发送。按现有配对流程卸载旧插件，确认原监听端口、写句柄和 worker 锁释放；归档 P/candidate 至 P/retired-pilot-root，在原路径保留原 CLI 桥。依次执行以下封存，按宿主流程装入 R/candidate 后再执行 record-candidate。

   ```sh
   node scripts/stage-owner-pilot.mjs seal-rollback "$P"
   node scripts/stage-owner-pilot.mjs seal "$R" --stable-administrator-inputs --no-independent-config-server
   # 负责人加载 R/candidate 并核对宿主指纹后
   node scripts/stage-owner-pilot.mjs record-candidate "$R"
   ```

3. 首次交接逐个保护目标、准备时已在线及停机前已确认恢复的项目。每个 ID 需要实际可用、connected 的当代 transport 和对应 Core 状态；旧 connected 标签、缺项、代次冲突均保留待恢复。初始 candidate-writer.json 与随后独立的 candidate-complete.json 分别保留。若要为仍在运行的旧 P 留存当前完成回执，负责人可在原保护名单实际就绪时单独执行 record-candidate P。回执时间为实际观察时间。旧记录审计不参与产品放行。
4. 完成交接后，用户可准备本项目账户选择。日常检查同一宿主、Main/Context 进程身份、worker 锁、两份 SQLite 文件与唯一写入者、已封存的回执和完整项目名单。原 Main 仍检查目标 WS/REST、负责人私聊绑定、账户选择、前序试验与费用范围。已确认的其他项目短暂掉线不会消耗或扩大登录和模型额度。目标断线显示重连提示，前序结清不足、发布身份或名单变化、账户核验失败分别显示固定提示。成功时在本机面板显示用户核验所需的选择信息；飞书授权文本仍使用原有掩码。异常文本不会直接回显。
5. 已运行的候选在计划回退前执行 observe-before-rollback，即使目标已掉线也能核查同一候选、物理库和完整名单并保留健康项目。随后卸载新候选、等待真实退出、归档 R/candidate 并保留原 CLI 桥。在同一物理库上封存后加载本次 R/rollback，再对账。

   ```sh
   node scripts/stage-owner-pilot.mjs observe-before-rollback "$R"
   # 卸载、等待退出、归档完成后
   node scripts/stage-owner-pilot.mjs seal-rollback "$R"
   # 加载本次 R/rollback 后
   node scripts/stage-owner-pilot.mjs reconcile "$R"
   ```

回退按项目 ID 合并交接保护名单、候选完成回执上的在线集合、停机前每次同代观测的在线或未知项目，以及封存的原状态。只有普通包的实际 transport 与 Core 均证实恢复，最终 reconcile 才成功。候选从未启动时沿用交接名单；已启动而缺少停止前取样时，可以先恢复普通包服务，再逐一确认全部原项目，以覆盖最近观测后的未知区间。缺少已运行进程的可验证退出或缺少必需 writer 回执时，仍须核对原进程。所有分支保留物理库、原授权、未知提交和发送回执。候选和回退包含现场文件与目录身份，临时演练包不可搬作生产包。

## 可复跑验收

在该工作树以本机私有原发布目录运行，夹具只从 R11 归档/清单获取原包形状，并为每次运行新建合成 Core、SQLite、私聊来源和临时 journal。宿主及 writer 观测由夹具提供；Main/Context 行为通过另列的原入口测试验证。

```sh
P=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r11-selection
python3 scripts/fixtures/verify-r7-partial-handoff.py "$P"
python3 scripts/fixtures/verify-r7-partial-handoff.py "$P" --unstarted
python3 scripts/fixtures/verify-r7-partial-handoff.py "$P" --unsampled
node --test --test-concurrency=1 --test-timeout=85000 --test-name-pattern 'target-only operation prepares at four of nine|one independent login renewal' test/prompt-integration.test.mjs
node --test --test-concurrency=1 test/owner-pilot-atomic-predecessor.test.mjs test/owner-pilot-recovery.test.mjs test/owner-preparation-errors.test.mjs test/owner-codex-account-observer.test.mjs
npm run check
```

复审原样脚本 record-legacy-label.mjs 中，受保护的 d 只有 legacyReady 时收到 handoff_connections_unrecovered，磁盘无 complete。record-and-rollback.mjs 中，目标掉线时成功记录 3 个在线项目；回退缺 e、f、g、h 时收到 rollback_connections_unrecovered。record-after-fix.mjs 分别移除仅在 complete 出现的 ID、仅在停机取样出现的 ID，及将实际 transport 设为未知，三者均失败；同组全部恢复后通过。持久夹具还检查实际 CLI 非零退出、错误类别和缺失 ID。日志在原工作树 .superpowers/evidence/r11-target-ready/。本次仅离线演练，生产变更归负责人。
