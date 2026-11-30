# 换绑后检查节奏恢复（旧 blocked 调度 followup 不再停摆新绑定检查）

派工 `task_e8526a253b99` / `ctx_163ef3d3fb4a`（2026-11-30）。按旧版自动汇报验收报告 `/tmp/cingcing-old-report-acceptance/report.md` §6 R-1（Z1 事实）的后续修复。**不触 e6abd17 发布**：本分支 `shuli/followup-cadence-recovery` 自 f0f187d 分叉，未合并、未推送、未部署；仅合成夹具；未访问生产。

## 0. 结论

- **修复 = `followUpBlocked` 的严格限定判定**（`src/runtime.mjs`，commit `f47cd71`，+23/−1）：一个 blocked 行不再阻塞唤醒，仅当三项全部可证实——
  1. **调度器来源**：`kind === "followup"` ∧ `target === undefined` ∧ 无 `reportDueAt`（调度器检查唤醒形状，与 flush 守卫 `:5372` 相同的三个词项）；
  2. **未提交**：`status === "blocked"`（发送前被拒；`uncertain` = 提交结果不明，永不豁免；queued/sending 仍由 flush 守卫域负责，本判定不碰）；
  3. **归属旧绑定**：`Number.isFinite(p.bindingChangedAt)` ∧ `createdAt < p.bindingChangedAt`（**严格早于**；相同毫秒与无法证实者保守）。
- 行本身零改动：保留原始 blocked 证据（状态、error 正文、createdAt 逐字节不动），不重放（blocked 行不被 flush 选取）。**显式汇报唤醒在数学上不受影响**：report=true 本就忽略非调度 followup，判定的豁免集与 report=true 的计数集不相交（G4/G8/G10 行为钉 + 结构论证）。
- **不得放松的每个方向都有绿钉（两版都绿）**：相同毫秒（G1）、换绑后产生的行（G2）、uncertain（G3）、显式调度 reportDueAt（G4/G10）、不转交的普通用户忙碌阻塞行（G5，`requestId` 形状——注意 blocked message 带发送前证明会被换绑转交 = C1/C4 既有正确行为，不能当残留钉）、无 bindingChangedAt（G6）、托管围栏且只挡被点名项目（G7）、显式汇报唤醒（G8）、带 target 无 reportDueAt（G9）。

## 1. 提交链（自冻结 f0f187d）

| commit | 内容 |
|---|---|
| `2fa9e9c` | 红先行测试 `test/followup-cadence-recovery.test.mjs`（R1–R3 在本树上红于「真实 tick 写出恰一条新 nudge」实际 0 = Z1 停摆复现） |
| `f47cd71` | 修复本体（仅 `src/runtime.mjs` followUpBlocked 一处） |
| `2d63dbf` | 钉强化：每个过度放松方向有隔离杀手（G3/G5/G9 满足其余词项、G5 换不转交形状、G4 无 target 调度行、G10 新增） |

最终套件 13 项 = **13/13/0/0**（修复树）；**pre-fix 对照（`ACC_ROOT=/tmp/cadence-prefix-tree`，f0f187d src 导出）= 10 通过 / 3 失败，红恰为 R1–R3**，G1–G10 两版全绿（无放松证据）。

## 2. 真实 tick 恢复断言（R1–R3，全绿）

面板重绑（真实 `#rebindNow` 事务写 `bindingChangedAt`）之后拨 `nextCheckAt` → 真实 `runtime.tick()`：调度器**自己**写出的检查 nudge 恰一条（createdAt = tick 时刻、无 target、无 reportDueAt、调度文本、晚于换绑）→ `tick` 末尾 flushing 恰一次提交到新句柄 t1b、正文原样、input_accepted；残留行全程零提交、逐字节不动；重复 tick 幂等（同一唤醒不重复写/提交，下一次真实唤醒各恢复恰一条）；**重启幂等**（R2：新 Store 开同一 state.json + 新 Runtime，节奏保持恢复、旧行零提交）；旁项目隔离（R3：p1/p2 各恢复各自一条、各打自己句柄、互不误唤醒、各自残留行零提交）。开场 bootstrap 在围栏/重绑前照常提交（T-L5 既有事实，断言按行 id 隔离）。

## 3. 邻接与变异

- 邻接（修复树上，串行）：`runtime.test.mjs` **394/394**（基线 394）；`core`+`binding-follow` **114/114**；`plugin`+`runtime-ws-attempt` **203/203**；新套件 **13/13**。零回归。
- 变异（`/tmp/cadence-mutations.mjs`，对提交后的测试文件运行，逐个原地应用→跑→字节恢复）：**7/7 killed，零伴随翻转**：M1 `<`→`<=`→G1；M2 丢 status 词项→G3；M3 丢 reportDueAt 词项→**G10**；M4 丢 target 词项→G9；M5 丢旧绑定对→G1+G2+G6；M6 丢 kind 词项→G5；M7 丢 createdAt 比较→G1+G2。终态 `restoredByteIdentical: true`。
  - 注：首轮 M3 判 SURVIVED 是**归因配置陈旧**（杀手列表写的是 G4；G4 中带 target 调度行仍经 report 词项挡住唤醒，M3 不可观测）——G10 加入后 M3 被隔离词项杀死，证据日志中 M3 行显示 `collateral: ["G10"]` 即该击杀。
- 夹具坑（记录）：面板重绑会提交开场 bootstrap（须按行 id 断言）；G5 的形状边界（见 §0）；`node_modules` 缺失 → symlink 到主仓（仅解析依赖，未跑 build）。

## 4. 边界与未验证项（如实的未证清单）

- **未重跑全电池**：按协调者优先级调整（`msg_4b3ec653eba2`）在最近安全检查点停止；只跑了上列邻接 5 文件 + 新套件。其余 400+ 测试文件未在本分支重跑。
- 判定只覆盖 `followUpBlocked` 的唤醒语义；残留行**仍然留在库里**（永久 blocked、证据保留）——按任务「保留原始 blocked 证据、不重放」要求；若负责人希望物理退役（cancelled），属另行裁定。
- `held.other` / 「另有 N 条因其它原因未提交」可见性计数不受影响（未单独钉——判定不触碰 follow 事务的计数路径）。
- 未验证：真机（零部署）；`reportWakeupDeferred` 路径的运行时行为变化（结构上为空操作，仅 G4/G8 行为钉）；rc/演练 CLI 未跑。
- 变异 harness 与修复前对照树均为临时产物：`/tmp/cadence-mutations.mjs`、`/tmp/cadence-prefix-tree`、日志 `/tmp/cadence-red-final.log`（9/3，旧 G 形状）、`/tmp/cadence-prefix-gpins.log`（10/3，最终形状）、`/tmp/cadence-adjacent-*.log`。
