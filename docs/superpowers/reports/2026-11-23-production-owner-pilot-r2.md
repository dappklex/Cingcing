# Cingcing 负责人两轮试运行 · 生产 r2

**生产尚未切换。** 构建基线为 `f1b361dfbd96d2d0d40990621e3be6cc9c98fd5a`，发布接线提交为 `873832e`、`f03fe91`（主分支等价提交 `677a2a8`、`3f768c5`）。请使用 r2。r1 缺少候选从未启动时的回退分支。

| 项目 | 候选 candidate | 回退 rollback |
| --- | --- | --- |
| 目录 | `/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-f1b361d-r2/candidate` | `/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-f1b361d-r2/rollback` |
| Orca inspect contentHash | `2b67b243ae9bb2ce56fade2efb5f77fc99d2b23e3b65490864deef515d446bf4` | `4097e2dbb8c8a99a41b0ba1f6d4702128eb6b2aafa1da76fb01dfd9b5bbd2ed1` |
| 文件数 / Main SHA-256 | 23 / `fda9597a5903cdea97dfe368f0e90db7131e51a4b07734ab62d16a80b8eb88c4` | 27 / `6614d8eb3fff9b8fc8406b60e2c5b2968d313baa9bfa02d761619b922fad7fd9` |

两包均为 trusted-worker，权限为 workspace:read、workspace:write、agent:read、agent:launch、terminal:read、terminal:send、secrets:own。两包使用相同的 manifest。完整清单在发布根的 `artifacts.json`，其 SHA-256 为 `b4ad2e400a4b5d3b02d977a9a4905188e542c91c8bb312bda2b2dcd80f7ff0a2`。非激活 inspect 已返回 valid。生产宿主向两个路径分别签发 dev-load 授权指纹，`contentHash` 与演练指纹均不能填入 `--approve`。

**影响范围。** 一个 Core Main 和一个 Context writer 负责整个原实例。准备时 9 个项目均 active、9 个 connected，原 Context 已包含目标项目。切换时九条连接会短暂停止并依次重连。受控 Main 使用原凭证租约、隔离 WS 和原 REST 发送器，沿用生产文本 POST 的期限、连接关闭与发送前授权检查。普通消息继续走原项目路径。只有原项目两决定批准的私聊及当轮显式前缀可进入新 provider thread。旧负责人 PTY 不可写时普通回复仍会受阻。

建议在负责人可现场处理两次独立授权的维护窗口操作，预留约 10–15 分钟应对停写、备份和九项目重连。这是操作预算，实际断流从旧 worker 停止持续到继任连接恢复。人工授权等待及外部网络没有固定上限。停机前确认两包内容、权限、回退人选和时段。没有可接受的授权等待窗口时，保留当前实例。

## 1. 停机前只读复核

以下命令供负责人在主工作区运行。worker 没有执行任何生产卸载、加载、设备认证或模型动作。

```sh
cd /Users/shuli/orca/projects/Cingcing
umask 077
R=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-f1b361d-r2
L=/Users/shuli/orca/projects/Cingcing/dist/cingcing
S=/Users/shuli/.local/share/cingcing
O=/Applications/Orca.app/Contents/Resources/bin/orca
G=scripts/stage-owner-pilot.mjs
node "$G" verify "$R"
shasum -a 256 "$R/artifacts.json"
(cd "$L" && shasum -a 256 -c /Users/shuli/orca/projects/Cingcing/.superpowers/releases/egress-admission-hf926r1j/candidate.sha256)
"$O" plugin inspect "$R/candidate" --json
"$O" plugin inspect "$R/rollback" --json
"$O" status --environment local --json
"$O" plugin list --environment local --json
cat "$S/worker.lock"
ps -ww -p 49352,27711,27764 -o pid=,ppid=,lstart=,command=
/usr/sbin/lsof -nP "$S/conversations.sqlite" "$S/conversations.sqlite.owner.sqlite"
```

要求与 `site.json` / `prepared.json` 对得上：实际 runtimeId 为 `a21bf848-e1cd-4e57-86c9-d14da8b81f38`，原桌面 PID 49352，原 Main 27711，独立 Context 27764，`local.cingcing` running/isDev、账本 v5。原线上制品的 22 个散列均与已审查生产发布匹配（Main `a436001f…8093c`，Context `4853117c…b22c2e`）。重新核对目标的原项目/负责人/两个 v1 决定、原订阅和私聊，记录所有原项目的连接状态。任一发布源、宿主、writer 或物理账本身份已经改变，应在旧服务继续运行时重新准备，不使用过期的 r2 现场绑定。

确认受限 v5 程序在已审查的固定路径只读挂载，完整 SHA-256 `a24817bd593f64eafcbb6ceadd13df8b7837a9b0b497850d44f94ba052e62527`，大小 481073504。0.171 资格用于原账户观察，限制执行器使用自己的已审查制品。确认已备足盘空间，停止并行发布、开发 watch、注册、重绑及秘密变更。保留 r2 根供对账，只允许这一个 production `local.cingcing` 实例。

## 2. 经负责人决策后，交接原 writer

```sh
mkdir -m 700 "$R/ops-log"
"$O" plugin dev unload "$L" --environment local --json >"$R/ops-log/old-unload.json"
cat "$R/ops-log/old-unload.json"
"$O" plugin list --environment local --json
ps -p 27711,27764 -o pid=,ppid=,command=
test ! -e "$S/worker.lock"
```

只在真实 unload 成功、原两 PID 均已退出、清单中旧键已移除、无残留 writer 时继续。不要凭超时删除遗留锁。以下同卷改名永久退役旧批准目录；旧位置仅保留 CLI 文件，既有项目中的命令路径仍可用。不要把原包移回原批准目录。

```sh
test ! -e "$R/retired-prepilot-root" && mv "$L" "$R/retired-prepilot-root"
mkdir -m 700 "$L"
install -m 600 "$R/retired-prepilot-root/cli.mjs" "$L/cli.mjs"
node "$G" seal "$R" --stable-administrator-inputs --no-independent-config-server
```

最后两个参数由可信宿主管理方确认，含义是受限程序的可信管理员配置稳定、没有独立 config server。seal 在临时持有原 worker.lock 和 SQLite 所有权库 EXCLUSIVE 事务期间，复验原进程退出、批准根退役、真实宿主及 audit、原物理 v5 库、目标范围和原制品，生成 `stopped-backup/`。备份旁的 handoff 记录用于恢复核对；候选自己还会重新检查宿主、物理根、退役目录、原进程、实际账本、秘密写平衡和双锁。seal 失败应保留全部证据，不签发启动许可。

## 3. 加载受控包并由负责人完成设备认证

```sh
"$O" plugin dev load "$R/candidate" --environment local --json >"$R/ops-log/candidate-load.json"
cat "$R/ops-log/candidate-load.json"
# 若为 approval_required：复核该返回的 root、pluginKey、权限、已审查的内容与本次批准。
# 仅获此准确路径及实际指纹授权后执行，替换下方占位文本。
"$O" plugin dev load "$R/candidate" --approve '<生产宿主为 candidate 返回的 ap1 指纹>' --environment local --json
"$O" plugin dev request "$R/candidate" snapshot --environment local --json >"$R/ops-log/candidate-snapshot.json"
node "$G" record-candidate "$R"
```

已经 running/已获准时跳过第二次 load。等原 startup complete，核对九个项目与切换前状态、原项目 Feishu WS 槽和 REST 通路。record-candidate 实查 host、进程链、物理库、版本 6 和原面板入口，并记录本代 Main/Context。未记录就不能从生产入口启动登录。若出现异常连接退化，停止试运行并走回退。

```sh
"$O" plugin open local.cingcing --panel cingcing --environment local --json
```

在原项目「管理」核对两决定，点击「启动隔离试运行」，查看第一轮前缀。在原项目私聊中把前缀单独放在第一行，第二行写第一条测试正文。由负责人在面板查看官方验证地址和设备码，完成一次认证。第一份飞书持久发送回执确认后才取第二轮前缀。核对面板中的两组原输入 ID 与外发消息 ID 后点击「结束试运行」，等执行器停止及原回执。丢回包、超时或设备码过期时保留已用意图；先核对原账本。不要把登录码、账户见证或消息正文转存到发布日志。

## 4. 两种同库回退

**共同边界：** 九项目仍运行时可以直接取消窗口。原 Main 已卸载而两个新目录都尚未取得授权时，不能保证立即恢复；必须由负责人完成独立回退根的批准。候选审批 pending/rejected 时可立即选择 v5 分支，无需等待候选认证。若现场不能承受这一等待，应在停机前保留旧实例。

- **候选从未开始**，包括 pending/rejected、从未加载。必须没有 `candidate-attempt.json`、`candidate-writer.json`、新增凭证 journal 或试运行 anchor，原库仍是 v5。回退包调用内含的原发布 v5 Main/Context。
- **候选已运行并进入 v6**。先在面板结束试运行，确认原 Context 停止回执及在途发送结算。运行 `node "$G" record-candidate "$R"` 保存真实 PID 配对。回退包调用 v6 兼容的原普通入口，保留同一物理库、新收件、历史回执、登录意图、已提交及结果未知的占用。

```sh
# 候选已登记（包括 pending）时卸载；从未登记时仅核对清单。
"$O" plugin dev unload "$R/candidate" --environment local --json >"$R/ops-log/candidate-unload.json"
"$O" plugin list --environment local --json
# 已运行时核实 candidate-writer.json 中的两个 PID 实际退出，不能仅依据 unload 返回。
test ! -e "$S/worker.lock"
test ! -e "$R/retired-pilot-root" && mv "$R/candidate" "$R/retired-pilot-root"
mkdir -m 700 "$R/candidate"
install -m 600 "$R/retired-pilot-root/cli.mjs" "$R/candidate/cli.mjs"
node "$G" seal-rollback "$R"
"$O" plugin dev load "$R/rollback" --environment local --json >"$R/ops-log/rollback-load.json"
cat "$R/ops-log/rollback-load.json"
# 若需独立授权，现场核对后使用回退目录自己的指纹。
"$O" plugin dev load "$R/rollback" --approve '<生产宿主为 rollback 返回的 ap1 指纹>' --environment local --json
"$O" plugin dev request "$R/rollback" snapshot --environment local --json >"$R/ops-log/rollback-snapshot.json"
node "$G" reconcile "$R"
```

回退必须使用原 state.json 和原数据库文件。seal-rollback 在 `postpilot-backup/` 保存交接时数据并验证 schema 与分支相符。reconcile 联查停机期间保留的 Core 与 SQLite 原 ID/源/目标/回执，以及已记账的登录和提交；queued 可由原普通流程继续处理，uncertain 与已 sent 的事实要保持。等待 startup complete 后再次核对各项目连接和原收件 ID。失败时保留两个备份及运行中原库，不把前置备份覆盖回去。

### 启动意图已写但缺少进程回执

只要有 `candidate-attempt.json`，就不能走“从未启动”的 v5 分支。若候选仍可观察，先取得真实 snapshot 和 `record-candidate`；初始 startup 尚未完成时可先保留 PID，待恢复完成再复核。若已退出而没有可验证的 candidate-writer.json，或存在遗留 worker.lock、存活 Context、未确认的 provider 进程、未结凭证 journal 或不明 schema，自动回退会拒绝。此时不要重载、重签、删锁、清 intent、改 user_version 或重发不确定业务。

保全 site/prepared/artifacts、candidate-attempt、已有 writer/host load/unload/exit 回执、宿主日志、两个批准目录及已退役根的物理身份、原 worker.lock 内容/设备号/inode、Context ownership 文件、原 SQLite 及其 sidecars、Core 与 credential-intents。先只读核对宿主 PID/出生身份、Main/Context 父子及实际可执行文件、lsof 的写描述符、原所有权端口、SQLite quick/foreign_key_check；核对 managed_launches、managed_processes 的真实退出回执、workspace reservation，以及项目的 enrollment、提交 ID 和出站状态。只在所有 writer 确认停止后取得一致副本。没有原始退出/结算证据时，须负责人完成这次异常接管复核，不能用空库、强制删除或手写 writer JSON 替代。

## 核验记录

相同发布 wrapper 的安装版 Orca worker loader，在两个独立私有场景中验证了两个回退分支及 fallback 再打开，宿主查询与外部服务使用测试替身，未触碰生产。v5 分支保留原物理库与版本 5；v6 分支保留一个切换后新增 Core 消息、原 SQLite 消息和任务、3 个 queued 和 1 个 uncertain。两个分支中原 ID 均保留。日志为 `/private/tmp/cing-r2-ready-gates.log`，保留现场为 `/private/tmp/cingcing-owner-release-gates-PPBsMQ`。文本期限、邀请复查和新接线的三个真实 SDK/内存 HTTP 桩用例合计 18/18，日志为 `/private/tmp/cing-r2-ready-egress.log`。此前独立桌面、单 writer、21 张 v5 表及 0.171 观察器证据仍适用，生产须签发本次自己的交接回执。

本次准备只读检查了真实宿主和发布源，创建了两个新目录，没有执行生产 dev load、卸载、停服、认证、模型提交或飞书业务发送。
