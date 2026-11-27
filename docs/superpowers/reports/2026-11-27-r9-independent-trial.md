# R9 之后的独立两轮验收

独立入口为项目面板的「准备独立两轮试验」，对应 `prepare-independent-owner-pilot({projectId})`。源码已整合 `f228e94` 的传输修复。正式发布器在 `prepare-after-r9` 检查此提交的祖先关系、原 R9 候选与回退包清单、原 writer 和物理 SQLite 身份。

原项目卡 `20b76786-523f-4b73-80a4-6a328ad97182` 已由本人选择 `approve_independent_two_turns`。在原 Core 的只读快照上运行产品的决定匹配函数，核对到原卡发送记录、原私聊回调、原 owner、绑定和事件，选择在有效期内。旧终端的转交通知未送达。产品在准备和选入时重新核对这些记录。原 R9 的一次提交、一次接纳、未知终态均留在原账。新试验使用独立批准和费用标识，限一次临时登录、两次模型提交、每轮一次答复。

## 正式操作

以下命令供协调者在正式切换窗口使用。当前交付仅运行了临时演练。

1. 从包含本报告及修复提交的干净工作树准备配对包。使用新的发布目录，在原九个项目与原 R9 writer 仍可核对时执行：

   ```sh
   G=scripts/stage-owner-pilot.mjs
   O=/Applications/Orca.app/Contents/Resources/bin/orca
   P=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r9
   R=$(dirname "$P")/owner-pilot-independent-20b76786
   node "$G" prepare-after-r9 "$R"
   node "$G" verify-packages "$R"
   node "$G" verify "$R"
   ```

2. 在宿主卸载 R9，确认原 Main/Context 退出、原插件登记清除、单写锁、端口及 SQLite 写句柄释放。将原 R9 candidate 目录归档到 R9 自己的 retired-pilot-root，原路径保留同一份 CLI 桥。核实管理员条件后封存、加载并记录唯一新 writer：

   ```sh
   "$O" plugin dev unload "$P/candidate" --environment local --json
   # 核对原 writer 的实际退出回执后继续
   test ! -e "$P/retired-pilot-root" && mv "$P/candidate" "$P/retired-pilot-root"
   mkdir -m 700 "$P/candidate"
   install -m 600 "$P/retired-pilot-root/cli.mjs" "$P/candidate/cli.mjs"
   node "$G" seal-rollback "$P"
   node "$G" seal "$R" --stable-administrator-inputs --no-independent-config-server
   "$O" plugin dev load "$R/candidate" --environment local --json
   node "$G" record-candidate "$R"
   ```

   宿主若要求安装指纹批准，使用该次加载返回的指纹。异常时按原配对回退流程核对 writer、归档本次 candidate、封存本次 postpilot-backup，从本次 rollback 加载并执行 `node "$G" reconcile "$R"`。已开始与未开始两种回退都使用当前原物理库。

3. 负责人在同项目点「准备独立两轮试验」，从原私聊发一条全新的消息：第一行完整粘贴返回的 120 秒指令，换行写第一轮正文。负责人本人完成同账户、同工作区的临时设备认证。只有第一轮出现真实、独立的飞书送达回执，面板才显示第二轮前缀。负责人用全新消息及该前缀发送第二轮正文。两轮最后分别核对 dispatch、submission、accepted、terminal 及飞书 external message ID。

## 本地验收

- 临时环境使用产品 Main、单写 Context 和 SQLite，负责人私聊、设备认证、模型与飞书 SDK 均由本地 fixture 提供。复现 R5、R7、R8、R9 的原顺序。新版 fixture 在其临时库内还原 R9 当时保存的粗粒度故障码，然后核验双进程退出、停止回执与接纳回执归属、原 session 已释放、无旧 writer 或 workspace 占用。
- 新卡 pending、offline_only、过期、代选、错误私聊与旧来源均被拒绝。旧零提交接替入口继续拒绝 R9。原合成卡批准后，第一笔送达前没有第二轮标记。两次独立提交获两份新送达回执；旧未知回合的整行保持一致。关停和重启后无法再次开立该试验或重投旧来源。
- 验证了首轮 SDK 误返原授权卡外部消息 ID：修前该投递错误成为 sent。修后 Main 在原 Core 写队列内检查既有消息、决定、路由来源、限额通知和本次 outbox 的 ID 记录，再向 Context 发布完成元数据。只有 SQLite 的发送回执事务可以确认 sent。另一个同应用项目只有 SQLite 留下 ID 的场景，在 Context 的事务内结成 uncertain/INVALID_RESPONSE。两种冲突都保留已尝试发送，零发送回执、无第二轮、重启无补发。合法迟到回执在原 attempt 上收尾；已结束的试验无法重新开放第二轮。
- 配对演练使用原 R9 发布清单与原库的临时副本、合成宿主进程和登记回执，覆盖准备、校验、封存、候选已启动及未启动回退。正式环境仍待协调者切换，以及负责人提交两条新业务输入。

复跑命令：

```sh
node --test --test-name-pattern='independent R9' test/prompt-integration.test.mjs
P=/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r9
python3 scripts/fixtures/verify-r7-partial-handoff.py "$P"
python3 scripts/fixtures/verify-r7-partial-handoff.py "$P" --unstarted
```

独立复审已在 `afa4a1c` 关闭原卡 ID 冲突阻断。复审运行四项独立试验集成用例及 78 项回归，并验证了同一 attempt 幂等、并发和同库回退。工作树另运行回执协议、存储、发送器、Main 来源及 executor 回归 178 项，全部通过。
