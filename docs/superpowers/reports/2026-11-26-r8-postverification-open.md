# R8 账户核验后打开线程失败

## 现场能证明的范围

2026-11-26 北京时间 18:15:13，只读核对 R8 站点登记的 SQLite 文件身份、Core 状态及项目。读取期间这两个文件的 stat 未变化，SQLite 无 WAL 或回滚日志。依次核对 Core 的 successor 和 renewal operation、前序 dispatch/enrollment、approval、sourceKey 与 SQLite 的 operation、owner_source、conversation、task、login intent 和 launch。续办的前序就是上一条后继 dispatch。

| 关联 | 原 dispatch 摘要前 12 位 | 保留阶段 | 本次登录意图 | launch / 两个子进程 |
| --- | --- | --- | --- | --- |
| 首次后继 | d19645db7628 | queued / store_unavailable | 匹配同一 launch | stopped 有回执，probe、app-server 各有退出回执 |
| R8 续办 | a860ea1652e9 | queued / auth_postverification_open_failed | 匹配同一 launch | stopped 有回执，probe、app-server 各有退出回执 |

累计 2 个登录意图。owned_sessions、managed_turns、managed_outbox、managed_deliveries 各 0。两条 dispatch 的 session、launch 字段均为空。负责人在其他消息上收到的通用提示不属于上述回执链。

R8 仅在已记账且原账户核验成功、底层 open promise 随后拒绝时保留这个阶段码。原 retain 在开启进程和记账前完成。成功句柄的最终 bind 回调与 SQLite 建立会话、关联 dispatch 在这个拒绝分支之外。现场没有逐帧记录，无法据此指定失败的 RPC、断言或服务端返回值。

## 受控实程序复现

- 使用 R8 制品目录中 worker 的逐字节副本，SHA-256 为 `2696c9b19c773c22f90793625335acca47a529e62c5c21f6ce87c70afd8e0470`，与该版 artifacts.json 一致。使用只读挂载的受限 v5，481106512 字节，SHA-256 为 `2a46804752d7722bb3f1b321e77ea36b6f2abfc71e490e457e995854cccce62f`。所有试验输入和 SQLite 都是临时合成数据。
- 原 Main、Context fork 和 Context MCP 均参加试验。仅设备、账户回执用本地替身；原生进程读取真实私有配置、调用实际 MCP HTTP 和 thread/start。进程沙盒仅允许测试分配的本机 MCP 端口。另一次原生 OAuth/账户与 MCP 均指向本机替身的试验，独立确认该版本建线程前后的状态形状。
- 未修改的 R8 在核验后首次读取全量 inventory，返回 null runtimeStatus、0 个工具；没有 thread/start，落库阶段码与生产相同。给同一 worker 副本增加只记录方法、参数键和 HTTP 状态的观测，见 initialize 200、initialized 202，接着 tools/list 携带标准 _meta.progressToken，原 Context 回 HTTP 400。这是本地复现的第一处拒绝。
- 只兼容 tools/list 之后，原生继续探测 resources/templates/list、resources/list，两者均收到 HTTP 400；保留原超时的全链没有等到 inventory 应答。让原 SDK 处理这两个探测后，它分别返回已认证的 JSON-RPC -32601 空能力错误。仅应用此 HTTP 修复到 R8 副本，原生返回 2 个工具，旧控制器仍拒绝 null，尚未发出 thread/start。
- 固定 v5 对未指定 threadId 的查询返回显式 null。上游 app-server-protocol/src/protocol/v2/mcp.rs 的 runtime_status 是 Option，app-server/src/request_processors/mcp_processor.rs 从指定线程取连接状态。本次只在该受限 profile 的建线程前检查接受显式 null。工具名、原始 schema、标注、MCP 服务及认证来源仍须匹配，建线程后必须由指定线程返回 connected。
- 两处修复后，真实原生线程 RPC 返回，前、后 inventory 分别为 [null,2] 和 [connected,2]。SQLite 收到创建与契约回执并完成原 dispatch/session/launch 关联。测试库的提交前触发器在首个 managed_turns 插入前主动中止；因此这里的 store_unavailable 是预置停止点。模型请求和新增 SDK 发送均为 0。

## 定向复验

从工作树运行，使用 Node 24+、已安装项目依赖和已挂载的受审 macOS 制品。务必区分实际通过与制品未挂载时的 skip。

```sh
node --test --test-name-pattern 'verified original fork opens' test/prompt-integration.test.mjs
node --test --test-name-pattern 'native full inventory' test/context-mcp-http.test.mjs
node --test --test-name-pattern 'charged fork retains redacted authentication cause: (pre-inventory-rejected|thread-rejected|missing-thread-status|invalid-thread|invalid-pre-inventory)' test/context-worker-interactive-auth.test.mjs
```

新增持久诊断区分父回执、已核验策略检查、建线程前目录 RPC/内容、Context 配置、thread/start RPC/契约、线程目录 RPC/内容和 ready 事件。原先的授权过期、撤权与认证端明确失败优先于这些阶段。仅存固定标签，原始服务端异常和账户字段不入库。五个有因果故障的 fork 用例均核对原库中的固定阶段、1 次已记账登录、0 次模型提交。

## 验证结果及限制

精确制品的正例通过。HTTP 兼容与拒绝测试通过，五个定向故障同一次运行 5/5 通过。开发期间另一次强制 stdio 子进程退出的探索运行被取消，未据此确认进程退出分支。三文件串行扩展回归当次记录 180 通过、10 失败、2 取消。系统电源日志显示测试期间反复进入 Maintenance Sleep / DarkWake，部分正常按秒运行的用例历时 9–17 分钟。末次八项联合运行 7 通过，thread-rejected 用例在 admitted 状态跨越 645 秒后超过夹具的 8 秒观察窗；同一用例在此前 5/5 的定向运行中实测通过。发布前应在持续唤醒的宿主复核扩展回归。未调整测试或生产限时。

可供本机复审的原始日志位于 `/private/tmp/cingcing-43750ac6.yYHGlPuG`：`retained.json`、`r8-original.log`、`r8-unmodified-http.jsonl`、`r8-http-only.log`、`native-final.log`、`diagnostics-selected.log`、`regression.log`、`focused-final.log`。临时目录丢失后，提交内的实程序用例仍可用上节命令复跑。

## 恢复边界

可先在离线候选重新构建 Context worker 并复跑上述实程序测试。生产已有两次登录意图，两次都关联到已停止的 launch。旧 dispatch 没有可继续使用的会话或进程。再次使用生产设备登录需要单独的新授权、全新负责人输入及新账本关联。此修复没有重开或返还已消费额度。

## 11 月 27 日主线独立复验

复验对象为 `c4a17a2`。每个长测试命令通过 `caffeinate -i` 持有临时唤醒断言，并设置外层截止。MCP 上下文测试 136/136。另一组在 109 项通过后出现文件级取消；Orca 重启后保留已完成结果，续办与绑定用例 10/10，其余未完成的面板集成用例 27/27。昨晚报错的工作区、工具目录、线程拒绝和临近截止等路径均有通过记录。分次复验未执行仓库全量测试。

从该提交的独立源码副本构建 Context，通过原生开线程用例 1/1，无跳过。实际受限制品发起 thread/start，之前返回两个工具和空的线程状态，之后在指定线程返回两个工具和 connected。生产账本只读核查仍为两次历史登录意图、零个已建会话、零次模型提交及零份试验发送回执。下一次真实试跑须独立取得新授权；本次仅验证到首次模型提交之前。
