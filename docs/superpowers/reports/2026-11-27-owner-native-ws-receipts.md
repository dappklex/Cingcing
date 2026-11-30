# 受限 v5 两轮本地 WS 与原发送回执

基于 `c4a17a2` 的打包实验完成了两次选入。原 Context SQLite 有一份已释放的 owned session、一个模拟登录意图、两次提交、两个接受回执、两个模型终态和两个不同的 sent 回执。原生模型连接只有一次 WS 101 升级，收到四个模型请求帧，HTTP 模型回退为零。原发送器两次调用本地飞书 HTTP 服务，分别收到 `fixture-receipt-2` 和 `fixture-receipt-3`。编号 1 属于夹具前面的普通负责人消息。

## 接线及证据边界

打包的测试宿主和 Main 共用同一个 esbuild 模块图，Main 通过真实 fork 启动同次构建的独立 Context worker。测试走项目负责人私聊选入、原临时 SQLite 和原 C2 发送器。生产专用插件激活外壳依赖真实 Electron 父进程、发布目录、宿主身份和物理数据库，本实验使用隔离的测试宿主入口。

原控制器的 `checkPolicy` 在登录前和账户核验后都会检查配置。它拒绝显式 `openai_base_url` 和自定义 `chatgpt_base_url`；设备验证链接也必须符合官方地址契约。实验用同一只读制品（481106512 字节，SHA-256 `2a46804752d7722bb3f1b321e77ea36b6f2abfc71e490e457e995854cccce62f`）启动了两个隔离进程。

- 控制器所属进程处理实际配置、thread/start、建线程前及指定线程后的 MCP 目录。账号观察和设备认证回执使用本地替身。第一条发送回执打开第二轮输入，原账户与额度控制照常运行。
- 实验进程使用独立空 HOME、合成 OAuth 签发端和本地模型服务。它完成真实原生设备协议及账户校验，并以相同的规则、模型和 read-only 策略打开自己的线程。两次 turn/start 都逐字使用控制器在 SQLite 提交边界实际写出的 input。每次模型工具调用都由原 Context 阶段持有的临时授权访问实际 MCP HTTP。只有已选择输入对应的 message_get 和 conversation_read 能通过这个测试转发点，授权 token 留在 Context 测试进程内。
- 测试在每轮原生完成后将该轮原始 stdio 帧按顺序交给控制器，映射所属线程 ID 和请求回复 ID。原生 turn ID、事件顺序、工具输入输出和终态正文均保留。两个线程 ID、两个原生 turn ID 与原账本的关联可在 `owner-ledger.json` 核对。这种接线覆盖终态及发送关联。单个正式账号进程直连官方模型、真实飞书送达及流式事件到达间隔仍待验证。

## 实测差异和修复

| 条件 | 首轮观测 |
| --- | --- |
| 原 c4a17a2 转录解析器 | 在 `warning` 帧停止，未取得首条发送回执 |
| 仅支持固定的 Code Mode 缺失提示 | 在 `thread/tokenUsage/updated` 帧停止，未取得首条发送回执 |
| 两项都修正 | 两个原生 turn ID 分别关联原库的接受、终态、outbox、sent 和外部消息 ID |

受限 v5 在创建 turn context 时可发出一次缺少旁置 code-mode host 的固定警告。解析器只在已绑定的原线程有在途提交时接受这一条，匹配固定制品的兄弟路径和完整 fail-closed 文本。线程用量通知继续核对原线程与当前 turn，只接受固定 0.170 结构与安全非负整数。两种通知均不能产生回执或最终正文。四项反例验证未知警告、重复警告、负用量和外来 turn ID 均导致已提交结果未知，保留一次提交且没有 outbox。

首次搭建测试包时缺少账号观察器的脚本资源，补上与正式构建相同的资源复制后才进入上述原生测试。最初的独立 WS 控制样本返回无 phase 的模型正文。联测模型服务显式发送 final_answer，以满足原发送器的终态正文契约。

## 四个实际请求

| WS 帧 | 内容 | 从上一响应继承 | 本帧输入项 | 合计 |
| --- | --- | ---: | ---: | ---: |
| 1 | 第一条选入，完整声明两个工具与规则 | 0 | 6 | 6 |
| 2 | message_get 返回第一条实际合成 SQLite 消息 | 7 | 1 | 8 |
| 3 | 第二条选入，仅追加新的用户输入 | 9 | 1 | 10 |
| 4 | conversation_read 返回本轮消息，未知工具返回拒绝 | 12 | 2 | 14 |

回放按同一连接上已完成的 previous_response_id 重建上下文。每个有效请求都只有一份规则和两个原始工具 schema（SHA-256 `06c82c9194d290fe2ff8ad6dfde0eed71e89921a5894e6c9a21a8889189bda86`）。两条用户消息的完整文字包含各自的 SQLite messageId 和 seq，均逐字匹配真实 WS 帧。每轮模型终态文本也逐字匹配本地飞书 HTTP 请求。

## 复跑

在原 macOS arm64 工作树使用已挂载受审制品、项目 Node 依赖与 Python 3.11+。主脚本核验制品以及归档测试脚本、模型目录、工具定义和 argv 的摘要，在新的私有目录生成隔离适配副本并输出该目录。每组进程有外层截止和退出清理。

```sh
/usr/bin/caffeinate -i python3 test/helpers/run-owner-native-ws.py
/usr/bin/caffeinate -i node --test --test-concurrency=1 --test-name-pattern 'restricted native turn metadata refuses|native v5 prelogin and the device-login stand-in|verified original fork opens|original v5 fork persists two completed receipts' test/context-worker-interactive-auth.test.mjs test/prompt-integration.test.mjs
```

本次打包联测 1/1 通过，四帧独立回放通过，定向回归 7/7 通过。第二组包含上述四个反例。原始 WS 输入摘要为 `30a0773e20a626bd1839b03a2bf8995258a1fca44c96e6f43a45c51c3e467620`（整份 socket.jsonl）。模拟消息和线程每次重新生成，复跑比较因果关联与实际内容。

本机持久证据目录为 `/Users/shuli/orca/workspaces/Cingcing/cingcing-main-sender/.superpowers/evidence/owner-native-ws-30bfa4`。其中保存原 WS 帧、转交前后的请求、原生应答、实际 MCP 调用、原库回执投影、两个拒绝帧、运行日志及 SHA 清单。生产账本与已有登录额度保持原状态。
