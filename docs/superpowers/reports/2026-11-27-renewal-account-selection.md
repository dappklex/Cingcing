# R11 的账户与远端工作区由本人本次选定

**R10 没有留下足以证明历史远端身份的授权锚点。** 原私聊卡与回调、Core operation、费用批准、物理 SQLite、设备登录意图、原生退出及零提交均可关联。卡的文字没有账户哈希或邮箱，Core operation 保存项目、绑定、来源和前序摘要，SQLite 的 workspace 是本地目录。R10 发布目录的 site、准备记录、writer、指令投递及历史回执摘要都不包含完整身份四元组。原观察器的一次性 witness 在 Main 的内存中消费。项目目录、负责人本机线程和发布 scopeDigest 都不能补足这个缺口。本次没有读取当前真实账户来推定 R10 的账户。

## 一次新私聊确认

面板准备指令时，受信观察器对原负责人线程核对活动账户会话、account/read 和前后工作区选择。面板显示已核验邮箱、套餐、远端工作区名称（若有）、完整工作区 ID、服务 origin 和一次性范围码。指令只含掩码账户、工作区尾号或面板提示、范围码，以及原有的 120 秒一次性标记。用户确认面板信息后，在原负责人私聊一次发回完整指令与新的第一轮正文。重新准备会重新观察；身份变化会更换标记。

沿用原 R10 费用卡、同一项目和私聊、gpt-6.1-sol、订阅读取、两次模型提交总额。原 R10 登录及 R9 未知回执均保留。新 Core 授权记录的 confirmedAccountScope 是带随机盐的 SHA-256，承诺稳定用户 ID 摘要、远端 workspace ID、backend origin、planType，并绑定原费用批准、项目与前序证据。Core 的真实入站来源、操作 ID 以及 SQLite 的不可改写后继记录均关联到这份承诺。明文身份标签和完整账户见证不进入 Core 或 SQLite。旧格式记录仍可读；它不能通过本版额外登录的 reservation 校验。

## 选择和执行边界

1. 用户选择时记录本次观察。私聊回到原绑定后重新观察，比较身份、可见标签及原进程身份。改变用户、远端工作区、服务 origin 或套餐任一项都会使指令失效。此时尚未发布新 operation，也没有登录意图，用户可重新准备。
2. 原 worker 完成启动策略检查后，通过原 fork 要求 Main 再次复验所选范围，等待本次 run、stage、nonce 对应的答复。SQLite 在写出设备登录前的同一事务内，用原 declaration 的身份见证复算已提交的 scopeDigest，核对成功才占用额外登录。复验等待受原 grant 截止和撤销约束。
3. 用户完成设备认证后，原生 account/read 必须匹配本次选定的用户、工作区、origin 和套餐。随后原 worker 在开线程前要求 Main 再复验当前负责人选择。不同的隔离身份或已切换的负责人选择都不能开模型线程。已经写出的设备登录继续计入用量。
4. 两次模型提交各自在准备和写入 submission 前再复验本机当前选择，使用同一个 run 的顺序检查和一次性回复。首轮真实发送回执开放第二轮后切换账户，第二条新输入也不会产生第二笔提交。
5. 一次性操作已发布后再遇范围变化，显示本次停止，保留真实消费；旧命令不能恢复或重选身份。后续选择需负责人先核对已用额度。本实现做阶段性核验，不声称能记录两次观测间短暂切换又切回的外部账号历史。

## 隔离验证

固定受限 v5、原 Context fork、临时 Core/SQLite 与合成账号，7 个独立场景通过。测试令 R10 的历史观察与新选范围不同，只有本人新指令才能启动。确认前分别替换用户、远端工作区、origin、套餐时均为零新增登录；原命令重放被拒绝。登录写出前切换选择，实际 login/thread/turn 写次数均不增加；认证后切换本机选择或选择了错误的隔离工作区，保留 1 个新登录、零新增 session/turn。首轮已送达后切换账户，第二笔模型提交被挡住，第一份回执保留。匹配时两份模型终态和原发送回执分别确认，同一费用上限未增加。慢 403、无回复以及重新启动后的拒绝规则也通过。7 个 JS 回归文件 235/235，Python 观察器 7/7，临时发布样本的已启动和未启动回退都通过。验证未发起真实认证、模型提交或飞书业务发送。

```sh
/usr/bin/caffeinate -i node --test --test-concurrency=1 --test-timeout=85000 --test-name-pattern 'one independent login renewal|renewal fences a changed owner|renewal refuses a new isolated workspace|renewed login waits for the isolated|renewed login timeout keeps' test/prompt-integration.test.mjs
node --test test/owner-codex-account-observer.test.mjs test/managed-interactive-auth-protocol.test.mjs
python3 test/owner-codex-account-probe.test.py
```

脱敏核查与测试日志在本工作树 `.superpowers/evidence/r11-selection/`。旧候选不能用于这项新授权；须先完成本提交的独立复审及配对包复验。
