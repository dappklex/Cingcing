# 入站媒体第一阶段短计划

范围：严格规范化与可观察阻塞，不下载、不读取图片、不向 provider 提交媒体；保留本分支 onboarding，最终提交只包含媒体增量。

1. 先跑现有 Feishu/Runtime 边界测试；为纯 parser 写 text/image/接收 post 的顺序、真实 mentions、未知字段拒绝、app 忽略及资源 key 脱敏测试，观察失败。
2. 新建独立 parser，以锁定 SDK 的接收 post（直接 title/content，不是发送语言包装）为契约；图片仅保留顺序标记，不持久化 resource key；完整非文本消息阻塞，不抽 caption 执行。
3. Feishu 接入 parser；Runtime 只在既有准入通过后记录内部引用、类型/计数与 unsupported 状态，和唯一原聊天通知同事务写入；媒体分支早于 slash/文本入队。
4. 测试重复、并发、原 owner/群撤权、明确 p2p/group、延迟通知 drain 再校验、重启不重放，以及 state/snapshot/history/prompt 无 key/原始富内容；保留文本回归。
5. 以精确测试验证红绿，再跑全套、check/build 和必要的假连接集成；只提交 parser、Feishu/Runtime 媒体边界、相关测试及本计划，不触碰 native/lifecycle/错误告警/群纯 router。
