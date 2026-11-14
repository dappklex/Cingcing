# INBOUND-IMAGE-01：原消息绑定的私有图片服务设计

状态：供 root 审查的设计，不是实施计划或上线证明。调查基线为本 worktree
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
   另行批准只读下载 gate 后可做 operator 显式检查。已有 ContextService 两工具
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
  bindingRevision, targetSessionEpoch? }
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
丢弃 raw key。HMAC 秘钥由服务随机生成、0600 独立文件保存在私有媒体目录；不复用
app secret 或 bearer token。密钥丢失时旧 manifest 不可验证，标记 unavailable，
不静默接纳当前远端版本。摘要不用于跨项目去重或公开状态。

每次下载先用原 messageId 做 get：必须恰好一个 item，message_id/chat_id 精确相同，
sender 为 user/open_id/current owner、未删除，msg_type 为 image 或受支持 post。
严格按 receive/get 各自已核实的 content schema 提取资源 manifest，HMAC 与入站版
本一致才取该 index 的 key。get 的 body.content/post wrapper schema 与 receive 不
一致时拒绝，不能“试多种结构直到成功”；这是 A 的 fixture/官方样例验收项。

`check(binding)` 同步复核 authority.assertCurrent、当前 map 中 exactConnection、
app/brand、localInboundId 的 project/direction/kind、完整 source、固定原 chat/
actor、sourceGeneration 与绑定目标。sourceGeneration 由媒体 catalog 的 append-only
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

以下为拟采用的本地安全预算，不是 SDK、模型或平台能力承诺：

| 项目 | A 版本限制 |
| --- | --- |
| 输入格式 | 静态 PNG/JPEG；拒绝 GIF/APNG/WebP/HEIC/SVG/PDF/文件伪装，保留 unsupported 事实 |
| 图数/原始字节 | 每消息最多 4 图；每图 10,000,000 bytes；消息总量 20,000,000 bytes |
| 流 | 单项目 1、全局 2 个下载；单请求总时限 30 秒、chunk idle 5 秒；预占最坏字节配额 |
| 解码 | 两边各 ≤8192px，像素积 ≤20,000,000；隔离子进程 256 MiB 内存预算、5 秒；拒绝截断、多帧、尾随非图数据和异常 ICC/EXIF |
| 规范化 | 只输出重编码 PNG/JPEG，应用 EXIF 方向后去 EXIF/文本/ICC/GPS；保留原图 HMAC 私有审计，不保留原图文件 |
| 缓存 | 全局 256 MiB、项目 64 MiB（均含临时文件和租约）；上限不能被并发预占绕过 |
| 保留 | ready 后 24 小时；读取/lease 不延长 TTL；单 lease 最长 60 秒 |
| 工具图片 | 一次一图；派生图最长边 ≤1600px、编码文件 ≤600,000 bytes；JSON+base64 总回复 ≤1,048,576 bytes；不满足则显式 blocked，不无限降质 |

声明 MIME 必须是 image/png 或 image/jpeg，magic/完整 decoder 结果三者一致；缺失、
application/octet-stream 或冲突先报 MIME_UNVERIFIED，不仅凭扩展名放行。SDK headers
为 any，需要限定字段类型/大小；忽略 Content-Disposition 文件名，不执行元数据。
Content-Length 仅提前拒绝依据；缺长度仍计数，伪造小长度也不能突破上限。JSON/HTML
错误流不当图片：最多读取 8 KiB 错误前缀，仅保留数字错误码，权限无确定代码则
DOWNLOAD_FAILED，不输出正文/URL/key/header。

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
目录 0700、catalog/WAL/SHM/HMAC key/文件 0600；不能放进项目工作树、通用附件命令范围
或 provider shell 默认可读目录。应用数据目录在同 OS 用户下不是安全沙箱。

写入协议：先事务 reserve job/quota；0700 同卷 staging 下 CSPRNG 名称 O_EXCL +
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
interrupted；**不重新下载、不执行历史任务、不自动恢复 grant/lease**。旧 ready blob
可保留到 TTL，但 operator 新请求必须取得当前 proof、connection 和原消息重新
验证后才读；不能以“重启前已验证”放行。相同事件 dedup 返回已有 mediaRef；原键或
内容变化标冲突/撤回旧代，不覆盖旧引用；同一像素内容在不同受众仍是独立资产。

撤权/target change/source retraction 立即 tombstone/fence 活动读与 lease，取消网络/
解码；已发生的 provider 接受不能假称撤销。GC 先事务把引用 expired/retracted
变不可读，再 unlink，失败保留 GC job/quota，不能先减配额。1 分钟 timer 与每次
admit/read 都做限额/TTL检查；活动 lease 到 TTL 立即失效，不无限 pin。目标修改后
旧引用不转给新目标；用户/operator 如要当前目标使用，必须显式重新准入并生成新引用。

## 7. 只读工具与未来提交的确切接口

以下均为**拟新增**接口，不是现有可调用 API：

```ts
// host 内部依赖注入；proof/token/key/path 不能从模型参数传入。
createInboundImageService({store, authority, connectionFor, catalog, cache, decoder, clock})
observe({projectId, localInboundId, privateManifest}): Promise<{mediaRefs:string[],state:string}>
ensure({mediaRef, signal}): Promise<{state:string}> // operator/受信调度；不是工具下载入口
issueReadGrant({projectId, audienceId, targetId, bindingRevision, mediaRefs,
                expiresAt}): OpaqueHostGrant
read(grant, {mediaRef}, {signal}): Promise<ValidatedImageReply>
retract({projectId, localInboundId, sourceGeneration}): void
close(): Promise<void>

// 模型 schema 严格 additionalProperties:false；引用不是授权证明。
image_read({mediaRef:string}): MCP image content + fixed safe metadata
// 不接受 includePeers/project/chat/agent/key/url/path/token/proof，也不触发下载。
// 未缓存/未授权/过期统一受限错误，不泄露另一个项目是否存在相同 ref。
```

issueReadGrant 仅由当前受信路由调用：从 proof 派生 project/audience/target，逐个
核对 mediaRefs 的同一 audience、target、source generation 与未过期状态；不能用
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
图片任务。更广的 includePeers 文本权限不自动授予任何 mediaRef。

## 8. 图片进入 provider 的证明，而不是泛泛“已接收”

优先路线是新的 owned structured-input adapter 能力版本；不接已有 TUI writer。

1. 准备阶段：同一 audience/target/session generation 下，所有图片 lease 已验证；
   以 `(submissionId, ordered mediaRef/generation/digest, transformVersion)` 生成私有
   manifestDigest，与 caption/图片顺序一同持久快照。主机不同则拒绝 localImage，
   需要另行批准的认证字节传输；不能把本机路径发给远端宿主。
2. 序列化证据：实际 turn/start 请求包含结构化 localImage/image 项（或已批准的
   provider 二进制 image source），计数、顺序、每项字节摘要都匹配 manifest。
   仅 buildCodexInput 返回对象或 terminal --text 成功不满足这一条件。
3. 接受证据：必须有该真实 thread/turn 的 provider 结构化确认或可核验回读，绑定
   本次图片 input items/数量/内容身份；controller 仅在真实 turnId 持久接受后推进
   通用 accepted cursor。若协议只回 turnId 而不确认图片项，通用 turn 可 accepted，
   但媒体证据最多是 `serialized_unconfirmed`；不得标 imagesAccepted，也不重发。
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
| A1 原消息绑定与私有 catalog | 新 `src/inbound-image-service.mjs`、`src/inbound-image-store.mjs`；`src/feishu-inbound.mjs` 内部 manifest 提取；`src/feishu.mjs` 仅受信闭包传递；`src/runtime.mjs:incomingMedia` 授权后 observe，不执行 | 新 `test/inbound-image-authority.test.mjs`：app/owner/group/target、before/after get/stream/decoder await、closure 延迟、revoke-regrant ABA、原 ID/manifest 冲突、无 @ 群零下载；修改 parser/runtime 测试断言 snapshot 无 key 且 caption 零提交 |
| A2 有界传输和缓存 | 新 `src/inbound-image-download.mjs` 固定 SDK路径/取消包装；`src/inbound-image-cache.mjs` quota/commit/GC；`src/inbound-image-decode-worker.mjs` 沙箱 decoder 协议 | 新 `test/inbound-image-download.test.mjs`：伪 SDK 与慢/无限/错误/晚到流，取消真实释放槽、零凭证重定向；`test/inbound-image-cache.test.mjs`：rename/DB 故障、双连接配额、ENOSPC、symlink/hardlink、TTL/restart/retraction；`test/inbound-image-validation.test.mjs`：截断/伪 MIME/像素炸弹/多帧/ICC/元数据、decoder 超时 |
| A3 只读工具基础 | 新 `src/inbound-image-tools.mjs` host image_read server、opaque grants；host 主进程生命周期接线；既有 `src/context-service.mjs` 和两文本工具行为不扩权 | 新 `test/inbound-image-tools.test.mjs`：同项目不同私聊/群/agent/target拒绝、随机猜ref同错、includePeers/key/path拒绝、1 MiB response/base64边界、回复前撤权/超时、读不下载/执行、close fence；所有既有 context 工具白名单测试保持通过 |
| B1 multipart 与写入许可 | 候选 `src/conversation-store.mjs` v5；`src/context-journal.mjs`、`src/managed-executor-store.mjs`、`src/managed-conversation-executor.mjs`、`src/managed-provider-config.mjs` 新 capability version | 新 `test/managed-image-input.test.mjs` + migration tests：保留 v4、rollback、image-only、四图原子快照、旧历史不启动、markSubmitting 丢回执不 submit、两 controller 单 writer、source/target epoch 变化不采用旧图 |
| B2 provider 消费与产物 | `src/codex-managed.mjs` 新图像能力分支/确切版本schema；`src/codex-context-mcp.mjs` 版本化 inventory；`src/codex-limits.mjs` 显式审查预算；`scripts/build.mjs` 临时包资源清单 | `test/codex-managed-image.test.mjs`/fake app-server：真实结构化项、计数摘要、ACK图片缺失/错位/冲突、跨 thread、流失联、MCP图像回包；临时 bundle 隔离无源node_modules；不通过无视觉模型去冒充验收 |

所有未来实现先 fixture 红→绿、串行窄测，分别提交供 root 复审；不是本次授权实现。
不在 A 顺带修改 native、terminal UI、媒体外发、任意文件下载或群全量历史恢复。

## 10. 真正阻塞项与最小 live gates

- **解码器/隔离**：当前 package.json 无完整图像 decoder。须选定固定版本且可在
  macOS/Windows 实际约束内存/CPU 的实现；普通 Node child 的 V8 heap limit 不约束
  native decoder 分配。不能以签名检测或“开了子进程”声称满足 256 MiB 预算。
  未审查可行的进程/OS 限额方案前，A 可提交 store/downloader mock 基础但不启用
  不可信图片解码下载。这是依赖与隔离的真实缺口。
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
- **provider 媒体回执**：0.167.0 当前 adapter 不提供图片接受证据；未核实的 image
  item ACK/readback 不应写成既有 API。若锁定 provider 协议不能确认图片身份，应
  保持 serialized_unconfirmed/blocked，不把 accepted turn 当图片验收。

最小 live 顺序：A 离线审查通过 → 仅一个明确 app/owner/p2p 的合成图只读下载批准
（核验限额、撤权、缓存清理，无模型调用）→ B 的 schema/authority/provider协议分别
审查 → 已授权的新 owned p2p 会话、明确视觉模型与凭证、合成图收费调用批准 →
核对原消息/缓存 manifest/图片项/真实turn/图像消费证据。群在独立 group audience
session 与真实 @ gate 验收前关闭；支持一个 provider 不宣称其他终端支持。

最终产品状态必须分别显示“已收件、已缓存、图片输入待确认/已确认、回合完成”；
不以网络成功、文本 ACK 或泛泛模型回答把 INBOUND-IMAGE-01 标记完成。
