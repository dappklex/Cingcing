# 原聊天普通发送能恢复同一 provider thread

**Orca 1.4.267 的真实桌面已经跑通原标签恢复。** 在合成回合结清后，只结束其假 provider，保留原标签、宿主和线程记录。操作员回到原标签，输入后续库存问题并点击普通「发送」。从旧进程退出，到重新选中原标签，再到输入完成，日志都没有出现 thread/resume。点击发送之后，宿主启动了新 provider，恢复同一 threadId，再进入 turn/start。退出后的静默期约 177 秒。这次观测不能推断其他宿主操作都不会触发恢复。

## 同一原面板的三次实操

独立可见桌面 PID 78472，原 Orca chat 为 `1b8c05b1-379b-4b36-ac4a-f8115958d1d6`，原 provider thread 为 `d3cb3cb8-9f55-456f-9a62-359085023dc4`。第一轮用户记录三枚螺栓，宿主历史收到回复并显示 done。每次停进程前按 lab 根路径、真实命令行、假 provider 的运行日志及父子关系确认目标，先注册 kqueue，再对该假 provider 发 SIGTERM。每次都收到其本人和 orca-provider-exec 的 NOTE_EXIT。下表 PID 按 supervisor / provider 排列。

| 原记录条件 | 确认退出 | 新进程 | 点击发送后的实际请求与结果 |
| --- | --- | --- | --- |
| 正常存在 | 79110 / 79112 | 80531 / 80532 | thread/resume(原 ID) → turn/start(原 ID)。同一聊天按顺序保存两轮，第二轮普通用户正文要求加两枚，fixture 返回总数五枚，状态 done。 |
| 明确归档 | 80531 / 80532 | 80754 / 80755 | thread/resume(原 ID) 报 archived → thread/unarchive(原 ID) → thread/resume(原 ID) → turn/start(原 ID)，同一聊天完成库存复核。实际会解除归档。 |
| 明确缺记录 | 80754 / 80755 | 80955 / 80956 | thread/resume(原 ID) 报 no rollout found；原聊天显示「Codex 找不到此聊天已保存的对话。请开始新的聊天以继续」。截至清理，没有 thread/start、turn/start 或新 providerId，用户正文仍可显示在聊天历史里。 |

三次界面提交均在可见隔离窗口上通过普通输入框与「发送」按钮完成；核对输入框中的合成正文、原聊天已有答复及宿主历史。启动引导结束后测试窗口曾关闭，使用隔离 CLI 重新显示该桌面、选中原标签后继续。宿主 PID 未变。在另一个全新隔离 profile 中，公开 CLI 给保留的原 chat 发送编排邮件也分别验证了正常、归档、缺记录三种结果。此前 [11 月 22 日演练](2026-11-22-structured-writer-release.md) 还试过关闭标签后的内部消息路径；本轮实操保留原标签。

假 provider 使用文件保存线程和输入列表，并按脚本回复库存问题，用来区分新建与继续。归档与缺记录错误由 fixture 制造。实际宿主决定发哪个请求、是否重试、原聊天怎样呈现。本次没有覆盖真实 Codex 读取损坏记录、账号鉴权、存储锁、模型或全部回退分支。两套隔离宿主均已退出，参与线程请求的 provider 与 supervisor 最终全部退出。真实桌面的 provider、业务和账户均未操作。

## 原负责人最短操作

1. 在正式窗口重核原 chat、原 providerId、原工作区、唯一 rollout 和真实 PID/出生时间。确认原回合已结束，无在途工具、待发消息、自动续跑或业务写入。另行确认原线程记录存在且未归档。
2. 保留原 Orca chat 标签和工作区，仅按已批准流程结束该 provider，观察原 PID 与其 supervisor 的实际退出。等待本人下一条本来就要发送的工作消息。若当前不允许真实模型调用，停在发送前；普通发送会继续进入 turn/start。
3. 本人在原聊天普通发送一次。独立核对新 PID、原 chat、原 providerId、唯一 rollout 和受审 0.172.0 映像，再运行原工作区的无账户 inspect。界面重新可见、消息被记录和线程成功恢复是三个不同观测。缺记录、归档、换 ID、出现替代线程或无法确认进程时停止；保持原绑定。原 Main 的账户见证及 R7 设备登录分别沿原资格和授权检查。

## 可重复的隔离操作

从本工作树生成一个私有 profile，保留 printed LAB 路径。两个终端使用同一 LAB。所有 Orca CLI 操作均从该 profile 下的 lab-cli 进入，其逐次核对私有桌面 PID、runtimeId 与 user-data-dir。

```sh
LAB=$(python3 scripts/fixtures/owner-chat-resume/prepare.py)
echo "$LAB"
cd "$LAB"
./private-host /Applications/Orca.app/Contents/MacOS/Orca --disable-gpu --no-sandbox \
  --use-mock-keychain --password-store=basic "--user-data-dir=$LAB/user-data"
```

```sh
cd "$LAB"
./private-host /Applications/Orca.app/Contents/Resources/bin/orca status --json >logs/status.json
./lab-cli repo add --kind folder --path "$LAB/lab-workspace" --json
./lab-cli agent launch --worktree "path:$LAB/lab-workspace" --agent codex --surface chat \
  --focus --prompt 'Record an initial inventory of three bolts.' --json >logs/launch.json
```

从 logs/launch.json 取得 sessionId，从 logs/provider.jsonl 的 completed 行取得该轮 PID 与 thread。按 sessionId 运行 lab-cli agent read，确认历史含 fixture 答复且为 done。运行 `python3 stop-fixture.py <该轮假-provider-PID>`，保存两项退出回执。

- 正常记录保留 `threads/<thread>`。返回原聊天输入「Add two bolts to the initial inventory and report the total.」，检查日志，再点击发送，核对新 PID、原 ID 和第二轮完成。
- 该轮完成后再次退出其假 provider，将同一文件在临时根内重命名为 `<thread>.archived`，回到原聊天提交一次库存复核。fixture 在 unarchive 时将文件改回原名。
- 再次结清、退出其假 provider，将该文件改名为 `<thread>.missing`。在原聊天提交一次复核，记录错误、线程请求和聊天历史。最后只退出核实属于此实验根的桌面及进程。

本次可见桌面的原始记录保存在 /private/tmp/cingcing-pilot-cutover-nguvv1lj/logs，另一个 profile 为 /private/tmp/cingcing-pilot-cutover-kzsre3z8/logs。两处均是临时目录。持久回执摘录见[隔离实操回执](2026-11-26-original-chat-resume-receipts.json)。
