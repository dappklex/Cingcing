# 飞书私聊图片接入 Codex 的验收

分支从 `282be94` 开始。该基线已合并图片来源目录 `65ccb72`、受控下载和缓存 `d7bd61b`、授权材料读取及发布复核 `31036c4`。基线图片收件只持久化摘要，受限 Codex owner pilot 的图片能力为 false。本机实测受限 v5 在 `turn/start` 对结构化 `image` 返回 `-32600 RPC unavailable in fixed Cingcing app-server`，没有模型请求。

本分支选用锁定的原版 macOS arm64 Codex 0.172.0 和 OpenAI Responses 的 `gpt-6.1-sol`。明确配置的 host 可以在原 FeishuConnection 上挂载一个私聊入口，并把该受众的原始路由及调用者证明绑定到实际 owned thread。图片资源键仅用于校验原消息和下载。图片在私有材料读取校验后以有界数据 URL 进入唯一一次 `turn/start`，保留图文顺序。现有 RPC 输入上限保持 192 KiB，读到的图片总字节上限为 128 KiB。 [模型支持的输入](https://developers.openai.com/api/docs/models/gpt-6.1-sol) · [Responses 图片输入格式](https://developers.openai.com/api/docs/guides/images-vision)

Core 行保存收件事实。同一项目的同一外部消息 ID 在并发、重复事件和重开目录后都没有再次提交。发送前重验原消息、受众、选中目标、绑定版本、agent、会话代数和确切连接。发送后撤权会关停该 owned turn，回执保留 `outcome_unknown` 并省略模型输出。每个视觉会话最多提交一轮，以免后续请求重带已撤回的图片历史。一次通用 turn ACK 只形成 `serialized_unconfirmed` 图片证据。

## 离线

9 项专用用例覆盖 Feishu SDK 回调、Runtime 原收件事务、真实来源目录、下载协调器、受控缓存、材料授权和真实 JSONL adapter。事件源、路由凭证发行者、远端响应和图片解码器使用合成替身。

- Feishu 连接注册的回调选中明确绑定的私聊。其余受众走普通入口，普通 DTO 和 Core 行均没有资源键。
- 同一消息并发、换事件 ID 重投、重开来源目录后仍只有一条收件和一个 provider turn。双图和文字顺序与输入一致。
- 不支持的图文节点、其他受众、错误 provider thread 和来源复核失败均未产生 turn。来源撤回时暂停中的下载零发出。提交回调中撤权时实际 stdin 零写入。
- 丢失 provider ACK 或在 ACK 后撤权，已写出的 turn 均只出现一次。撤权回执不包含模型正文。

`npm run check` 和临时目录构建均通过。全量并行回归有 3,284 项通过、3 项跳过、1 项在凭证夹具绑定 Owner 时返回 `owner_busy`。单独串行重跑该文件，3 项均通过。

## 真机

3 项测试使用本机 SHA-256 为 `f30a99714dc984876864239ef60563949b1e21421a7c9180422f51fd39186bc6` 的原版 Codex。测试沙箱只放行临时 HTTP loopback，使用合成 Feishu 资源、解码输出、API key 和模型应答。产品 adapter 经过真实 stdin/stdout，并发出真实 Responses HTTP 请求。

| 用例 | 本机观察 |
| --- | --- |
| 视觉输入 | Responses 收到 1 项 `input_image`，内容与 64×64 缓存 PNG 逐字节匹配。相同原消息重投时请求数仍为 1，原生回合完成。 |
| 应答丢失 | loopback 收到图片后断开，只有 1 个 Responses 请求，无重投。 |
| 写出后撤权 | loopback 收到图片后扣留应答，改变会话代数触发关停，回执为 `outcome_unknown`。请求数保持为 1。 |

真实 Feishu 读写、外部模型调用和账户登录均为零。模型对图案的识别、真实 Feishu 资源授权及解码器都尚待线上联验。当前 Main 的隔离 WS owner pilot 没有挂载此入口，现有受限 v5 不参与图片提交。

## 复跑

```sh
node --test --test-concurrency=1 --test-timeout=30000 test/feishu-codex-vision.test.mjs

CINGCING_VISION_NATIVE=/path/to/the/pinned/codex \
node --test --test-timeout=30000 --test-name-pattern='pinned native' test/feishu-codex-vision.test.mjs
```
