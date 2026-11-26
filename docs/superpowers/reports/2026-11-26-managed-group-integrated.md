# 群聊 A 与 B、私聊图片整合验收

整合基线 `cac773a`，引入 A 正式宿主提交 `0e1be3f`。整合分支保留主线的受管私聊、R7 续办及授权截止、独立私聊图片入口、B 离线多应用入口。群批准和设备认证仍限定 A 的单应用提案。B 在各应用下校验 owner、bot、租户和连接代次，通过选中 Agent 的出站 endpoint 保存原发送目标。

A 和 B 共用专用群账本中的原消息 ID、会话与发送回执。合并后的 schema 同时保存 B 的租户和端点观察，以及 A 的群批准与账户回执。私聊账本不创建这些表。A 在本地入账后确认飞书入站，设备授权和出站继续由同一个受管任务持有。A 选定群里的非文本消息不会创建群派发或误入私聊图片入口。B 仍能从原 A 回执定位同一逻辑会话。 [A 正式宿主范围](2026-11-26-managed-group-a-host.md) · [B 离线范围](2026-11-26-managed-group-b.md)

## 同一候选的证据

| 验收面 | 结果与口径 |
| --- | --- |
| 正式打包 | `npm run build` 和 Owner 候选、回退入口的配对构建成功。用临时宿主编译正式 Owner 组合入口，在合成站点证明下加载候选未修改的群模块。受限二进制完成本地大小、哈希和内嵌标记核对，应用级设备和模型 RPC 由隔离的 stdio 替身应答。 |
| A 与回执去重 | 打包入口用例 2 项通过。覆盖未批准→明确批准→设备挑战→账户回执→两轮和两个外部回复 ID，以及挑战中撤权。群图片只确认入站。相同原群消息改变事件 ID 再投后，账本仍只有一次原派发和一条原出站回执。引用该回执才派发第二轮。核对了模拟 SDK 返回的具体外部回执，以及群进程退出和私聊库字节隔离。 |
| B 离线 | 从同一候选的 `main.mjs` 运行跨 A 到 B 的入口用例通过。连通两个模拟应用，校验跨应用 owner 和租户，拒绝旧连接回调，合并同一消息的独立观察。实际调用采用固化的出站应用，并能引用旧 A 及另一 B 应用的发送回执。 |
| 私聊与图片 | 从同一候选的 Context Worker 运行 R7 与原私聊定向用例，12 项通过。相同源码下的图片入口用例 12 项通过，包括 3 项原版 Codex 0.172.0 进程加本地隔离 HTTP。图片原消息重投、HTTP 回应丢失和写出后撤权均只有一次请求。现有私聊图片入口仍沿原明确绑定的路径运行。 |
| 补充回归 | 712 项通过，覆盖 Runtime、入站图片服务、群路由、受管执行、迁移、发送和回执。包括原发送 CAS、迟到的精确回执和回执确认丢失后的去重。Manifest 和语法检查通过。 |

普通入口、群模块与 Context Worker 的 SHA-256 分别为 `187fa97c4f939f42a043b7dfda993252d2684bce89e46eb9881b2e647de8a354`、`7044ce6f08bd9eea8cc094d4e83addbc479b3789ee69b009942766deb7e4c16a`、`2e24a16d18378aaa21f4096dbf2d3a9344a4fd2ff1677737e443a4709365879a`。构建和测试使用有截止的临时目录。没有启用任何生产群、改动生产应用权限或产生真实飞书业务请求。

## 复跑

将 `CINGCING_BUILD_DIR` 指向新建的临时目录后运行 `npm run build`。以 `CINGCING_GROUP_TEST_ENTRY=<目录>/main.mjs` 运行 A/B 打包入口和 R7 定向用例。该变量使 A 使用同一个已编译群模块、B 使用已编译主入口、R7 使用该候选的 Context Worker。图片的原生用例以 `CINGCING_VISION_NATIVE` 指明测试所锁定的 Codex 0.172.0，子进程在隔离环境内向本地替身发 HTTP 请求。

```sh
timeout -k 8s 115s node --test --test-concurrency=1 \
  test/managed-group-host.test.mjs test/group-routing-entry.test.mjs

timeout -k 8s 160s node --test --test-concurrency=1 \
  --test-name-pattern='prelogin-successor|two fresh successor DMs|native provider reply loss|withdrawn-after-close|successful business revocation|panel-original-cutoff|panel-binding-changed' \
  test/prompt-integration.test.mjs test/managed-runtime-route.test.mjs

timeout -k 8s 93s node --test --test-concurrency=1 --test-timeout=30000 \
  test/feishu-codex-vision.test.mjs
```
