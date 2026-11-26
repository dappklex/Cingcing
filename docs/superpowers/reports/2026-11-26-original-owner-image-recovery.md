# 原负责人会话的旧映像取证与恢复

**发布门保持关闭。** 2026-11-26 17:08 CST 左右，在本机确认原负责人进程正在运行官方 0.171.0 的签名代码。当前安装为 0.172.0。已有观察器要求进程的映射文件与受审磁盘文件相同，在该进程上按预期返回 `before/OWNER_ACCOUNT_PROCESS_CHANGED`。本次没有产生原负责人当前账户或工作区的四字段见证。

## 原进程的独立证据

| 读取面 | 本次结果 |
| --- | --- |
| 内核进程信息 | `proc_pidinfo(PROC_PIDTBSDINFO)` 给出 PID 26372、父 PID 26371、UID 501，出生时刻为 Unix 时间 1795680025.572793。Orca 将原结构化对话显示为本地 chat。宿主显示上一轮 done 时 PID 仍在。 |
| 文件与存储 | 进程在原项目 cwd，持有原 anchor 指定的唯一 rollout，state/logs SQLite 均在默认 Codex home。其 argv 符合观察器已有的 stock stdio 参数约束。映像 inode 25051157，npm 移走的映射路径和按设备/inode 打开的 /.vol 路径均返回 ENOENT；同设备的当前安装 inode 25872670 可按该方式打开。 |
| 受审原件 | 用 npm 官方 0.171.0-darwin-arm64 发布元数据的 SHA-512 复核缓存包，对包中唯一本机 bin/codex 重算 SHA-256，得到 `fc8d77cf7585aded2b9bc487dad29c4ee2f066123e4e76dd3b17653a8322ce42`。对提取物执行 codesign --verify --strict，Apple 信任链、OpenAI Developer ID 与团队 2DC432GLL2 均通过。 |
| 当前运行映像 | XNU 的只读 CS_OPS_STATUS 返回 0x22010311，含 CS_VALID。CS_OPS_CDHASH 返回 `2c3d0af45d2272e5bb61111fd1270b317f62e354`。CS_OPS_BLOB 返回整个签名 SuperBlob，与该原件 Mach-O 的 LC_CODE_SIGNATURE 中从头到 SuperBlob 声明长度的 **2,321,539 字节逐字节一致**。该块的 SHA-256 为 `4f20cc3ad9b1fd467ab431b9af7eaeaa5d4498e99aeb39512d6f2e5c3fcb0b49`。 |
| 校验边界 | Security.framework 的 SecCodeCopyGuestWithAttributes(pid) 返回 100002，security error 将其解析为 ENOENT。代码目录和签名块能对应官方签名代码；实物在签名块后还有 7037 字节，内核返回的签名块没有该尾部。对原映像 vnode 的全文件 SHA 和新旧 inode 一致性仍缺证。默认控制 socket 归另一 PID。 |

读到原 rollout、默认存储，以及上述内核签名，只能回答「哪份签名代码打开了哪些文件」。当前账户的用户、计划、活动工作区和实际后端仍需要通过原绑定上的只读 RPC 核对。[XNU 操作定义](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/codesign.h) · [官方 0.171.0 发布元数据](https://registry.npmjs.org/@openai%2Fcodex/0.171.0-darwin-arm64)

## 负责人窗口

1. 保留原 Cingcing 结构化 chat 和原 rollout，等负责人当前回合及派工自然结束。由本人确认原项目没有待发或自动续跑消息、活动 writer、登录或审批窗口。Orca 显示 done 后，按下方命令复核；若旧 PID 仍持原 rollout，停在等待状态。本次观测到的就是这种状态。
2. 原进程自然退出后，本人在同一本地 Orca 的 Cingcing 工作区选择**已有**的原 chat。已有入口为会话历史的 **Jump to Original Pane**。它负责导航；单纯显示历史不会证明 provider 已重新连接。若负责人决定主动安排工作区休眠/唤醒，须另行确认该工作区内所有会话可以停用。该动作作用于全工作区，本次没有执行。在窗口中可从侧栏重新打开同一工作区，再选同一 chat。不要发送探针消息或选择继续中断回合。
3. 本机 Orca 1.4.267 的 structured-agent-session-host-assembly-DPWDaWwt.js（SHA-256 `cd12517d0f5735f1a044672a68645709f556266ab3bf281f8d54158285a476af`）在有 resumeThreadId 时调用 thread/resume，并检查返回 threadId。活动 writer 会触发 conversationOpenElsewhere，已归档线程可走 unarchive；缺记录且允许 supersede 时宿主可改建线程。发现归档、缺记录、superseded/new、ID 变化、需要发送正文或重新认证时即停止。未在原对话上实操恢复，不能保证仅激活原面板便会生成新 PID。
4. 在原持久 anchor 上复核 Orca session、providerId、worktree、cwd、终端绑定及 rollout。新 PID 必须属于本机同 UID，出生时间和原进程可区分，stock argv 和默认 state/logs SQLite 符合原约束，且唯一匹配原 rollout。用候选原有 helper 先运行下方 inspect；它只检查制品和进程，不读取账户。若通过，再在同一次有效窗口由带有真正 assertBindingCurrent 的原 Main 做完整观察和消费。若 Main 入口同时会启动认证，则这一步留到已批准的认证窗口。测试夹具的空回调不能代替生产绑定。R7 原生执行器继续走独立制品校验。

### 可重复的无账户检查

在本候选工作树中运行。thread 和 cwd 取自这次独立复核的原项目 anchor；再次使用前须确认该 anchor 仍相同。探针重算已安装文件的完整 SHA，不接受历史文件摘要充当本次进程见证。输出仅含分类状态；只有匹配才退出 0。

```sh
/usr/bin/python3 - <<'PY'
import json, pathlib, subprocess, sys
binary = '/opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex'
release = {'version': '0.172.0', 'sha256': 'f30a99714dc984876864239ef60563949b1e21421a7c9180422f51fd39186bc6'}
reply = json.loads(subprocess.check_output([
    '/usr/bin/python3', str(pathlib.Path('src/owner-codex-account-probe.py').resolve()),
    'inspect', '01a1bf0c-ef92-7281-b395-fe3b3ceef02a', '/Users/shuli/orca/projects/Cingcing',
    binary, json.dumps([release]),
], timeout=12))
matched = set(reply) == {'identity'} and len(reply['identity']) == 64
print('original_process_matched' if matched else reply.get('error', 'invalid_response'))
sys.exit(0 if matched else 1)
PY
```

本次脚本返回 OWNER_ACCOUNT_PROCESS_CHANGED。发布侧仅在进程检查、账户读取、前后原绑定以及一次性消费分别通过时记录当前见证。在旧进程仍存活期间，资格停在签名身份已对应、账户未证明。
