# R6 备用候选与原 R5 会话

**当前操作是继续使用 R5。** 负责人已在 R5 收到 `enabled` 和第一轮 `ready`。在原 Cingcing 项目私聊中用已取得的第一轮前缀选入真实输入，认证和两轮回执继续归这次会话。R6 的生产目录只做了打包和 inspect。停机前检查在 9/9 connected、原库 v6、制品核对通过后，正确返回 `STOP BLOCKED: R5 pilot has not durably ended`。当前没有切换步骤需要执行。

## 实包与范围

发布根为 `/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r6`。产品源码与 f8cb2d9 相同，打包提交 05450aa，操作脚本含提交 1ff2b13。两包各 23 件，`artifacts.json` 的 SHA-256 为 `ce80c3d12739aa7a2d2788d8e06cc18e2091bc2036d8919083184868e6e5b6f0`。

| 目录 | Orca inspect contentHash | 默认入口 |
|---|---|---|
| candidate | `c03d26f1383bca2bb0d8f8d45124da73589c53e5e309d25df48d5eb1adb8c01f` | 受控 atomic |
| rollback | `52a4ab8c01e1d69c17eced57670ff0311c83c4e2e4bc294bc5636812af583e24` | 普通 v6 |

与 R5 对应目录相比，每包仅 main.mjs、context-worker.mjs、feishu-ws-worker.mjs 和相邻 owner-codex-account-probe.py 的字节变化。manifest、面板、CLI 和其余 19 件一致。每包均请求 workspace:read、agent:read、terminal:read、terminal:send、agent:launch、workspace:write、secrets:own。两次既有观察失败的生产子错误无法追溯；新版本能在宿主异常第一行保留脱敏阶段。

## 以后需要切换时

直接从已结束的 R5 atomic 交给 R6 atomic，可以省去中间再启动一次普通服务。原实例的 worker.lock、宿主与原 Main/Context、atomic 所有权端口、两个物理 SQLite 写句柄以及 R5 自己的 writer/attempt 回执均参与验证。R6 复用 R5 的正式停机封存。此窗口会影响九个项目。测试会话的原批准已登记，跨进程保留 enrollment、登录及提交额度；切换不恢复进行中的认证，也不重新发放首轮。

以下命令以包含 1ff2b13 的工作树为当前目录。已获同范围后续窗口授权；需要宿主内容指纹时，用该次 load 返回的实际值并核对上表。不要把含项目消息的完整 snapshot 转存为发布日志。

```sh
P=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r5
R=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r6
S=/Users/shuli/.local/share/cingcing
O=/Applications/Orca.app/Contents/Resources/bin/orca
G=scripts/stage-owner-pilot.mjs
node "$G" verify-packages "$R"
"$O" plugin inspect "$R/candidate" --json
"$O" plugin inspect "$R/rollback" --json
node "$G" verify "$R"
```

原会话已完成业务、负责人已通过原面板「结束试运行」、已有结束回执，且最后一个命令成功时才继续。verify 会检查 Core 路由是否 blocked、同批准 enrollment 是否 disabled/revoked、执行器和进程停止回执、workspace reservation 归还，以及原九项目连接。若未来前任进程或宿主变更，旧制品的站点绑定检查会拒绝交接。

```sh
"$O" plugin dev unload "$P/candidate" --environment local --json
"$O" plugin list --environment local --json
ps -p 65216,65218 -o pid=,ppid=,command=
test ! -e "$S/worker.lock"
/usr/sbin/lsof -nP -iTCP:58128 -sTCP:LISTEN
```

确认卸载成功、原两 PID 退出、旧插件登记移除且端口无 listener 后才执行下步。各命令按顺序核对结果。旧候选必须归档到 **R5 自己的 retired-pilot-root**，这样 R5 自身的普通回退门才能核对原目录身份。原根仅留 CLI 桥。

```sh
test ! -e "$P/retired-pilot-root" && mv "$P/candidate" "$P/retired-pilot-root"
mkdir -m 700 "$P/candidate"
install -m 600 "$P/retired-pilot-root/cli.mjs" "$P/candidate/cli.mjs"
node "$G" seal-rollback "$P"
node "$G" seal "$R" --stable-administrator-inputs --no-independent-config-server
"$O" plugin dev load "$R/candidate" --environment local --json
# 仅在宿主对该目录返回 approval_required 时执行：
"$O" plugin dev load "$R/candidate" --approve '<本次宿主候选指纹>' --environment local --json
node "$G" record-candidate "$R"
"$O" plugin open local.cingcing --panel cingcing --environment local --json
```

seal 的两个管理员条件必须继续成立。R6 核验 R5 postpilot-backup 的 Core、SQLite 和 credential journal 与原件逐字节相同。后续优先使用面板只读查看原账本和回执。当前原批准已进入 R5，以上 load 启动的是插件，不能为已有批准重新启动第二个测试会话。

## 失败时恢复普通服务

1. **R5 已封存，R6 尚未开始。** 若 R6 seal 拒绝或需要立即恢复服务，R5 自己的普通目录可在旧封存仍与原件相符时加载。执行 `"$O" plugin dev load "$P/rollback" --environment local --json`，仅在宿主要求时附加其准确的 `--approve`，恢复后执行 `node "$G" reconcile "$P"`。一旦启用了 R5 普通回退，本批 R6 的前任条件失效。
2. **R6 已封存但从未启动。** 也可用下方 R6 普通回退。此分支必须没有 R6 attempt/writer，且原数据仍匹配 R5 的最终封存。两个早期恢复分支择一。
3. **R6 已启动。** 保留原 R6 writer 回执，完成并结算在途工作，卸载 R6 候选并确认两个 PID、所有权端口、锁及数据库写句柄均已释放。回退沿用当前 v6，期间新增的收件、历史回执以及 uncertain 状态均参与对账。

```sh
# 仅适用已启动 R6 的分支
node "$G" record-candidate "$R"
"$O" plugin dev unload "$R/candidate" --environment local --json

# 使用 R6 普通回退的两个分支共有
"$O" plugin list --environment local --json
test ! -e "$S/worker.lock"
test ! -e "$R/retired-pilot-root" && mv "$R/candidate" "$R/retired-pilot-root"
mkdir -m 700 "$R/candidate"
install -m 600 "$R/retired-pilot-root/cli.mjs" "$R/candidate/cli.mjs"
node "$G" seal-rollback "$R"
"$O" plugin dev load "$R/rollback" --environment local --json
# 仅在宿主要求时使用 R6 rollback 的实际指纹
"$O" plugin dev load "$R/rollback" --approve '<本次宿主回退指纹>' --environment local --json
node "$G" reconcile "$R"
```

有启动意图但缺少真实 writer 回执时，保全宿主、进程、端口、锁、数据库及 sidecar、journal 和所有收件/发送记录；进入 R5 已验收的异常接管流程。普通恢复必须持有同一物理 v6 数据。备份用于核验，不覆盖原库。

## 已验证的边界

- Orca 非激活 inspect 和文件清单均通过。独立启动的真实 Orca Helper/loader 导入两份实际入口，均在打开 writer 前按预期拒绝错误宿主。候选副本仅追加观察器导出，以合成的 EACCES 验证宿主可见的 `observe/OWNER_ACCOUNT_HELPER_PERMISSION_DENIED`；未读取账户或发起认证。使用系统 Node 25 作父进程的首次验证因 IPC 序列化版本不匹配失败，改用安装的 Orca Helper 通过，两个日志均保留。
- 13 项定向测试通过。另在私有目录运行真实 seal-rollback(R5)、seal(R6)、seal-rollback(R6) 和 reconcile(R6)，两个分支均通过。使用合成数据、独立物理 v6，模拟宿主清单与面板；已进入分支保留新增收件，两个分支均保留同一原批准、永久停用记录和既有 uncertain 项。未加载生产 R6 或操作 R5 的实时会话。
- 原始验证输出位于发布根 `ops-log/`。可复现命令为 `node --test scripts/fixtures/verify-owner-pilot-atomic-cutover.mjs` 和 `ELECTRON_RUN_AS_NODE=1 '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper' scripts/verify-owner-pilot-atomic-package.mjs "$R"`。
