# 关闭原聊天后，宿主仍可重启同线程 writer

**Orca 1.4.267 能对精确的 structured session 执行关闭，macOS 可观察原 provider 及其 supervisor 真正退出；这两项证据仍不足以启用生产交接。** 在原进程已退出、继任终端已接收输入的情况下，已关闭聊天的一个新宿主输入实际启动了另一个 app-server，后者恢复同一测试 thread 并进入 turn/start。当前未找到可由插件取得、并能在宿主准入处排除这种重新启动的租约。

## 实验边界

使用已验证的 `scripts/prepare-owner-pilot-profile.py` 生成**全新**临时根。桌面 supervisor PID 82066，独立 runtimeId `0e92a7e5-00d9-4a14-aadc-3792fa35157c`。每次 CLI 操作先经同一私有 runner 核实这两项；精确 session RPC 也核对独立 runtimeId、目标 workspace、sessionId 及允许的 fixture 操作。HOME、TMPDIR、Orca 用户数据及合成工作区均在临时根下，先前演练里的任何用户数据副本都没有复用。沿用 Seatbelt 的真实 HOME、Keychain 和外部网络限制，追加拒读/执行已安装的真实 Codex 包，PATH 首项为临时 bin，实际 provider 命令行指向该目录。没有登录、真实模型、真实飞书、生产插件或用户会话操作。

先用公开 `agent launch --surface chat` 在独立工作区启动一次测试。fake Codex 是由真实 Orca 发起的 stdio 进程，记录生成/恢复的 threadId、原 PID、PPID 及收到的 RPC 方法；有界 history 只投影身份、fence、working 和 submission 状态。原真实桌面/原终端不在任何测试写入选择器中。

## 观测次序

| 操作 | 独立证据 |
| --- | --- |
| 启动测试聊天 | `launch.json` 给出 chat `9d9e99dc-a011-4f86-a8fc-bbc146d200eb`。fake 收到 thread/start 和 turn/start；host history 给出 `session_id:4085ad8c-040d-4edf-8b55-ba0924ef0713`、fence 2、working=false。 |
| 精确关闭及退出 | 公开 CLI 此版本提供 chat rename，插件 terminal.close 目标为 terminal。演练使用安装版客户端内部 `agentSession.close({sessionId})`，返回 `{ok:true}`。关闭前先对照 fake 的实际启动记录、父子关系和命令行，再向 kqueue 登记该 provider 82787 和 orca-provider-exec 82786 的 NOTE_EXIT。两个独立事件均抵达；agent.show 的 places 随后为空。 |
| 原线程终端收件 | 在同一隔离工作区用公开 terminal create 启动 fixture 的 `resume <原 threadId>`。继任 PID 83220，真实 terminal handle 为 `term_70620bf4-797b-4208-b851-8b01c813fb56`。核实 exact handle、incarnation 和物理 fake 命令行后发送一个合成标记，公开 terminal send 返回 input_accepted 及 requestId `dee28dfa-88d8-41c9-97d3-524e8a2ca690`；该 PID 的 stdin 观察也记录了同一标记和原 threadId。 |
| 尝试用普通编排邮件唤醒 | 一次公开 `orchestration send` 只针对上述合成聊天。宿主返回 `session_caller_not_live` 并说明聊天已关闭、未发送。这个拒绝只涵盖该邮件入口。 |
| 反例：原 session 的另一条宿主准入路径 | 结构化页已移除，history 仍可读取同一 thread、当前 fence 3。隔离客户端用新的合成操作 ID 和正确正文指纹对同一 session 执行一次安装版内部 `agentSession.send`。原操作 `1795345965129-53ae38bf93d14302b4a11c0d73c03bed` 返回 pending。后续不是仅凭该返回判断：新 supervisor 83477 启动 fake app-server 83478，provider 日志实际观察到 **thread/resume → 同一 threadId → turn/start**。原继任终端 PID 83220 当时仍运行；`overlap.json` 保存三者同一观察窗口的 OS 进程记录。在此之后，宿主 history 的 fence 为 4，标签列表仍仅显示终端。 |

这个反例针对宿主能否排他移交原线程的承诺。两条路径实际都进入了各自的 fake writer。没有由此推断真实 Codex 账户、存储锁或模型是否还会拒绝第二个写者。fake 的历史 submission 行最终是 unknown，实验未将 pending 或 unknown 计作业务成功，也没有在真实聊天验证内部写接口。两个 fake turn 使用合成 turn ID；两阶段的独立性由新的 PID、宿主操作 ID 和不同时间的原始 RPC 记录辨认。

第一次终端创建将 shell 写成 `/bin/sh`，CLI 明确以 invalid_argument 拒绝。保留原错误后，以默认 shell 和精确绝对 fake 命令创建成功。fake 对可选 skills/extraRoots 与 MCP 能力探测的部分请求返回不支持，宿主仍进入原 thread/start。实验后仅关闭本次合成聊天和继任终端，后者返回 ptyKilled=true；按独立目录和 PID 核实并退出该桌面及残留 daemon/crashpad。原 provider、原 supervisor、继任 PID、再启动 provider/supervisor、独立桌面及两个辅助进程的清理核对均已完成。

## 对负责人操作的含义

- **当前原项目**可以继续在已核实的原结构化聊天人工工作。不要以 close ACK、原 PID 的 NOTE_EXIT、邮件拒收或标签消失作为启用生产 future-only 切换的许可。现有临时 Store 的两阶段保护仍可用于离线验证。
- **可以立即做的其他试运行**是独立试验项目/工作区、独立状态及全新 provider thread，从第一条输入就绑定唯一可写 PTY，运行受控 provider 或已另行授权的专用试运行。这个范围不需要转移已有生产 thread，也不保留与原生产线程共写的入口。若选择历史副本/fork，应明确采用新的 providerId，核对新目标并取得单独授权。
- **真正的同线程交接依赖**是由掌握 chat 与 PTY 两端的宿主或统一受信启动器提供定向 retire-and-drain，并在同一 thread 的所有后续启动/恢复/发送入口检查独占代次。原 writer 和相关物理工作退出后，向指定继任 PTY（精确 workspace、handle、PTY、incarnation）授予新代次，重启后仍能拒绝旧 session 或先撤销继任者。该来源才可能为已合入的 Cingcing `acquire` 提供可审查租约。本次没有新增模拟布尔许可。也无需用户现在关闭原聊天。

## 原始证据复核

临时实验根为 `/private/tmp/cingcing-pilot-cutover-3q3bv09r`；仅 `logs/` 和实验脚本参与复核。本命令离线检查已有记录，不会启动任何宿主或 writer：

```sh
python3 scripts/verify-owner-writer-rehearsal.py /private/tmp/cingcing-pilot-cutover-3q3bv09r
```

`logs/provider.jsonl` SHA-256 为 `48871c41c9efe033969d173010e8299bb3d9756826c1143e32f1fd6013bdc405`，`logs/exit.json` 为 `7d2fe199f1a02dbb94769241df6aca0e4f68e55fe696719e3a084fc5631e8ca6`，`logs/overlap.json` 为 `c08f38a31faa546e68533b0d0702650e8cf90e83d82b3fa085f75858743a9adb`。该检查器验证本次实验的证据关系，不签发生产授权。
