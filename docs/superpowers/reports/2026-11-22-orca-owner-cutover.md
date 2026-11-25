# 首次负责人试运行的加载与回退演练

**临时桌面验收通过；生产切换尚未获资格。** Orca 1.4.267 的 trusted-worker 从 manifest.main 导入模块，调用默认导出并等待 ready，关闭时调用具名 deactivate。现网运行的 local.cingcing 是 development plugin，默认 activate 调用 activatePlugin(host)，不提供 atomic 构造参数。现网只读请求 inspect-owner-pilot 得到 unknown_method。旧 Core 的 writer PID 下实际 Context 子进程加载主工作区 dist/cingcing/context-worker.mjs，制品 SHA-256 为 4853117c1753edace24556a6a65f863724ec48e374e8439dcdf4563d9bb22c2e。没有改动该目录、在线 Core、SQLite、绑定或秘密存储。

临时试运行包以真正的默认 activate 在同一 bundle 内构造 owner domain、qualification、一次性 bootstrap issuer、isolated adapter 和 ownerPilotStartupInputs，然后等待 createAtomicPlugin(...).ready。deactivate 等待同一实例的 close。构造器使用进程内私有身份关联，单独复制一份 resolver 模块的证明不能给另一个 bundle 使用。演练入口固定临时 HOME 的物理目录、隔离宿主 PID、实际 loader 路径与 SHA；先独占旧版 worker.lock，再取得 atomic owner 端口。测试 host 代理只向两个确定的本地 token 读返回合成值，并拒绝真正的 secrets.set。此测试域的 verifier 不能用于已有生产秘密命名空间。

## 三种验证的结果

| 边界 | 已观察结果 |
| --- | --- |
| 实际 Orca 桌面 | 私有 profile 中添加 lab-workspace 后，`plugin open local.cingcing --panel cingcing` 成功，截图 349×863、settled、零错误。图中可见 pilot-lab 与 ordinary-lab、离线状态和各自的管理按钮。实际 panel.request 返回两个试运行入口标识，两份原决定 matched、账本 unbound，点击对应的启动操作得到“原负责人终端未连接或不可写”。 |
| 实际临时收件 | 固定的合成普通私聊经测试入口进入原 Runtime。因演练未配置飞书连接，再通过同一 ContextJournal 记录。重复入站返回原 deliveryId、messageId、taskId，serve 到桌面进程更换后仍相同。这里验证普通项目的业务路径和持久化，不代表其他 8 个线上机器人的真实 WS/凭证已验证。 |
| 进程交接 | 首次失败的 Main/Context 45845/45852、修正版 serve 的 47933/47940、桌面的 49570/49577 退出均分别核对。成功卸载后旧 PID 锁已移除，原端口 49571 可重新独占绑定，Context 子进程已退出，其旧 IPC 随之结束。离线相同 loader 的竞争测试覆盖 atomic 在先拒绝 legacy、legacy 在先拒绝 atomic，以及端口已有 owner 时拒绝接管并退回未进入工作的 legacy 锁。 |
| 同库迁移与回退 | 从稳定窗口中复制原 state.json 与完整 v5 SQLite，写操作仅针对私有副本。原 9 个项目、857 条 Core 消息、506 条投递完整保留。v5→v6 前后 21 张旧表逐行摘要一致，新增 managed_restricted_logins。第二个 Context writer 被拒绝。原 v5 worker 在 v6 上拒绝初始化。用 v6 兼容的普通入口回退，保留同一个物理库和 Core，期间新收件、任务 ID、queued/uncertain 投递完整保留，重投返回原消息/任务 ID。两次 integrity_check 及 foreign_key_check 通过。 |
| 审计与延迟写 | 现有宿主保留的 local.cingcing 审计中，secrets.set 有 18 条 attempt 和 18 条 ok，按 key 未见差额。该日志字段为 actor/method/outcome/summary/ts，没有工作代际或 requestId。独立的受控执行使用已装 build 的原 xWi、NWi、L7 函数，以内存 audit promise 和内存 sink 模拟两个已批准 root。原作用域等待 attempt 时切换，再释放等待，旧请求两次都以 error 结束；后继写入保留。实际桌面验证的是进程退出、目录与面板行为，没有在桌面服务里拦截审计。 |

实际临时文件位于 `/private/tmp/cingcing-pilot-cutover-cd7wweg4`。其中 `logs/desktop-panel.png` 为已目检截图，`logs/desktop-shot-with-workspace.json` 是宿主回执，`logs/revised-{rehearse-inbound,duplicate}.json` 和 `logs/desktop-retained-receipt.json` 保留三次原始 ID。`migration/result.json` 和 `logs/offline-double-fence.log` 记录副本与独立 loader 检查。真实用户数据副本留在权限 0700 的目录中，报告和 Git 不含正文、凭证或登录码。

## 最小生产交接条件

1. 在原批准目录上停止接纳项目管理写入，卸载旧 plugin。记录实际 worker PID 和出生身份、独立 Context 子进程及退出结果、旧 IPC 终止和移除旧批准目录的宿主回执。两个根可能不同时，所有同秘密命名空间的实例必须使用一个固定 namespaceOwnerRoot。若有其他宿主实例或旧 worker 仍可能写，停止切换。
2. 候选与回退各使用不同的批准目录。候选按旧 worker 也识别的 worker.lock 独占创建并写入自己的 PID，保持打开，再获取所有新 Owner 监听端口。原 Context 仍使用对应 .owner.sqlite 的 EXCLUSIVE 事务。端口占用、旧锁仍有效或独立子进程未退出时均不可另选根目录或换库绕开。正常关停依次等待原写入、WS、Context、Core 和 Owner 关闭，才释放旧锁。异常退出留下的锁要保留现场，并核对旧进程与子进程退出及端口释放；单靠读取一个 PID 不足以清锁。
3. 宿主的实际秘密写先异步写审计 attempt，再执行 scope.assertActive，随后同步加密、writeFileSync/renameSync，最后异步记录 ok/error。Worker 退出会 abort 并清理旧宿主调用表，但该 scope.assertActive 检查的是当前批准的 rootDir 和 manifest，不检查该 AbortSignal。切离旧批准目录且不再复用该目录，可拒绝仍停在审计等待中的旧 scope；已通过检查并进入同步发布的写不会在同一 JS 调用栈内与切目录交错。潜在未配对操作包括绑定时的 app/token、恢复时补写缺失 token、注册 credentialRef 及 reconnect 更新 app。已观察 18/18 不证明停止时队列为空，同目录替换或回到原批准目录会丢失这条隔离条件。
4. **当前不能签发生产 bootstrap 证明。** 需要把当次真实卸载/退出和旧批准根不可再用的事实绑定到原 host、秘密命名空间、当前文件系统及新 owner。没有观察到某一条遗留写正在等待；缺的是本次生产退场及所有相关 writer 的确认。最小接入是一个可信本地发布者，持有当次退场回执并在实际宿主/根不再匹配时撤销 qualification，向同一 bundle 的 createCredentialBootstrapIssuer 提供 pre-journal settlement。若无法证明旧请求排空或旧 root 已永久失效，宿主需提供带 generation 的 retire-and-drain 回执或在同步发布前检查该 generation。临时 fixture 标识和可编辑 JSON 均不能代替它。
5. 保留原 state.json 与 conversations.sqlite 的同目录物理身份。在停止所有 writer 后做完整一致性备份；本次读稳定窗口只能支持演练。回退用同一 commit 的普通默认入口和 v6 兼容 Context，在新批准根重新打开切换后的原库。旧 v5 程序不能直接使用 v6，也不能降低 user_version。不得用切换前快照覆盖期间新增收件、已认领的来源、登录意图、提交、发送回执及不确定项。已部署的其他项目使用旧 FeishuConnection，而 atomic 的连接工厂是实例级的；若上线要求传输实现也完全不变，还需同一 Main 内按项目选择并审查原传输的凭证/退出接线。不要另起一个访问同一 Core 的 Main。

## 离线复跑

在 macOS 上使用 1.4.267 对应的 Orca.app、项目依赖和 Node 24+。先生成新实验根并在独立终端启动桌面。外层 Seatbelt 限制真实 HOME、应用写入、Keychain 与对外网络，Electron 以 --no-sandbox 在这层私有沙箱内运行。只给这个临时宿主使用这些参数。

```sh
LAB=$(python3 scripts/prepare-owner-pilot-profile.py)
"$LAB/private-host" /Applications/Orca.app/Contents/MacOS/Orca \
  --disable-gpu --no-sandbox --use-mock-keychain --password-store=basic \
  "--user-data-dir=$LAB/user-data"
```

在另一个终端将 LAB 指向同一临时根，先用 `"$LAB/private-host" /Applications/Orca.app/Contents/Resources/bin/orca status --json` 核对隔离 supervisor PID 和 runtimeId。准备 `$LAB/migration/before-state.json`、`before-conversations.sqlite` 和 `$LAB/v5-package/context-worker.mjs`。使用已停写的备份，或像本次一样先排除主库 WAL/SHM/热 journal，复制前后再次逐字节比对两个源文件；任一变化就放弃该次副本。不要把客户 Core 加载到演练宿主，宿主使用脚本单独生成的两个合成项目。构建目录应有锁文件对应的本地 node_modules，避免 esbuild 元数据包含指向其他仓库的依赖路径。

```sh
CINGCING_BUILD_DIR="$LAB/rollback" npm run build
node scripts/prepare-owner-pilot-rehearsal.mjs "$LAB" "$PRIVATE_ORCA_PID"
node scripts/verify-owner-pilot-migration.mjs "$LAB"
ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca \
  scripts/verify-owner-pilot-loader.mjs "$LAB"
node scripts/verify-owner-cutover-audit.mjs
```

准备与迁移脚本只接受新的私有目录/副本，不会覆盖旧演练。独立 loader 用安装版 Electron 作 supervisor，以匹配实际 worker 的 advanced IPC 序列化版本。操作真实演练宿主时，每次命令都应通过私有 runner，并在当前 profile 核对真实返回的批准范围。

```sh
CLI=/Applications/Orca.app/Contents/Resources/bin/orca
"$LAB/private-host" "$CLI" plugin dev load "$LAB/candidate" --json
# 如返回 approval_required，取得这个路径/指纹的明确授权后才继续。
mkdir -p "$LAB/lab-workspace"
"$LAB/private-host" "$CLI" repo add --kind folder --path "$LAB/lab-workspace" --json
"$LAB/private-host" "$CLI" plugin open local.cingcing --panel cingcing --json
"$LAB/private-host" "$CLI" plugin shot local.cingcing --panel cingcing --out "$LAB/logs/desktop-panel.png" --json
"$LAB/private-host" "$CLI" plugin dev request local.cingcing inspect-owner-pilot --data '{"projectId":"pilot-lab"}' --json
"$LAB/private-host" "$CLI" plugin dev request local.cingcing start-owner-pilot --data '{"projectId":"pilot-lab"}' --json
"$LAB/private-host" "$CLI" plugin dev request local.cingcing rehearse-inbound --json
"$LAB/private-host" "$CLI" plugin dev request local.cingcing rehearse-inbound --json
"$LAB/private-host" "$CLI" plugin dev unload "$LAB/candidate" --json
```

核对 writer/IPC 和端口退出后，才使用另一个目录 `$LAB/rollback-host`。此目录由沙箱内薄入口限制秘密和外部操作，再调用原普通包的 default activate/deactivate，Context 制品与候选字节相同。负责人在原隔离桌面 profile（supervisor 48899）按回退目录自己的指纹 `ap1-8b461b76c4d559f83505b95151995b53` 完成加载。宿主返回普通 snapshot，inspect-owner-pilot 返回 unknown_method。卸载前再次核实 Main 55495 是该 supervisor 的原 worker，Context 55499 是其直接子进程，命令行加载 rollback-host/context-worker.mjs。Core PID 锁和 Context SQLite 排他锁均被占用，原物理库仍为 v6，quick_check 为 ok。

实际桌面回退从普通项目的原 sourceKey 查到唯一 Core 消息和 deliveryId，再从 SQLite messages、tasks 联查到与切换后原收件相同的 messageId 和 taskId。负责人留存的桌面加载前 queued/uncertain 基线计数均为 0。卸载前，该入站对应的 Core 投递为 queued。覆盖预先存在的非零 queued/uncertain 记录的迁移测试是在独立副本中完成。证据详见 `logs/owner-rollback-*.json` 及 `logs/rollback-before-unload-verified.json`。

2026-11-22 18:36（UTC+8）收到该路径的真实卸载成功回执。Main 55495 和 Context 55499 均已退出，独立宿主的插件清单已无 local.cingcing。原 worker.lock 消失，端口 49571 可独占监听；对原 .owner.sqlite 成功取得 EXCLUSIVE 事务并回滚。卸载后原数据库设备号和 inode 均与卸载前一致，版本仍为 6，quick_check=ok，foreign_key_check 零行。原投递仍为 queued，原三个 ID 再次联查一致。

| 独立桌面回退收件 | 原 ID |
| --- | --- |
| Core delivery | b038d161-2ec5-4456-a12e-cbdcb9113a6e |
| SQLite message | 96ef5128-0092-4593-8392-132b1bb5cd99 |
| SQLite task | 6cfba5a8-4866-4763-af3f-fdf73f9f4e7c |

卸载前、宿主卸载回执、卸载后验证分别保存在 `logs/rollback-before-unload-verified.json`、`logs/rollback-desktop-unload.json`、`logs/rollback-after-unload-verified.json`。两目录的实际桌面演练已结束。生产秘密命名空间仍需生产切换当次的交接证明。

## 已保留的失败记录

- 初始 serve 未处理嵌套 Chromium 沙箱，GPU 子进程启动失败。修正后 serve 的面板 RPC 通过，但正确的 panel open 和 shot 均明确限桌面端。独立桌面首次没有已选 workspace，添加临时文件夹后成功绘制。此前错误参数和失败 JSON 均在 logs 内保留。
- 首个 fixture 对所有 secrets.get 均返回空。Runtime 尝试补写 token，被演练代理拒绝，进入 drain，面板 handler 随后注销。只修订两个确定的合成 token 读，未放开真实秘密写入。旧 writing 意图保存在原临时 journal 内，验证两旧进程退出且端口可绑定后才归档旧 PID 锁。
- 第一版副本测试在已拒绝初始化的 Context 上调用 close RPC，或竞争两端 IPC disconnect，导致 teardown 失去退出确认。修订版对未初始化子进程断开其私有 IPC，对已成功初始化的实例等待原 close ACK 及原进程 exit；两次失败的候选副本留在 migration/attempt-*。离线 loader 测试最初混用 Node 25 与 Electron 的 advanced 序列化，另一次传入了错误的 panel descriptor，修订后通过。
- 原 UI 给 start-owner-pilot 传 210000 ms，安装版 host 的 plugin.request schema 上限为 120000 ms。本变更使用受支持上限；若耗时的账号核验超出面板截止时间，操作员可查询 starting/后续结果，不自动重新申请登录。
