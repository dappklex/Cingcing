# INBOUND-IMAGE-01：原消息绑定的私有图片服务设计

状态：经 root/独立审查反馈修订的设计，不是实施或上线证明。调查基线为本 worktree
`246134d`（含 root `216ad40`）；不推断其后部署版本的现场行为。
本文没有读取真实消息、状态、凭证或模型配置，没有下载、推理、构建或部署。
SDK 来源是已安装且 package.json 锁定的官方 `@larksuiteoapi/node-sdk@1.76.0`。

## 1. 决策与可交付边界

推荐一个 **host-owned InboundImageService**：主进程持有现有 authority tracker、
项目 connection 与入站 source anchor；该服务负责原消息复核、资源下载、私有
catalog/cache、授权读取和租约。复用 `createAuthorityTracker(store)` 的不回退 epoch，
不复制授权 tracker，不给 ContextService 子进程 app secret/tenant token。

分两次验收，均在本设计批准后的实施计划中安排：

1. **A：缓存与只读图片工具基础。** 已授权入站图片可观察、验证、缓存；独立的
   host 只读 MCP 图片服务器可用假 grant/假 SDK 验收。默认不启用其生产 endpoint，
   不向现有 provider 声明工具，不创建图片执行任务，不改变“未投递”事实。
   离线 fixture、代码和普通只读研究无需反复请求用户许可；真实账户/scope/费用及
   外部效果决策由 root 负责。生产激活前核对下文技术 gate。已有 ContextService 两工具
   的名字、文本 schema、scope 与 HTTP/MCP 私有管理边界保持原样。
2. **B：结构化图片输入。** multipart canonical ledger、受众独立的受管 session、
   明确视觉能力、同一回合图片项的 provider 接受证据全部完成后，才允许图片提交。
   A 成功不能解锁 B；当前 `images=false` 和无生产授权的 managed 默认门保持关闭。

比较过的替代：在 terminal 文本中放图片路径不能证明图片进入 provider；把缓存与
   app 凭证搬进现有 ContextService 子进程则扩大凭证面，并缺少 host authority
   同步撤权契约。故不采用这两条路线。未来 B 优先使用受管结构化图片输入；只读
   MCP 图片读取是可选消费途径，不用模型“是否愿意调用工具”保证当前任务图片完整性。

## 2. 当前证据与不可误读的能力

| 边界 | 本地源码证据 | 设计结论 |
| --- | --- | --- |
| 事件规范化 | `src/feishu-inbound.mjs:partsFor/parseFeishuInbound` 校验 image_key，但公开 parts 仅留 `{type:"image",index}`；post 保留图文顺序与 unsupported 节点 | 当前没有可用的持久下载 key；不得从面板输入 key 补全 |
| 路由 | `src/runtime.mjs:incomingMedia` 在授权后记录 `kind:"inbound-media"`、unsupported summary，不入文本执行；`incoming` 对媒体先分流 | 已收到媒体不等于已投递；caption 不得单独悄悄执行 |
| canonical ledger | `src/conversation-store.mjs:#append` 要求非空 body，`prepareTurn` 仅快照 current.body/references；v4 无图片实体 | image-only 与多图快照需要另行审查的 schema/准入扩展 |
| 文本桥 | `src/context-journal.mjs:record` 仅传 body；`src/orca.mjs` terminal text 输入 | 图片标记、路径文字、OCR 摘要都不是图片输入证据 |
| 工具 | `src/context-tools.mjs` 仅 conversation_read/message_get，结果仅 text/structuredContent；`context-service.mjs:grant` 绑定 project/channel/agent/canReadPeers | 现有 grant 没有 mediaRef、target/session generation 或图片读权 |
| MCP guard | `src/codex-context-mcp.mjs` 固定单服务器、两工具名及 schema；`src/context-mcp-http.mjs` 总回复 1,048,576 字节 | 添加 image_read 必须有独立版本的工具/能力验收，不能偷偷修改 inventory |
| provider | `src/codex-managed.mjs:buildCodexInput` 能生成 localImage，但 `submit` 明确拒绝任何非 text；capabilities.images=false；`managed-provider-config.mjs:assertCapabilities` 要求 false | 序列化器接受路径不等于 session 可提交图片；不能把已有 auth/model 当成视觉支持 |
| 授权 | `src/authority-tracker.mjs` proof 是本进程 WeakMap opaque 对象；owner/app/brand/allowlist/target/bindingRevision 的每次提交替换 epoch | 重授权恢复原字段也不能复用旧 grant；proof 不可序列化成 IPC 参数 |

先前 `docs/inbound-media-investigation.md` 中“接收只认 text”的诊断已被第一阶段 parser
和可观察阻塞替代；其“尚无完整媒体/provider 通路”的结论仍成立。本文以源码为准。

## 3. 官方已安装 SDK 的确切下载链

已检查 `types/index.d.ts:269376–269402` 与 `lib/index.js:67718–67773`：

```js
// 只在固定项目 connection 的 SDK closure 内调用；参数不来自工具。
client.im.message.get({
  path: { message_id: originalMessageId },
  params: { user_id_type: "open_id" }
});
client.im.messageResource.get({
  path: { message_id: originalMessageId, file_key: verifiedImageKey },
  params: { type: "image" }
});
// 返回 { getReadableStream(): Readable, headers, writeFile() }；只使用前者。
```

图片的 image_key 填资源 API 通用 path.file_key 位。SDK 实际发出固定 domain 下的
`GET /open-apis/im/v1/messages/:message_id/resources/:file_key`，responseType 为 stream。
`Client.formatPayload`（lib:100742–100785）通过该 app 的 TokenManager 加入鉴权；
禁止调用者提供 Authorization/withTenantToken/options、URL、domain 或重定向目标。
官方描述见 [消息资源接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-resource/get)，本次依据上述随包类型及实现，未访问远端。

SDK 注释明确：机器人必须与原消息同会话；平台资源上限 100 MB；表情、合并转发
子消息、卡片资源不支持，部分类型返回 234043。不调用 `im.image.get`：它只用于
当前机器人自己上传的消息图片（types:269118）；不调用 Drive 或猜测 chat endpoint。
实际租户已授权的最小读取 scope 尚无证据，不能由现有 permission 模板推断。

**取消缺口：** 此方法的 `IRequestOptions$1`（types:57）只有 lark/params/data/headers，
其生成代码不转发 signal/timeout。`FeishuConnection.call` 仅限制 Promise 等待，不
限制后续流。A 的实现必须新增固定资源路径的专用 SDK HttpInstance 包装：只拦截
该精确 GET，将受信内部 request nonce 对应的 AbortController 传给底层传输，禁止
重定向、自动重试和凭证跨域转发；用延迟响应/流销毁测试证明真正取消。内部 nonce
须在包装层剥离，不发送给飞书。若锁定 SDK 的类型/transport 不支持此包装，则
资源下载 gate 继续关闭，不能用 Promise.race 假装请求已终止。晚到流必须销毁，
并在资源槽未确认释放时保持占用；不启动替代重试叠加后台请求。
TokenManager 的鉴权预请求也可能先于资源 GET 等待；若其取消无法证实，deadline 后
保持 transport_unconfirmed/占槽，不把该等待误报为已取消的资源流。

## 4. 原消息、资源版本与受众证明

新建服务内部 `MediaBinding`，不暴露到任何模型/面板参数：

```text
{ authorityProof, exactConnection, appId, brand, tenantId?, botId?,
  localInboundId, sourceMessageId, sourceEventId, sourceChatId, chatType,
  actorId, sourceGeneration, manifestMac, audienceId, targetId,
  bindingRevision, routingProof, agentId, sessionId, sessionGeneration }
```

只从**已通过现有入站授权的**同项目 persisted inbound-media 行创建 binding。
明确 p2p 才可建立 private:chatId 受众；group 必须当前 allowlist、当前 owner、事件
原生 bot mention 及 group:chatId 受众。不通过同名机器人/正文 @/桌面当前目标猜身份。
app/bot sender、comment/card、recovered legacy、未知 chatType 不进入本期缓存准入。
群转发进私聊也不能复用群 mediaRef；includePeers 不能扩大图片读权。

新增 parser 内部提取器从同一已验证 receive_v1 内容返回 `{canonical, privateManifest}`；
公开 canonical 继续无 key。privateManifest 只在 host 闭包存活，按图片顺序包含 raw
key；不得写 source/state/snapshot/journal/日志。服务为规范化的原消息语义（类型、
图文顺序、文本、每图 key）生成 keyed HMAC，持久化**私有** manifestMac 与版本，随后
丢弃 raw key。主 store 入站提交与 catalog/HMAC 提交不是一个事务：若在两者之间
崩溃，该 anchor 永久记为 anchor_unavailable；重启不得用 message.get 的当前内容
发明入站时的 manifest，也不接受调用者补 key。catalog 只接纳本进程亲自观察且与
已提交入站行一致的 manifest。host-only captureReceive 在该事件提交前保存 opaque
witness/MAC（无 key），同步 commit observer 验证随后新提交的完整 anchor；observe
消费同一 witness。启动时已有行、任意 operator 补数据或重复旧事件没有新 witness。captureReceive 必须在
Store 提交前同步、持久预占唯一 `(project,app,originalMessageId)`；绑定 eventId、MAC、
完整 canonical 和不可变 routing proof。相同 pending source 恰好一个 witness，只有
同一仍有效 proof 和完全相同事件/内容才可复用；冲突使身份立即 absorbing unavailable，
即使两次 observe 逆序也不能发布任一版本。冲突/到期事实占用已预留 tombstone 槽，
不被队列清空、TTL、恢复原字段或再次 capture 删除；容量满拒绝新身份。重复旧事件不能补建缺失 anchor。HMAC 秘钥由服务随机生成、0600 独立文件保存在私有媒体目录；不复用
app secret 或 bearer token。密钥丢失时旧 manifest 不可验证，标记 unavailable，
不静默接纳当前远端版本。摘要不用于跨项目去重或公开状态。

每次下载先用原 messageId 做 get：必须恰好一个 item，message_id/chat_id 精确相同，
sender 为 user/open_id/current owner、未删除，msg_type 为 image 或受支持 post。
严格按 receive/get 各自已核实的 content schema 提取资源 manifest，HMAC 与入站版
本一致才取该 index 的 key。get 的 body.content/post wrapper schema 与 receive 不
一致时拒绝，不能“试多种结构直到成功”；这是 A 的 fixture/官方样例验收项。

`check(binding)` 同步复核 authority.assertCurrent、当前 map 中 exactConnection、
app/brand、localInboundId 的 project/direction/kind、完整 source、固定原 chat/
actor、sourceGeneration 与绑定目标。必须同时同步验证受信路由的 opaque routingProof，
其身份固定 project/audience/target/bindingRevision/**agentId/sessionId/sessionGeneration**；
这些字段均不可选，不由工具参数或最终字段相等代替 epoch。新 session 即使同 agent/
target 也不能沿用旧 proof/grant。actual caller 的 transport/session 闭包必须携带自己的
opaque caller proof，与 grant 的路由身份一致；单有 mediaRef 或窃取别人的 grant 不够。
A3 只用受信测试构造器提供该契约，没有生产认证入口。sourceGeneration 由媒体 catalog 的 append-only
版本事务推进；删除/编辑/重撤回为 absorbing tombstone，不能 A→B→A 复活旧引用。
对已 observe 的 anchor，host 用 Store.subscribeCommitted 的同步通知比较完整行身份/
source 指纹，变化即同步使该 anchor 的进程内 generation fence 失效，再排持久
catalog tombstone；持久化失败使媒体服务 blocked。它是消息版本检查，不另建项目
授权 tracker。恢复原字段也不会恢复旧 fence；重启本就没有可复用的 grant。

检查点：排队执行前；SDK call 真正 closure 内；get 返回后；资源请求前；资源返回后；
每个流 chunk/await 后；decoder 启动前和返回后；文件与 catalog commit 前后；工具
开始、每个 await 后及回复首字节发布前；provider lease/submit 前。任何失败销毁流/
临时文件并撤销 lease，不能把旧结果发布为 ready。SDK 必须使用现有 quiet logger，不把 formatErrors(error) 的参数透传到应用日志。
最终发给工具的回复由 **host**
在同一 event loop 完成最后 check→res.end，避免把 WeakMap proof 搬进子进程的假保证。

## 5. 固定本地预算与数据状态

以下为拟采用的本地安全预算，不是 SDK、模型或平台能力承诺。时钟依赖提供
`now()`（当前 boot 的单调毫秒）与 `wallNow()`（仅审计时间）；每次调用验证 now
不回退，回退/非有限数值同步封闭整个服务。witness/排队/下载/grant/lease/TTL 使用
固定单调截止时间，重试/读取不延长。旧 boot 引用一律 quarantine，持久 wall 时间
不赋予读取权；墙钟回退只能延后安全删除，不能恢复发布资格。

| 项目 | A 版本限制 |
| --- | --- |
| 输入格式 | 静态 PNG/JPEG；拒绝 GIF/APNG/WebP/HEIC/SVG/PDF/文件伪装，保留 unsupported 事实 |
| 图数/原始字节 | 每消息最多 4 图；每图 10,000,000 bytes；消息总量 20,000,000 bytes |
| 流 | 单项目 1、全局 2 个下载；单请求总时限 30 秒、chunk idle 5 秒；预占最坏字节配额 |
| 解码 | 两边各 ≤8192px，像素积 ≤20,000,000；子进程 5 秒墙钟截止；拟议受控工作内存 arena 268435456 bytes（含全部工作缓冲、分配器元数据/对齐），不是整进程 VM/RSS 上限，固定基线另审；真实 decoder 仍 unavailable；拒绝截断、多帧、尾随非图数据和异常 ICC/EXIF |
| 规范化 | 只输出重编码 PNG/JPEG，应用 EXIF 方向后去 EXIF/文本/ICC/GPS；保留原图 HMAC 私有审计，不保留原图文件 |
| 缓存 | 全局 256 MiB、项目 64 MiB（均含临时文件和租约）；上限不能被并发预占绕过；全局最多 4 staging 文件，阶段规则见下文 |
| 保留 | ready 后 24 小时；读取/lease 不延长 TTL；单 lease 最长 60 秒 |
| catalog 物理空间 | 独立 SQLite 使用 DELETE journal；主 DB ≤32 MiB（4096-byte page、max_page_count=8192）；WAL/SHM 上限均为 0（不创建）；rollback journal ≤33 MiB、key/lock/control 合计 ≤1 MiB，catalog 目录合计 ≤66 MiB |
| catalog 内容 | 终身最多 4000 个 anchor（每项目 512），每 anchor ≤4 asset、私有规范正文/manifest ≤32768 bytes；全库 asset/job 各 ≤16000 行 |
| tombstone/失败记录 | 每次准入预留一个 absorbing tombstone 槽，最多 4000；每 asset 固定一条 job，failed/interrupted 更新原行，原因固定码 ≤64 bytes、无错误正文 |
| 排队/授权 | 等待队列全局 ≤32/项目 ≤8（包括鉴权前等待）；活动 grant 全局 ≤128/项目 ≤16、每 grant ≤4 refs；不保留过期 grant 历史 |
| 元数据增长 | 单事务序列化业务输入 ≤256 KiB；DB 预留 1 MiB 应急页用于失效/清理，非准入可用；无服务日志文件/无限审计表/重试历史 |
| 工具图片 | 一次一图；派生图最长边 ≤1600px、编码文件 ≤600,000 bytes；JSON+base64 总回复 ≤1,048,576 bytes；不满足则显式 blocked，不无限降质 |

SDK 合同只保证 stream 和 `headers:any`，不保证 Content-Type 存在或准确；缺失或
application/octet-stream 合法，不增加 live 许可门。固定 app/原消息/manifest 绑定后，
先检查 PNG/JPEG magic，再完整有界 decode/reencode，以 encoder 输出决定最终 MIME。
显式 image/png/jpeg 与实际格式冲突，或显式 text/html、application/json、其他不支持
类型均不 ready；不能因缺 header 拒绝合法图，也不能因 header 自称 image 放行错误流。
headers 只读有界安全字符串（单值 ≤1024 bytes、总选取 ≤4096 bytes），不枚举/记录
任意元数据，忽略 Content-Disposition。Content-Length 仅提前拒绝依据；缺长度仍计数，
伪造小长度不能突破上限。HTML/JSON 错误流最多读 8 KiB 错误前缀，仅保留已确认数字
错误码，否则 DOWNLOAD_FAILED；不输出正文/URL/key/header。必须覆盖无类型 PNG、
octet-stream JPEG 成功，以及伪 image header 的 HTML/JSON、显式类型冲突失败 fixture。

所有配额在准入前原子预占，空间/行数/正文/队列/grant 任一满即 CAPACITY_EXCEEDED，
不先排无限 Promise。A 私有 catalog 用 DELETE journal 和单 owner，避免把 WAL
checkpoint 参数误称硬上限；检测到意外 WAL/SHM、第二 owner 或超限文件即拒绝打开。
主 DB max_page_count 限制数据页，rollback journal 预留覆盖主 DB 全部页及页头，
不靠事后删除已越界日志维持预算。只做串行短事务、无跨 await SQLite reader，
容量不足拒绝准入，SQLite-full 回滚且不发布。保留
应急预算也不是磁盘必可写的承诺：失效提交失败时同步封闭整个服务，保留资源/配额，
不得继续发布；重启规则见下节。tombstone/旧 anchor 身份不为腾空间而删除或压缩成
可能漏判的摘要；4000 个终身槽用尽则拒绝新准入，之后扩容/namespace 迁移另审，
不能通过 TTL/GC 重新接纳旧 ref。磁盘故障/无法执行上述 catalog 预算均 fail closed。

状态分离：`observed → downloading → validated → ready`，以及 unsupported、
permission_required（仅固定已确认代码）、download_failed、revoked、retracted、
expired、storage_unavailable。ready 仅表示受控缓存存在；providerState 独立保持
`not_submitted/blocked_images_unsupported`。没有 caption-only/partial-images 的降级执行。

## 6. 私有持久化、回收与重启

A 使用 host 专有 `media/catalog.sqlite`，不修改现有 ConversationStore v4：

```text
media_messages(anchorId PK, project, app, audience, target, bindingRevision,
 sourceMessageId, sourceGeneration, manifestMac, canonicalPartsPrivate,
 state, expiresAt, UNIQUE(project,app,audience,sourceMessageId,sourceGeneration))
media_assets(mediaRef PK random256, anchorId FK, imageIndex, generation,
 state, blobIdPrivate, digestPrivate, mime, bytes, width, height, expiresAt,
 UNIQUE(anchorId,generation,imageIndex))
media_jobs(asset FK UNIQUE, attempt, reservedBytes, state)
media_tombstones(anchorId,generation,reason)  // 不随 blob 淘汰而立即丢失
```

canonicalPartsPrivate 只含有序文本与 imageIndex/mediaRef，不含 raw key。
catalog 含原消息正文/标识，按敏感数据处理；不投影入公共 snapshot、日志或 crash report。
目录 0700、catalog/WAL/SHM/HMAC key/文件 0600；不能放进项目工作树或通用附件范围。
**0700 不能隔离同用户任意代码。** 本期共享 OS 的可信 coding agents 得到的是
API 层 audience/agent/session 隔离，不承诺抵御同用户 shell 直接读缓存。记录该限制，
不把独立 OS 身份、禁用 shell 或 API-only runtime 设为普遍激活前提；只有产品以后
承诺对同用户任意代码的强保密性时，才另行设计并验证独立沙箱。A3 按本期范围仍未挂载。

A2 每个活动 job 先保留 raw+normalized 两个 staging 槽并预占字节；流写 raw，
解码产出 normalized，**确认 raw fd 关闭并 unlink 后**才可创建 tool rendition。
因此每 job 同时最多两个 staging 文件，全局两个 job 最多四个；未确认 raw 清理
不得进入下一阶段，继续占槽/配额。rename 不复制文件，不另占 staging；测试覆盖
每阶段并发与取消不确认。写入协议：先事务 reserve job/quota；0700 同卷 staging 下 CSPRNG 名称 O_EXCL +
O_NOFOLLOW 创建 0600 文件；限额流写与 decoder；校验 fd 为普通文件/nlink=1，记录
设备/inode并复核；fsync 文件；原子 rename 到内部随机 blobId（绝不用 key/hash 作路径）；
fsync 目录；最后 SQLite 单事务把该 asset 标 ready 和提交 quota。rename 后 DB 失败
只留不可读孤儿文件，不能返回 ready；崩溃恢复扫描并回收。DB commit 后响应丢失按
唯一键查同一记录，不再下载/建资产。多图可各自缓存，但消息只有全部 ready 才可
供未来 B 准备，失败图不能被当作零图。

读取只通过已打开的 NOFOLLOW fd/内部 lease，不接受工具路径。重新比对 bytes/
digest/inode，校验后关闭再打开的 TOCTOU 不合格。工具永远没有 local path；未来
adapter 的本机结构化 localImage 路径只来自专用 per-launch lease materialization，
受控文件在 provider 接收前不替换；不是扩大现有 outbound readAttachment 权限。

重启先获得媒体 owner lock、恢复 quota、删未提交 staging、标未完成 job 为
interrupted；**不重新下载、不执行历史任务、不自动恢复 grant/lease**。每次打开创建
新的私有 boot epoch；旧 epoch 的所有 refs 均 quarantine、不能读/发 grant/再次 ready，
blob 仅保留待 TTL/GC。这避免主 store 提交与 catalog 失效提交之间崩溃造成旧引用
复活；不得通过 message.get 补原 manifest 或恢复旧 ref。anchor 缺失也 unavailable。
旧重复事件只返回已有不可用事实，不重建；同一进程相同事件 dedup 返回同一 mediaRef。原键或
内容变化标冲突/撤回旧代，不覆盖旧引用；同一像素内容在不同受众仍是独立资产。

撤权/target change/source retraction 立即 tombstone/fence 活动读与 lease，取消网络/
解码。TTL/revoke/close 只能阻止后续发布：已发出的工具字节无法 unsend，已发生的
provider 接受不能假称撤销；不得承诺重收回模型已见内容。GC 先事务把引用 expired/retracted
变不可读，再 unlink，失败保留 GC job/quota，不能先减配额。1 分钟 timer 与每次
admit/read 都做限额/TTL检查；活动 lease 到 TTL 立即失效，不无限 pin。目标修改后
旧引用不转给新目标；A 不重绑既有 anchor。新目标只能接纳新的实时入站事件，
任何未来显式转移旧内容的设计另审，不能借重新准入复活已 tombstone 的消息。

## 7. 只读工具与未来提交的确切接口

以下均为**拟新增**接口，不是现有可调用 API：

```ts
// host 内部依赖注入；proof/token/key/path 不能从模型参数传入。
createInboundImageService({store, authority, routingAuthority, connectionFor,
                           catalog, cache, decoder, clock})
captureReceive({projectId, canonical, privateManifest, routingProof}): OpaqueReceiveWitness
observe({projectId, localInboundId, witness}): Promise<{mediaRefs:string[],state:string}>
ensure({mediaRef, signal}): Promise<{state:string}> // operator/受信调度；不是工具下载入口
issueReadGrant({projectId, audienceId, targetId, bindingRevision, mediaRefs,
                agentId, sessionId, sessionGeneration, routingProof, expiresAt}): OpaqueHostGrant
read(grant, callerProof, {mediaRef}, {signal}): Promise<ValidatedImageReply>
retract({projectId, localInboundId, sourceGeneration}): void
close(): Promise<void>

// 模型 schema 严格 additionalProperties:false；引用不是授权证明。
image_read({mediaRef:string}): MCP image content + fixed safe metadata
// 不接受 includePeers/project/chat/agent/key/url/path/token/proof，也不触发下载。
// 未缓存/未授权/过期统一受限错误，不泄露另一个项目是否存在相同 ref。
```

issueReadGrant 仅由当前受信路由调用：从 proof 派生 project/audience/target，逐个
核对 mediaRefs 的同一 audience、target、source generation 与未过期状态；同时必须
绑定不可变 agentId/sessionId/sessionGeneration 与 routingProof，读取时验证 actual
caller 闭包的 callerProof 同代同 scope。所有 await 前后和发布前均重查。不能用
调用参数覆盖 catalog 绑定。grant 进程内随机、最长 60 秒且不晚于资产 TTL，重启失效。
缓存命中和不存在统一做授权检查；HTTP 设置 no-store，无静态文件/URL下载入口。

A 的 image_read 使用独立、默认未挂载的 host MCP server，复用 Host/Origin/body /
并发/截止时间保护但不复用图片不够用的隐式文本结果预算。成功返回标准 MCP
`{type:"image",mimeType,data:base64}`，metadata 只含 opaque mediaRef、mime、宽高、
字节与规范化版本；无 app/chat/source ID/key/path/digest/token。证明只读的是
缓存读取而非创建任务/网络下载。现有两个文本工具仍由独立 ContextService 提供。
B 之前不向当前 `cingcing_context` inventory 加第三项，也不改 images 标志。
现有 8/14/16 MiB frame/turn/process receive 上限不因图片旁路放宽；图片工具结果
必须计入原始 RPC envelope 和 MCP item/turn 预算。base64 不进状态/回执/日志，
只在有界回复和受控传输中短暂存在。

B 需要另行批准的 canonical multipart schema（候选 v5，不在 A 实施）：body 可为空
但 parts 非空；current.parts 是有序 `text | image{mediaRef,generation}`；消息和资产
关联、任务、固定 audience/target/authorizationVersion 同一事务创建，原 v4 行保持
文本语义。read/message 返回受 scope 限制的引用；prepareTurn 固定图片引用/版本及
私有 digest snapshot，markSubmitting 仍是唯一一次 submit 许可；旧 journal 不升级成
图片任务。未来 B 的准入单位必须是完整原消息：每个 part 均受支持且每幅图 ready
才可提交；含 link/mention/code/其他 unsupported part 时整条 blocked，不能删掉这些
节点执行剩余文字或图片。更广的 includePeers 文本权限不自动授予任何 mediaRef。

## 8. 图片进入 provider 的证明，而不是泛泛“已接收”

优先路线是新的 owned structured-input adapter 能力版本；不接已有 TUI writer。

1. 准备阶段：同一 audience/target/session generation 下，所有图片 lease 已验证；
   以 `(submissionId, ordered mediaRef/generation/digest, transformVersion)` 生成私有
   manifestDigest，与 caption/图片顺序一同持久快照。主机不同则拒绝 localImage，
   需要另行批准的认证字节传输；不能把本机路径发给远端宿主。
2. 序列化证据：实际 turn/start 请求包含结构化 localImage/image 项（或已批准的
   provider 二进制 image source），计数、顺序、每项字节摘要都匹配 manifest。
   仅 buildCodexInput 返回对象或 terminal --text 成功不满足这一条件。
3. 接受证据：按锁定版本的**已文档化协议**定义，不虚构 image-digest ACK。若协议
   明确匹配的 turn/start 成功响应接受整个结构化 input，可用固定输入 manifest、
   实际发出的完整请求、匹配的真实 thread/turn 响应和下项合成图 E2E 建立证据，
   不要求不存在的逐图 digest 回执。若协议没有这种保证或仅见无关联 turnId，媒体
   证据为 `serialized_unconfirmed`，不得标 imagesAccepted；不因此重发。controller
   的通用 accepted 仍只按现有真实 turn identity 合同推进，不能推导视觉理解。
4. 消费证据：工具路线需记录同 turn 的 image_read(mediaRef) 调用和成功 image
   结果、bytes manifest，并验证宿主没有把 image block 丢成文本。工具成功依旧
   不证明视觉模型实际消费。上线 gate 还要求锁定 provider/model 的图像输入支持、
   本地协议 fixture，以及另行授权的无敏感合成图 E2E（新随机可辨标记/位置，答案
   对照）。它能支持该测试链路消费结论，不能证明任意图像的内部“理解”。
5. 撤权/断线：提交前拒绝；提交后未取得完整确认则 outcome_unknown，保留原
   writer/reservation/manifest，不旋转 token、新建线程或重复提交。完成回调与重复
   final 仍用原 accepted identity 去重；不能以 revoke 失败抹去已证实执行事实。

当前 submit 明确拒绝非文本、managed profile 生产凭证不可用，MCP guard 两工具
固定。因此无论缓存或图片工具测试多完整，当前真实模型调用次数都必须保持零。

## 9. 文件 / API / 测试映射与审查顺序

| 独立审查交付 | 精确文件与 API 责任 | 必须的定向红例与通过证据 |
| --- | --- | --- |
| A1 原消息绑定与私有 catalog | 新 `src/inbound-image-service.mjs`、`src/inbound-image-store.mjs`；有限 A 计划仅测试构造器传入已提交 anchor/私有 manifest；未来生产 parser/feishu/runtime observer 接线另审，A 不改现有源文件 | 新 `test/inbound-image-authority.test.mjs`：app/owner/group/target、before/after get/stream/decoder await、closure 延迟、revoke-regrant ABA、原 ID/manifest 冲突、无 @ 群零下载；fixture 断言 public snapshot 无 key、caption 零提交；现有 parser/runtime 保持不变 |
| A2 有界传输和缓存 | 新 `src/inbound-image-download.mjs` 固定 SDK 请求描述/受信 fake transport 取消；真实 SDK HttpInstance 包装激活前另审；`src/inbound-image-cache.mjs` quota/commit/GC；`src/inbound-image-validation.mjs` 隔离 decoder 注入协议，A 只有 fake，不声称真实沙箱 | 新 `test/inbound-image-download.test.mjs`：伪 SDK 与慢/无限/错误/晚到流，取消真实释放槽、零凭证重定向；`test/inbound-image-cache.test.mjs`：rename/DB 故障、第二 owner 拒绝/SQLite 可见性、ENOSPC、symlink/hardlink、TTL/restart/retraction；`test/inbound-image-validation.test.mjs`：截断/伪 MIME/像素炸弹/多帧/ICC/元数据、decoder 超时 |
| A3 只读工具基础 | 新 `src/inbound-image-tools.mjs` 未挂载 host image_read server、opaque grants、实际 caller session 绑定；A 无主进程接线；既有 `src/context-service.mjs` 和两文本工具行为不扩权 | 新 `test/inbound-image-tools.test.mjs`：同项目不同私聊/群/agent/target拒绝、随机猜ref同错、includePeers/key/path拒绝、1 MiB response/base64边界、回复前撤权/超时、读不下载/执行、close fence；所有既有 context 工具白名单测试保持通过 |
| B1 multipart 与写入许可 | 候选 `src/conversation-store.mjs` v5；`src/context-journal.mjs`、`src/managed-executor-store.mjs`、`src/managed-conversation-executor.mjs`、`src/managed-provider-config.mjs` 新 capability version | 新 `test/managed-image-input.test.mjs` + migration tests：保留 v4、rollback、image-only、四图原子快照、旧历史不启动、markSubmitting 丢回执不 submit、两 controller 单 writer、source/target epoch 变化不采用旧图 |
| B2 provider 消费与产物 | `src/codex-managed.mjs` 新图像能力分支/确切版本schema；`src/codex-context-mcp.mjs` 版本化 inventory；`src/codex-limits.mjs` 显式审查预算；`scripts/build.mjs` 临时包资源清单 | `test/codex-managed-image.test.mjs`/fake app-server：真实结构化项、固定输入 manifest、协议保证的匹配响应/缺失/错位/冲突、跨 thread、流失联、MCP图像回包；临时 bundle 隔离无源node_modules；不通过无视觉模型去冒充验收 |

有限 A 实施计划单独成文；本次只写 spec/plan。未来实现先 fixture 红→绿、串行窄测，
分别提交供 root 复审，不接线生产；用户已授权持续开发，不反复索要离线代码许可。
不在 A 顺带修改 native、terminal UI、媒体外发、任意文件下载或群全量历史恢复。

## 10. 真正阻塞项与最小 live gates

- **解码器/内存合同修正（待 root 独立审查）**：
  [已复审的合成实验](../reports/2026-11-15-image-resource-limit-qualification.md)
  在 macOS27.0 build26A428 上对最小 native/ImageIO 两条路径精确设定 256 MiB
  RLIMIT_AS 均得到 EINVAL(22)；不能承诺整进程 VM/RSS 硬限额，也不能加 baseline
  后提高预算。普通 Node heap/Worker 限额及 WASM guest memory 也不证明 host 总内存。
  [新内存合同提案](2026-11-15-native-image-memory-contract.md) 选择审计可闭合的
  268435456-byte 固定工作 arena，并单列固定、输入无关的进程基线；不是 baseline+256
  的总额承诺，也不证明原生内存破坏隔离。下一步只提议无依赖 allocator 合成实验，
  不是 codec 实现；全部 codec/init/JPEG backend 分配闭合、基线及 hostile-byte 验证
  经审查前，真实 decoder/不可信图片解码仍不可用。5 秒截止后仍须实际 child exit
  与管道/fd close 才能释放；CPU 耗尽执行证据尚未建立。A 的 fake 基础不改变这些门禁。
- **可取消 SDK 传输**：现有方法不接受 signal，需上述固定路径 HttpInstance 契约
  和故障测试，不能仅增加超时常数。凭证/重定向策略的校验在该边界实施。
- **平台读取授权**：需对将使用的 app 逐一核准官方当前 API Explorer 最小只读
  scope、发布生效及 bot 同会话条件。缺少现场授权证据时不做真实下载；不扩大
  为 im:message 写权、Drive 权限或全量群读取来图省事。
- **跨进程 authority 与 multipart**：现有 context-worker 私有 IPC 不能传 WeakMap
  proof，ContextService grant 也不含 target/session generation。A 的 host 工具可
  保证本地检查，但 B 的 worker controller 需要另外定义 host-issued media lease
  的私有控制契约及撤权/提交线性化；复制最终字段或异步镜像授权不是 epoch proof。
  新 privileged IPC 与 v5 migration 应先提交精确契约供 root 审查，不能借图片任务
  默许传入任意路径、proof、config 或恢复旧 writer。
- **provider 接受语义**：当前 adapter images=false。需核实锁定版本的 turn/start
  成功是否按协议接受全部结构化输入；如果有该保证，固定 manifest/匹配响应/合成图
  E2E 足够作为候选证据链，无需虚构逐图 ACK。若无证据，保持 serialized_unconfirmed。
- **调用者身份**：生产路由的 immutable agent/session epoch 与 actual caller proof
  尚需接线；A 的测试注入不等于生产可信调用者。同 OS 任意代码直接读缓存不在本期
  API 隔离承诺内；只有承诺更强保密性时才要求另立沙箱。

最小 live 顺序由 root 安排：A 离线审查通过、真实取消/解码技术 gate 解决 →
核对现有用户授权下一个明确 app/owner/p2p 的合成图只读下载
（核验限额、撤权、缓存清理，无模型调用）→ B 的 schema/authority/provider协议分别
审查 → root 处理实际账户/scope/费用/外部效果决策后，使用新 owned p2p 视觉会话 →
核对原消息/缓存 manifest/图片项/真实turn/图像消费证据。群在独立 group audience
session 与真实 @ gate 验收前关闭；支持一个 provider 不宣称其他终端支持。

最终产品状态必须分别显示“已收件、已缓存、图片输入待确认/已确认、回合完成”；
不以网络成功、文本 ACK 或泛泛模型回答把 INBOUND-IMAGE-01 标记完成。

### A1 实施运行时边界

本次仅五个新文件，ensure/read 始终 CAPABILITY_UNAVAILABLE，无 grant/下载/decoder/tool。
node:sqlite 不是所有 Node >=22 环境都可用的承诺；验证运行时为 Node v25.2.1、
SQLite 3.51.2。catalog 打开时动态导入并实际探测内建 SQLite，不可用或不可操作
返回固定 CAPABILITY_UNAVAILABLE；不改产品 engines 或现有 loader 兼容声明。
