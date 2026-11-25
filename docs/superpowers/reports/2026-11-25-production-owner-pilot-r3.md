# 同项目两轮试运行 · 生产 r3 决策摘要

**当前保持在线。** 2026-11-25 20:56（上海时间）准备快照为 9 个活跃项目、8 个 connected，随后停机前复查为 9/9，目标项目 connected。原发布包 22/22 文件匹配已审查的生产清单，原 Core 锁 PID 2631，SQLite 及其所有权文件唯一可写持有者是其子进程 2680，原物理账本为 v5。目标项目仍有同一范围的两份原始决定，尚无试运行账本绑定。现场授权的账户可见性另待澄清：r2 的卡片回调没有被用于执行停服或授予 r3 权限。

**停机前门禁当前拒绝。** 固定只读挂载路径上的受限执行程序缺失。所需文件大小 481073504 字节、SHA-256 为 `a24817bd593f64eafcbb6ceadd13df8b7837a9b0b497850d44f94ba052e62527`。修订后的 `verify` 先核对发布清单、真实宿主和 writer，再核对受限制品的规范路径、普通可执行文件、长度、完整摘要和只读文件系统。缺失、替换、摘要不符或挂载可写均使命令失败。当前实测为 `STOP BLOCKED … ENOENT`。原构建工作区负责恢复。设备认证尚未开始。

## 用户可在本聊天决定的范围

两个目录都在 `/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-f1b361d-r3/` 下。候选及回退需要各自的宿主批准。

| 项目 | r2 | r3 |
| --- | --- | --- |
| 原宿主 / Main / Context PID | 49352 / 27711 / 27764 | 2554 / 2631 / 2680 |
| 原 runtimeId | `a21bf848-e1cd-4e57-86c9-d14da8b81f38` | `c78e487d-7fb6-49d0-82a8-23af87403edb` |
| candidate · 23 个文件 · Orca contentHash | `2b67b243ae9bb2ce56fade2efb5f77fc99d2b23e3b65490864deef515d446bf4` | `b0ae6ec063e9a7f86ce088983112a14e4532cfd33f2c04ce861c3fd8dbb941f2` |
| rollback · 27 个文件 · Orca contentHash | `4097e2dbb8c8a99a41b0ba1f6d4702128eb6b2aafa1da76fb01dfd9b5bbd2ed1` | `f9f9145e5bd78bfb8632435bfdab998f006af0ddced6f08c9217444d7981c7ce` |
| 完整双包 artifacts.json SHA-256 | `b4ad2e400a4b5d3b02d977a9a4905188e542c91c8bb312bda2b2dcd80f7ff0a2` | `0615b77b3e7fc8a3e104a0482276e459ddcd7dc5e0f5c4529d7f500d180ee677` |

两包各自仅有 `main.mjs` 的一行编译期现场绑定改变。已逐字节比较该行以外的完整 Main，其他 22/26 个文件也分别相同。绑定更新了宿主代际、前任 PID、发布路径及文件系统身份；Core 目录、SQLite、原批准目录的 inode 和创建时间相同，重启后的设备号从 16777233 变为 16777234。业务基线仍为 `f1b361d`。原包、r2、r3 的 manifest 权限相同，均为 trusted-worker，具备工作区读取/写入、Agent 读取/启动、终端读取/发送和本插件加密秘密存储权限。非激活 inspect 均返回 valid；没有索取或使用 production dev-load 的 ap1 指纹。

建议用户在本聊天二选一：**继续在线、暂缓切换**；或**待精确制品恢复、停机前 verify 全部通过后，批准上述两个 r3 目录、内容和权限，并与负责人约定维护窗口**。r2 卡片、口头提及的旧指纹及 inspect 的 contentHash 均不能代替生产宿主针对 r3 各目录返回的实际指纹。窗口仍涉及 9 项目暂停并重连，建议负责人预留 10–15 分钟；实际授权等待和外部连接恢复没有固定上限。停机前任何一项未获确认就保持在线。

## 回退证据

- 候选从未进入：原 v5 普通程序打开原物理 v5 库。候选授权 pending/rejected 也可选此分支，但回退目录自身仍需独立授权。
- 候选已进入并写入 v6：先结束试运行、核实真实 writer 退出及原回执结算，再由 v6 兼容的普通入口打开同一物理库。新收件、登录意图、提交、queued/uncertain 按原 ID 对账。存在启动意图而缺 writer 记录、出现孤儿或部分迁移时自动回退拒绝，不覆盖旧备份。
- r2 已有的实际安装版 loader 双分支结果保存为 `prior-r2-installed-loader.log`。本轮把 r3 两包复制到私有目录，使用原 v5 备份的副本、模拟宿主观察以及实际封存和对账脚本复核，两支均通过。v6 分支保留了新增一条 Core 收件和各一条 queued、uncertain 投递。同文件 v5/v6、原来源 ID 的结果在 `rollback-validation.json`。本轮没有加载 r3 插件，未声称再次完成真实桌面回退。

发布根 `RELEASE.md` 给出绑定新现场的完整命令。`verify-packages` 只用于检查包字节；负责人停机前必须执行 `verify` 并检查退出码。该命令只读，成功也不构成用户授权。r2 发布根保留原样。
