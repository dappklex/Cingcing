# 从 R8 恢复后的 ordinary 开立下一次试验

交付基于主线 d2a6d6a，包含 c4a17a2 的受限开线程修复和 eb1c148 的原生通知处理。所有登录、入站和模型测试均使用本地 fixture。本次未准备正式发布目录、卸载插件、发飞书或使用生产登录。

## 核对到的前序

R5、R7、R8 各有一条已受理输入。三个 launch 均有停止回执，六个子进程均有退出回执。R5、R7 的历史失败码为 `store_unavailable`，R8 为 `auth_postverification_open_failed`。R8 归档里没有 owned session、模型提交或发送结果，两次登录意图分别关联 R7 和 R8。R8 退出时 Core 路由留下 enabled，SQLite 已写入 revoked。

恢复方的 verified-baseline.json 记录了 Orca 1.4.278、9/9 connected、Main 99385、Context 99419、端口 60386、SQLite inode 20003217，以及恢复后新外发的独立回执。实际前序为 `r8-restart-278/ordinary`。其主入口 SHA-256 为 `337b9a55ad131c4626f932a85632ce6aa11789e8d489d2a70f488fa2e5ac52b8`。R8 的旧 candidate 路径仅保留 CLI 桥。

原入口在已有 ownerPilotRenewal 时停止，prepare-after-r7 只识别 R7 原子包。新入口保留已有 R5、R7、R8 格式，后续每次新授权追加一项，在 SQLite 沿原不可改写的操作表关联前一 dispatch、该次独立来源和原决定。所有 enrollment 的模型提交合计限两次；未知提交也占用额度。一条新私聊授权只对应一次新的登录意图。面板核对接口返回的 successor.history 可按原 dispatch、launch、登录关联、停止与进程退出回执逐项对账。

R8 遗留的 enabled 只在已绑定恢复基线的候选上允许结清。准备指令时，新 writer 按同一物理 SQLite 核验整个历史，核对原 R8 操作 ID、原私聊来源和已有的 revoked 与进程回执，然后只将该 Core 路由置为 blocked/closed。原来源、原 R8 授权和封存原件保留。准备指令本身不消耗登录。对不明提交、缺登录关联、缺退出回执、在途 workspace 占用或另一恢复操作均拒绝。

## 负责人实际操作

1. 在包含本次提交的干净集成工作区中，设置 `G=scripts/stage-owner-pilot.mjs`，`P` 为原 owner-pilot-v5-r8 归档，`O` 为恢复后的 ordinary 根，`R` 为同一 releases 父目录内的新绝对路径。运行 `node "$G" prepare-after-r8-recovery "$R"`、`node "$G" verify-packages "$R"`、`node "$G" verify "$R"`。发布器复核恢复回执、整包清单、宿主版本与原进程、锁和库身份、同项目外发回执、原决定、九个项目及 R8 结算。任一身份与已核基线不符时，保留 ordinary，重新对账。无需重新加载旧 R8。
2. 由协调者在正式窗口卸载 `"$O"`，确认 ordinary Main/Context 退出、端口释放、旧登记和写句柄清除。将 **ordinary 原目录**归档到 `"$R/retired-prepilot-root"`，原路径仅保留同一份 cli.mjs 桥。按已核实的管理员条件运行 `node "$G" seal "$R" --stable-administrator-inputs --no-independent-config-server`，从原库加载配对的 `"$R/candidate"` 并运行 `node "$G" record-candidate "$R"`。R8 的 retired-pilot-root 和 postpilot-backup 留在原归档。
3. 在同项目面板点「准备后继试验指令」。**本人**在原飞书私聊发一条新消息，第一行照贴「授权再登录一次 同账户同工作区」指令，第二行写新的第一轮正文。本人在设备上完成这一次认证。第一份发送回执确认后，再用面板新前缀发第二条。只有这两条受理后的模型输入才会发起业务提交；包核查、恢复路由结清和查看指令均不提交模型。
4. 若需回退，已启动的候选先保留真实 writer 记录并结束试验、排空和卸载。确认退出及锁释放后，把新 candidate 原根归档到 `"$R/retired-pilot-root"`、原路径保留 CLI 桥，运行 `node "$G" seal-rollback "$R"`，再加载 `"$R/rollback"`、运行 `node "$G" reconcile "$R"`。未启动分支要求没有 candidate attempt/writer。使用当前原物理库。登录、提交、已发送及 uncertain 回执均保留；重启不会重演用户授权或发送。

## 可复跑的验收

```sh
P=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r8
timeout -k 5 120 python3 scripts/fixtures/verify-r7-partial-handoff.py "$P" --review-pair
timeout -k 5 120 python3 scripts/fixtures/verify-r7-partial-handoff.py "$P" --unstarted
timeout -k 5 120 python3 scripts/fixtures/verify-r7-partial-handoff.py "$P"
timeout -k 5 95 node --test --test-name-pattern='renew-(after|repeat)-open' test/prompt-integration.test.mjs
```

配对核查使用真实 R8 库存、原 postpilot-backup 和恢复方封存回执。生成的两份入口都通过清单核对，并拒绝独立 Node loader。两条交接演练只在临时目录运行，用 fixture 的路径、PID、inode 和宿主观察代替在线进程，执行实际发布命令。候选未启动/已启动回退、掉线拒绝与恢复后对账均通过。合成 R8 入站验证覆盖第三次登录、两次共享提交、两份独立发送回执和重启，亦验证了新一代开线程再次失败后可继续按前一 dispatch 准备新授权。另有存储、迁移、退出与恢复测试 104/104 通过。

旧 R5→R6 两条演练在本机升级后的 1.4.278 上按原 1.4.267 宿主签名检查拒绝。此次单独为已核的恢复基线绑定 1.4.278 的固定工件，新路径的正反例已在副本验证。
