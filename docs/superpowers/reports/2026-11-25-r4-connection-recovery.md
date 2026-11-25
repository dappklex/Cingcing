# R4 连接故障与 R5 重试窗口

R4 在 `startup=complete` 时有 9 个启用项目，4 个 connected，5 个报 CONNECT_FAILED。封存前后项目 ID、应用归属与项目目录均可核对，9 个 appId 各不相同。原目标 Cingcing 在 4 个成功项目中。原有的 ingress 历史错误早于切换。生产回退后，五个项目自然恢复；本次 R5 停机前检查观测到 9/9、原库 schema 6、宿主 2554、普通 Main 29083、Context 29085。原两份决定仍属于一个项目和负责人。回退后的账本里试运行 enrollment、登录意图、dispatch 和 workspace reservation 均为 0。

| R4 出错项目 | 当代 transport 状态起点至最后 CONNECT_FAILED | 普通回退 |
|---|---:|---|
| 电纸书阅读器改造 | 2.20 s | connected |
| 扫地僧 | 3.40 s | connected |
| 咏春 | 14.28 s | connected |
| ri | 14.79 s | connected |
| instabox | 14.47 s | connected |

封存状态只保存了 connectNow 的总错误，表中为项目级耗时，不能作为 socket 计时器记录。当前宿主返回的插件日志为 0 行，凭证写审计为 18 次尝试、18 次成功，没有未结写。四个当场成功及五个自然恢复不支持全局权限丢失；这些观测不足以逐项目判定外部网络、身份接口拒绝、租约失效或代次撤销。

## 可复现的实现差异

直接核对了 R4 的 retired-pilot-root 与 rollback 包。候选每个项目使用隔离 WS Worker，先查 REST bot 身份，再等原 Worker 的 connected 回执。普通回退在原 SDK 的 onReady 中完成等待。生产使用的飞书 SDK 为 1.76.0。它在首次握手失败、随后重试成功时，在 onReady 返回后才清除 isConnecting。R4 在回调栈内查询 SDK，读到 reconnecting，即使 socket 已经打开，也没有后续 connected 通知。其 10 秒等待还短于 SDK 取得连接配置的 15 秒期限；普通入口等待 20 秒。

R5 在回调栈结束后读取 SDK 的真实 socket 状态，仍验证当代 Worker 的回执，并将隔离连接等待调整到 20 秒。另一个本地反例覆盖身份 GET 收到已结算的网络错误：受控入口至多重新执行一次该只读 GET，每次重走原凭证准入。授权拒绝、未知交接、本地超时及业务提交均不触发此重试。新增的固定诊断码进入原项目的 transport.fault.code，下次可区分身份读取的网络/API/超时、授权或准备、WS 等待、SDK 和宿主失败。两条快失败的现场根因仍未知。

回归使用真实 SDK 的重连状态机、真实 Worker 与父级通道，仅替换配置获取及 socket I/O。修前能观察到 onReady 内的 reconnecting，父级收不到 connected；修后同一测试连接成功。九槽用例保留四个直接成功、两个身份 GET 瞬断、三个 SDK 首次握手失败后重连，九个槽均收到 connected，每项目只打开一个 Worker。该分布是离线反例，并非五次现场错误的逐项重建。

## 发布制品与前置条件

R5 两目录各 23 件，清单 SHA-256 为 `d561b0d743a4ae931864659842acf704164777170533d09e80f3a2749c900573`。非激活的 Orca inspect 得到以下 contentHash。七项能力与 R4 相同：workspace:read、agent:read、terminal:read、terminal:send、agent:launch、workspace:write、secrets:own。

| 发布根中的目录 | contentHash |
|---|---|
| candidate | `20d03dc068018ff3fc657c43dacd7952121eb6fc801922b030519c8a72cef682` |
| rollback | `3ec581a5909b4556a4cc42c90357775ae7994a08e7b9d0580f7b5e8b54649ddc` |

两个新的目录各需宿主批准。窗口覆盖全部九个项目，从旧实例卸载到下一实例实际就绪，逐项建立连接和等待宿主授权均会延长窗口。原 R4 的授权不能代替 R5 的目录批准。本次只准备了 R5，生产仍由 R4 rollback 服务。

在含提交 `9a3c0a0` 的工作树设置变量并执行只读检查。原 v5 的 dist 路径已退役，此次前任是 R4 rollback。

```sh
R=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r5
L=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r4/rollback
S=/Users/shuli/.local/share/cingcing
O=/Applications/Orca.app/Contents/Resources/bin/orca
G=scripts/stage-owner-pilot.mjs
node "$G" verify "$R"
"$O" plugin inspect "$R/candidate" --json
"$O" plugin inspect "$R/rollback" --json
```

仅在本次窗口和两个目录的准确内容获负责人确认后执行交接。每一步都须核实成功才继续。原 Main/Context 应均已退出，原 worker.lock 应正常释放，插件清单应无 local.cingcing。遇到残留进程或锁即停止并保全证据。

```sh
"$O" plugin dev unload "$L" --environment local --json
"$O" plugin list --environment local --json
ps -p 29083,29085 -o pid=,ppid=,command=
test ! -e "$S/worker.lock"
test ! -e "$R/retired-prepilot-root" && mv "$L" "$R/retired-prepilot-root"
mkdir -m 700 "$L"
install -m 600 "$R/retired-prepilot-root/cli.mjs" "$L/cli.mjs"
node "$G" seal "$R" --stable-administrator-inputs --no-independent-config-server
"$O" plugin dev load "$R/candidate" --environment local --json
```

若 host 返回 approval_required，只能在核对实际路径、能力及本次内容后使用当次指纹。已 running 时跳过重复加载。

```sh
"$O" plugin dev load "$R/candidate" --approve '<本次候选指纹>' --environment local --json
node "$G" record-candidate "$R"
```

record-candidate 会保留真实进程配对，即使随后需要回退。等待 startup complete 并核对本次原 9 个项目全部 connected。可用下列只读命令观察每个项目，不输出消息或凭证。

```sh
python3 - "$S/state.json" <<'PY'
import json, sys
with open(sys.argv[1]) as f:
    s = json.load(f)
print(s["worker"].get("startup"), s["worker"].get("connections"))
for p in s["projects"]:
    if p["status"] == "active":
        h = p.get("componentHealth", {}).get("transport", {})
        print(p["name"], p["connectionStatus"], h.get("generation"), (h.get("fault") or {}).get("code"))
PY
"$O" plugin open local.cingcing --panel cingcing --environment local --json
```

由负责人在 Cingcing 面板核对两决定后启动。入口还会从当前 Core 复核原启用项目和 9 个连接。使用面板给出的第一轮前缀从原私聊选入，负责人领取设备码并认证一次，收到第一轮回执后按第二轮前缀继续，最后在面板结束并核对两组原始消息及发送回执。普通消息仍走原负责人。

## 恢复同一物理 v6

候选未曾启动时，核实没有启动意图及 writer 回执并确认候选未登记。候选已运行时，先在面板结束任何已发起的试运行，保存原 writer 回执，卸载候选，等待其 Main/Context 退出。两种分支都退役候选根、对原物理 v6 封存，包含原有凭证 journal。无需恢复旧文件或降级到 v5。

```sh
# 仅在候选已运行的分支执行这两行
node "$G" record-candidate "$R"
"$O" plugin dev unload "$R/candidate" --environment local --json

# 两分支均需确认宿主已无注册 writer，锁已释放
"$O" plugin list --environment local --json
test ! -e "$S/worker.lock"
test ! -e "$R/retired-pilot-root" && mv "$R/candidate" "$R/retired-pilot-root"
mkdir -m 700 "$R/candidate"
install -m 600 "$R/retired-pilot-root/cli.mjs" "$R/candidate/cli.mjs"
node "$G" seal-rollback "$R"
"$O" plugin dev load "$R/rollback" --environment local --json
# 仅在宿主要求批准且当前回退指纹已获授权时
"$O" plugin dev load "$R/rollback" --approve '<本次回退指纹>' --environment local --json
node "$G" reconcile "$R"
```

回退包的普通入口读取同一物理 v6。若存在 candidate-attempt 却没有真实 writer 回执、出现未结凭证写、未退进程或库身份变化，应保全两包、PID、锁、Core/SQLite 及 sidecars、原回执，按异常交接核对；seal-rollback 会拒绝未证实的退出。负责人须另核九个项目自然恢复，并核对新增收件、既有发送状态及任何 unknown/uncertain 记录。

## 验证记录

串行运行连接、WS Worker、REST、Runtime、Main、隔离槽、发布发送与制品回归，870/870 通过。另有两个 v6 回退入口测试，用临时数据库验证候选未启动和已经启动时都进入普通 v6、保留同一文件和合成回执，凭证 journal 与封存不一致时拒绝进入。该测试替换宿主身份和普通入口的外部工作，并非 R5 桌面加载。一次较早的并行运行有一项既有用例报 atomic_owner_busy，独立重跑该文件 69/69，最终串行全套通过。

发布根 `ops-log/` 保存两包非激活 inspect 的摘要、停服前 verify、脱敏逐项目对照和回归计数。R5 的下一项现场验证是负责人批准后的真实窗口，以及九个连接恢复后面板的单次认证。
