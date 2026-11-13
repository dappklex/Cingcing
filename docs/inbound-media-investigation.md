# 飞书入站图片：证据、边界与完善设计

调查日期：2026-11-13；主分支代码基线 `13e4c92` 已本地合并；飞书 SDK 锁定 `1.76.0`，核对 Orca CLI `1.4.255` 的版本与 terminal send 帮助。本文仅调查设计，没有修改 runtime/native/lifecycle，没有读取现场凭证、消息、权限或模型配置，没有真实下载媒体、发消息、调用模型或部署。例子均为假标识和临时数据。

## 结论与事实范围

**当前仓库没有飞书入站图片的完整通路。** 首个可重复断点是事件处理只接受 `text`，之后的入队、上下文和 provider 发送也仍是文本契约。出站图片上传已实现，不等于能接收图片；只改事件过滤或权限，仍不足以把图片送给模型。

这是代码与合成事件的结论，**不是对反馈中那条原图的现场根因认定**。展示名称不能证明项目、机器人、私聊或群身份；未确认原消息是否到过 SDK、实际消息类型、现有授权、当前 provider 与模型。不能由代码请求的 scope 列表反推某应用实际已获/缺少哪些权限。

## 1. 逐段证据

| 边界与位置 | 当前支持及缺口 |
| --- | --- |
| `src/feishu.mjs:333–362` | `im.message.receive_v1` 在解析 content 前检查 user + `message_type === "text"`。`image`、`post`、`file` 等直接返回，不触发 onMessage，也不报告“不支持类型”。即使某条 post 含文字，整条仍被过滤。sender 为 app 的消息不成为任务，后续必须保持。 |
| `src/feishu.mjs:314–318` | 类型过滤前已推进 lastEventAt/健康状态。因此“长连接在线/见过事件”不证明图片被规范化、入库或投递。 |
| `src/main.mjs:311–325` | 管理员只读 inbox 列表也过滤为 text，现有补收不是媒体恢复路径；不能要求用户重发后就宣称图片支持已解决。 |
| `src/feishu.mjs:477–525` | 仅有 uploadImage/sendImage、uploadFile/sendFile。仓库未调用 `client.im.messageResource.get`，没有用户入站资源下载、下载状态或媒体缓存。 |
| `src/runtime.mjs:33–37, 951–1015` | owner、项目 active、群 allowlist + 原生 @ 是既有准入要求。随后 `nonempty(event.text)` 拒绝纯图片；delivery 仅构造 text。即使手工附上 attachments，原始 source 可能保留字段，但这不是结构化图片输入。 |
| `src/context-journal.mjs:29–60`；`src/conversation-store.mjs:50–58,145–159` | Journal 必须有非空 source.text，append 只传 body 文本；SQLite 没有附件实体/关联。给正文放 key、路径或 base64 字符串不能替代媒体内容契约。 |
| `src/context-tools.mjs:96–105` | conversation_read/message_get 的工具结果只返回 text JSON，未返回 MCP image 内容，也没有受众受限的附件读取能力。 |
| `src/runtime.mjs:2352–2374`；`src/orca.mjs:153–221` | flush 调用 `orca.send(project, delivery.text)`；适配器核对终端后通过 `terminal send --text ... --enter` 投递。入站/图像/模型处理没有各自的回执；input_accepted 也不证明 turn 已开始。 |
| `src/native.mjs:15–19,689–695` | NativeReader 是读会话、问题与回复的桥接，文本投影忽略非 text block；它不是媒体提交接口。未来不能仅靠拼接后的 userText 关联图片回合，须有明确 provider turn/request 身份。 |
| `src/attachments.mjs:49–139` | 已有**出站**读取守卫：项目/已验证子工作区范围、敏感路径拒绝、realpath、普通文件/无硬链接、NOFOLLOW、大小上限及读取前后身份检查。图片靠签名识别 PNG/JPEG/GIF/WebP，并非完整解码验证；它不负责入站网络、缓存写入或解压像素限制。 |

## 2. 已执行的本地合成验证

完整无网络复现见附录；假 SDK 采用现有 `test/feishu.test.mjs` 的 boundary 方式，假 Orca 从不执行外部命令。post 样本只检验类型门，不充当最终入站 post schema 契约。

| 合成输入 | onMessage 增量 | diagnostics 增量 | 结果含义 |
| --- | ---: | ---: | --- |
| user 私聊 text | 1 | 0 | 文本正控制成立 |
| user 私聊 image | 0 | 0 | 图片在类型门被静默过滤 |
| user post（caption + img） | 0 | 0 | 图文整体被过滤 |
| user 群 image，合成 event 带 bot mention | 0 | 0 | 类型门仍阻断；不代表平台所有图片气泡都能携带 @ |
| user file（展示名为 png） | 0 | 0 | 图片作为文件发送同样未接入 |
| app text | 0 | 0 | 机器人不被提升为用户任务 |
| 非 JSON 的 image / text | 各 0 | 各 0 / 1 | image 甚至未进 JSON.parse；text 才进入解析错误路径 |

以上下载调用合计 **0**。另实际执行并断言：

- 合法 owner 的 image-only 直接调用 Runtime.incoming，因没有 text 抛错；消息与 delivery 数均为 0。
- 手工注入 caption + attachments 只得到一次字符串提交，当前首轮 prompt 不含合成 image key；不能把“caption 已提交”当作图片送达。
- Journal 的 image-only 返回 `context_input_invalid`；caption + attachments 的 append 仅有 sourceKey/actorId/targetAgentId/body。
- 假 OrcaAdapter 的命令只有 terminal/text/enter/wait-submit/json 参数，没有图片输入项。
- 只有 8 字节 PNG 签名的截断文件也被现有出站 guard 认作 PNG，证实后续入站校验需要真正的限额解码，而非沿用签名即通过。

现有测试命令：`node --test test/feishu.test.mjs test/attachments.test.mjs test/orca.test.mjs test/context-journal.test.mjs test/context-tools.test.mjs`。本次 **62/62 通过**；它验证现有出站、文本、范围限制等契约，不能作为“入站图片已支持”的验收。

## 3. 飞书下载 API 与最小权限边界

用户发来的媒体应使用消息资源接口：`GET /open-apis/im/v1/messages/:message_id/resources/:file_key`，SDK 为 `client.im.messageResource.get({path:{message_id,file_key},params:{type:"image"}})`；图片时通用 file_key 路径位填该消息的 image_key。接口返回流，不是图片公网地址。机器人必须与消息处于同一会话；SDK 注释列有 100 MB 平台上限，以及表情、合并转发子消息/卡片资源不支持等限制。本地应采用更低限额。[官方资源接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-resource/get)、锁定 SDK `types/index.d.ts:266467` / `lib/index.js:67718`。

不要混用 `im.image.get(image_key)`：它面向本机器人自己上传的消息图片，不能当作用户图片的通用下载 API。[官方图片下载说明](https://open.feishu.cn/s/61BYfeQRQ0s)

最小权限方案（仅设计，**本次未申请或修改**）：

1. 订阅仍为 `im.message.receive_v1`；私聊沿用 `im:message.p2p_msg:readonly`，已授权群的 @ 场景沿用 `im:message.group_at_msg:readonly`。不为媒体新增群全量收件/历史权限，不从 caption 的字面 @ 猜授权。
2. 官方消息概述把消息资源下载列在消息读取权限下。只读候选为 `im:message:readonly`，更广备选为 `im:message`；这是按官方表中“获取单聊、群组消息”的名称映射得到的最小候选，**资源详情页本次未能展开正文，须在目标版本/API Explorer 核对是否已有更细 scope，才可提交最小增量权限申请**。不虚构 `im:resource:download`，也不把现有 `im:resource:upload` 当作消息资源读取的证明。[官方消息权限表](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1)、[官方权限名称与标识示例](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)
3. 实时消息已有 messageId，不需要为此扫描聊天历史；更不需要 Drive 全盘文件读取。若用户要求补收过往群图片，历史 API 与群消息权限另行授权，不能把它夹带进实时媒体功能。
4. 请求配置、实际授权、生效版本与 API 成功分别记录；缺权限是 needs_permission，不是“图片已下载”。保留审批/发布要求，不能自动批准或绕过。平台默认模板可能额外带权限，未读现场配置，不能断言当前应用一定缺某个 scope。

SDK `get` 提供 getReadableStream；不要直接用其默认 writeFile 接收不可信文件名。`src/feishu.mjs:219–241` 的 bounded 仅限 API Promise 等待，不会自动覆盖后续完整流消费，下载必须另加字节、时长和取消控制。SDK Promise 超时也不等于底层请求已取消；须验证中止请求与销毁流的实际效果。资源错误可能表现为 HTTP 错误或非图片的 JSON 错误流，不能保存成图片：仅以受限大小解析脱敏数值错误码，权限依据不足时记 download_failed，不能凭任意上游错误文字认定某个 scope 缺失，更不能记录响应正文或鉴权头。

## 4. 建议实现：先形成可信媒体契约，再投递

以下是**未实现的接口与策略**，不是现有 Runtime 的可用参数。

```text
Message.parts = [ text(text), image(attachmentId) ]  // 保持原顺序与 caption，不造 OCR 内容
Attachment = { id, projectId, channelId, sourceEndpointId, sourceMessageId,
               resourceKey(private), status, blobRef(private), sha256(private),
               mediaType, byteLength, transformVersion, expiresAt }
Delivery = { pinnedAgent, audienceConversation, generation, partsSnapshot,
             attachmentIdsAndDigests, providerRequestId, submissionState }
```

状态：`admitted → awaiting_media → downloading → validated → prepared → submitting → accepted → turn_started → completed`；另有 unsupported/needs_permission/failed/expired/uncertain。原消息先持久化再做网络工作；每个附件有状态，消息可被服务接收而尚未被 Agent 接收。caption + 多图作为同一任务提交，不能先发 caption 再偷偷补图；部分失败不得静默遗漏。结果不明的 provider 提交不新建请求重发。

### A. 规范化与准入

- 在 `src/feishu.mjs` 显式处理 text、image、post，并保留 source endpoint、messageId、真实 sender、mentions、parent/root/thread。允许 image-only，不再以非空文本作为消息存在的唯一判据；展示用“收到图片”不是虚构的用户正文。
- post 按**接收** schema 解析白名单节点，保留图文顺序；不得用发送 post schema 直接代替。未知富文本媒体不能被悄悄压平成 caption；file/音视频/转发/卡片先显示明确 unsupported。图片作为 file 的识别与下载可以下一阶段接入，不能凭扩展名认定可信图片。
- 下载前完成 owner、来源应用与项目、受众、群权限、真实 @ 及路由校验；bot/app 来源不建任务。入站幂等键包含 endpoint/tenant、chat、messageId，B 多端观察仅在各自鉴权后归并。展示名称不作为身份。
- 私聊是第一条可独立验收路线。群图片气泡若没有可信 mention，不得为了可用而绕过既有 @ 条件；需要图文 @ 或另行设计显式关联流程。群正式投递仍以受众独立 provider 会话为前提。

### B. 有界下载与私有落盘

- 新建独立 `src/inbound-media.mjs`：输入由服务生成的 attachmentId 与绑定凭证上下文，模型不传 app/token、file_key、任意 URL 或路径；仅向固定官方 SDK 消息资源接口取流。拒绝控制字符/路径分隔与无效 ID；不可把附件名/URL 拼进 shell。若需要处理平台重定向，先核对官方域与凭证转发规则，未知来源拒绝，绝不跟随用户给的远程图片 URL。
- 原文件名、Content-Disposition、Content-Type、长度与图片内 EXIF 均是不可信数据。用随机内部文件名在用户私有应用数据区独占创建，目录 0700/文件 0600、NOFOLLOW，临时文件完成校验后原子提交；不写 Git 工作区、共享子工作区、可执行目录或连接凭证目录。
- 第一版建议 PNG/JPEG、每图最多 10,000,000 字节/40MP、每消息最多 4 图及独立总量/并发配额；这些是待采用的本地保守策略，不是平台或模型承诺。流无 Content-Length 也须逐块计数，超限/超时/取消立即销毁流与临时文件；不先 Buffer.concat 无限内容。
- 在隔离、有内存/像素/时长上限的解码器中验证内容，拒绝截断/伪装/解压炸弹；SVG/HTML 不渲染，压缩包、宏、任意文档不执行。GIF/HEIC 等待明确的格式适配，不默默只取首帧。标准化副本可去 EXIF/方向校正，原图及派生图受同一受众权限与留存策略约束。
- blob 与普通 state/snapshot 分开。建议默认 7 天留存、总缓存配额及过期状态；进行中读取用受控租约，过期先阻断任务再回收，不能无限 pin。SHA 用于完整性而非跨群授权/公开去重侧信道。日志/面板只给类型、数量、字节和脱敏错误码，不输出图像/base64、资源 key、签名 URL、凭证或绝对缓存路径。
- 不放宽现有 `readAttachment` 的项目范围/敏感路径守卫来“兼容缓存”。如需把用户附件原样外发，应走另一个受众校验的内部 attachmentId 接口；不能让通用出站命令任意读取整个私有缓存。

### C. 上下文、provider 与执行门

- 后续修改 `conversation-store` 的版本化 schema，增加附件与消息的原子关联；Journal 保存 parts/内部引用，不把大 base64 塞入 body 或公共快照。状态表能解释“已收件，但下载/模型输入受阻”。
- 为 context tools 增加受众预绑定的 attachment_read；参数只有内部 attachmentId，服务从当前 project/channel/conversation/agent/generation 校验来源与授权。群同伴可读范围须显式授权，私聊与其他群不可混入；缓存读取、下载结束及提交前重新检查撤权。MCP 可返回 image 内容，但需验证宿主真正向视觉模型转发；协议支持不等于当前客户端已支持。[MCP 官方 image 工具结果](https://modelcontextprotocol.io/specification/2025-06-18/server/tools#image-content)
- 提交器接收可信 parts 与媒体租约，在**同一绑定、同一受众、同一回合**转成 provider 图片输入；不把 image key、Markdown 路径或普通本地路径文本当图片。不支持则保持 blocked/unsupported，告知未投递，不能静默文本降级或要求 Agent“猜图”。
- 记录“服务已收件 / 附件已验证 / adapter 已序列化图片 / provider 已接受 / 回合已完成”的不同证据，核对 mediaIds、摘要、请求/回合 ID。接受文本或开始回合不证明全部图已传入，更不能证明模型内部视觉理解。撤权可阻止后续读取/投递，但不能假称擦除了 provider 已见内容。
- 缓存 API 的范围检查不是对同一 OS 用户、全盘 shell Agent 的强保密沙箱。若 provider 在别的主机，不能发送本机路径；需受认证的有界传输与该执行宿主的私有租约。已有私聊/群共享 provider 上下文仍不安全，不能借媒体支持绕开已批准的受众隔离前提。

## 5. 各 provider 的可靠输入能力与本仓库缺口

| Provider | 官方能力与建议输入 | 当前缺口及验收门 |
| --- | --- | --- |
| Codex | 当前官方 app-server 的 turn/start input 支持 image 与 localImage。优先把服务租约转成**结构化** localImage 项；它与“在文本里放路径”不同，且要求文件在执行宿主可读范围内。[OpenAI 官方文档](https://developers.openai.com/codex/app-server) | 仓库没有此提交器，terminal --text 没有附件契约；本次未查询实际 Codex binary/model。必须锁定目标协议/schema、验证视觉能力与图片项回执；新 app-server 不能冒充已有 TUI 的同一 writer，也不为群 resume 私聊 thread。 |
| Claude Code | Agent SDK 的 streaming input 支持 user message 中的 base64 image/source/media_type/data；单字符串 prompt 模式不支持直接图片附件。[官方 streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) | 仓库只发送终端文本，未安装/接入 Agent SDK 图片入口。先验证绑定的运行时与版本、图片结构、上限及完成结果，不能另起 SDK 进程抢占同一已有会话。格式缺 source 的图片在文档描述中可能退成文字提示，因此必须客户端先验证。 |
| Pi | 官方 v0.82.1 RPC 的 prompt 可携带 images 数组，使用 image/data/mimeType；成功响应只表示接受/排队/处理，不代表模型完成。[版本固定的官方 RPC 文档](https://github.com/earendil-works/pi/blob/v0.82.1/packages/coding-agent/docs/rpc.md) | 当前适配仍为 terminal text；需要受管 RPC 会话或受支持的同运行时扩展桥接、视觉模型声明与事件关联，不能向既有 TUI 直接写 RPC JSON。没有可用模型时保留阻塞，不能强制改账号/模型。 |

这些是官方文档中的可实现路线，不是本机兼容性实测。模型、账号、尺寸/数量/格式和工具图像转发能力必须逐 provider/version 验证；不宣称所有模型都能看图，不用剪贴板/模拟按键冒充可恢复的媒体提交协议，也不自动调用独立 OCR/外部识图服务。本次没有进行任何推理调用。

## 6. 建议拆分与验收

1. **可观察准入（本地）**：feishu 规范化/独立 parser 测试覆盖 image、image-only、post、多图与 file 类型；未支持类型可见、app sender 不任务化、陌生 owner/群不下载。只接入存储和影子状态，不向现有文本终端提交媒体。
2. **私有附件服务（本地 + 另行权限核准）**：独立流下载器/缓存/Store 引用契约与故障注入测试；缺权限、404/撤回、无长度、慢流、提前断开、超大/伪图/像素炸弹、恶意文件名、符号/硬链接、重定向、取消/重启/GC 均有确定状态。纯下载重试复用原资源与幂等键，不重复建任务；未知提交不重放。先核准最窄平台读取权限，再安排受控平台测试。
3. **受众与工具（本地）**：版本迁移、parts 原子写入、文本预算不吞图、同群/跨群/私聊拒绝、权限撤销、includePeers 与旧能力过期；缓存或工具故障不得绕开 Journal 准入。公开 snapshot/日志/开源 fixture 无正文、密钥、key、真实标识或图像。
4. **逐 provider 图片契约（不推理的 mock）**：选一个已具正式媒体入口的受管/桥接运行时，断言实际序列化的是图片项及正确字节，而非路径字符串；覆盖 caption + 多图顺序、能力拒绝、源文件替换、宿主不同、会话 rebinding、已接受后断线与恰好一次逻辑提交。先做私聊；群须先有独立受众会话。
5. **另行授权的真机端到端**：使用无私人内容、人工可识别标记的合成图片，经已核准应用发送，核对事件/附件/回合链与模型回答，再分别验收各 provider/version。不能以本报告、下载成功、模型泛泛回答或 mock 通过宣称上线；验证期间的外发、模型费用、权限/信任操作由具体授权控制。

预期文件责任：`src/feishu.mjs`（类型/元数据）、新增 `src/inbound-media.mjs`（下载与缓存）、`src/core.mjs`/`src/conversation-store.mjs`（状态与迁移）、`src/context-journal.mjs`/`src/context-tools.mjs`（受众引用与读取）、后续 `src/runtime.mjs`/provider adapters（一次性结构化提交及回执）、panel 投影（脱敏故障状态）；对应新增边界测试。本次仅提交本文，master 再安排实现。

## 附录：已执行的完整合成复现

将下段存为临时 `.mjs`，从仓库根目录运行它；仅使用 fake SDK/Orca 和临时 Store，结束时删除临时数据，不注册真实项目或调用模型。期望：事件 admitted 向量 `[1,0,0,0,0,0,0,0]`、downloads=0，以及后续四条断点断言通过。PNG 样本故意截断，不能当作有效图像 fixture。

```javascript
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const moduleAt = (name) => import(pathToFileURL(join(process.cwd(), 'src', name)));
const { FeishuConnection } = await moduleAt('feishu.mjs');
const { Store, createProject } = await moduleAt('core.mjs');
const { Runtime } = await moduleAt('runtime.mjs');
const { ContextJournal } = await moduleAt('context-journal.mjs');
const { OrcaAdapter } = await moduleAt('orca.mjs');
const { readAttachment } = await moduleAt('attachments.mjs');
let handlers, downloads = 0;
const seen = [], diagnostics = [];
const sdk = {
  AppType: { SelfBuild: 0 },
  Client: class {
    constructor() {
      this.request = async () => ({ code: 0, bot: { open_id: 'fake-bot' } });
      this.im = { messageResource: { get: async () => { downloads++; throw new Error('network forbidden'); } } };
    }
  },
  EventDispatcher: class { register(value) { handlers = value; return this; } },
  WSClient: class { constructor(options) { this.options = options; } async start() { this.options.onReady(); } close() {} },
};
const connection = new FeishuConnection({ appId: 'fake-app', appSecret: 'fake-secret', sdk,
  onMessage: (event) => seen.push(event), onError: (e) => diagnostics.push(e.code) });
await connection.connect();
const results = [];
for (const [type, content, chatType, senderType] of [
  ['text', '{"text":"caption"}', 'p2p', 'user'],
  ['image', '{"image_key":"FAKE_IMAGE"}', 'p2p', 'user'],
  ['post', '{"title":"caption","content":[[{"tag":"text","text":"caption"},{"tag":"img","image_key":"FAKE_IMAGE"}]]}', 'p2p', 'user'],
  ['image', '{"image_key":"FAKE_IMAGE"}', 'group', 'user'],
  ['file', '{"file_key":"FAKE_FILE","file_name":"example.png"}', 'p2p', 'user'],
  ['text', '{"text":"bot text"}', 'p2p', 'app'],
  ['image', 'not-json', 'p2p', 'user'],
  ['text', 'not-json', 'p2p', 'user'],
]) {
  const before = seen.length, errorsBefore = diagnostics.length;
  handlers['im.message.receive_v1']({ event_id: `fake-event-${results.length}`,
    sender: { sender_type: senderType, sender_id: { open_id: 'fake-owner' } },
    message: { message_id: `fake-message-${results.length}`, chat_id: 'fake-chat', chat_type: chatType,
      message_type: type, content, mentions: [{ id: { open_id: 'fake-bot' } }] } });
  await new Promise((resolve) => setImmediate(resolve));
  results.push({ type, chatType, senderType, malformed: content === 'not-json', admitted: seen.length - before, diagnostics: diagnostics.length - errorsBefore });
}
await connection.close();
assert.deepEqual(results.map((r) => r.admitted), [1,0,0,0,0,0,0,0]);
assert.equal(downloads, 0);
assert.equal(diagnostics.length, 1);
console.log(JSON.stringify({ eventBoundary: results, downloads }));

const dir = await mkdtemp(join(tmpdir(), 'cingcing-media-synthetic-'));
try {
  const store = new Store(join(dir, 'state.json'));
  await store.load();
  const project = createProject({ id:'p', name:'Synthetic', appId:'fake-app', ownerId:'fake-owner', workspacePath:dir,
    worktreeId:'fake-worktree', terminalHandle:'fake-terminal' });
  await store.transact((s) => s.projects.push(project));
  const submissions = [];
  const runtime = new Runtime({ store, secrets:{}, orca:{ send: async (_p, text) => { submissions.push(text); return {status:'input_accepted'}; } } });
  const source = { actorId:'fake-owner', chatId:'fake-chat', chatType:'p2p', source:'feishu',
    messageId:'fake-image', attachments:[{kind:'image',imageKey:'FAKE_IMAGE'}] };
  await assert.rejects(runtime.incoming('p', source), /消息/);
  assert.equal(store.snapshot().messages.length, 0);
  assert.equal(store.snapshot().deliveries.length, 0);
  await runtime.incoming('p', { ...source, messageId:'fake-caption', text:'caption' });
  assert.equal(submissions.length, 1);
  assert.equal(typeof submissions[0], 'string');
  assert.ok(!submissions[0].includes('FAKE_IMAGE'));
  console.log(JSON.stringify({ runtimeImageOnly:'rejected_before_queue', captionWithInjectedMedia:'one_text_submission_no_image_key' }));

  let append;
  const journal = new ContextJournal({ control: async (action, params) => {
    if (action === 'append') { append = params.input; return {messageId:'cm',taskId:'ct'}; }
  } }, ['p']);
  await assert.rejects(journal.record(project, {kind:'message',source}), (e) => e.code === 'context_input_invalid');
  await journal.record(project, {kind:'message',source:{...source,text:'caption'}});
  assert.equal(append.body, 'caption');
  assert.equal(append.attachments, undefined);
  console.log(JSON.stringify({ journalImageOnly:'context_input_invalid', journalAppendKeys:Object.keys(append) }));

  let sendArgs;
  const adapter = new OrcaAdapter({ command:'fake-orca', run: async (_bin, args) => {
    const result = args[1] === 'list' ? {terminals:[{handle:'fake-terminal',worktreeId:'fake-worktree',agentIdentity:'codex'}]}
      : args[1] === 'read' ? {terminal:{tail:[]}}
      : (sendArgs=args, {send:{accepted:true,prompt:{requestId:'fake-request',stages:['input_accepted']}}});
    return {stdout:JSON.stringify({ok:true,result})};
  }});
  assert.equal((await adapter.send(project, 'caption')).status, 'input_accepted');
  assert.ok(sendArgs.includes('--text'));
  assert.ok(!sendArgs.includes('--image'));
  console.log(JSON.stringify({ providerBoundary:'terminal_send_text_only', flags:sendArgs.filter((s)=>s.startsWith('--')) }));

  await writeFile(join(dir, 'truncated.png'), Buffer.from('89504e470d0a1a0a','hex'));
  assert.equal((await readAttachment(project,'truncated.png','image')).mimeType,'image/png');
  console.log(JSON.stringify({ existingOutboundGuard:'accepts_png_signature_only_not_full_decode' }));
} finally { await rm(dir, {recursive:true,force:true}); }

```
