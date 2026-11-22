# 贡献指南

欢迎针对明确的复现问题或小范围改进提交变更。开发预览优先保证 owner 隔离、原会话投递、可核对回执与本机状态安全。

## 本地准备与验证

要求 Node.js 22+ 与 npm。已验证宿主环境为 macOS + Orca 1.4.255；单元测试不需要真实飞书账号。

```sh
npm ci
npm run check
npm test
npm run build
npm run demo
```

`npm run build` 默认写入 `dist/cingcing`。如本地已 watch 该目录，改用新建的空输出目录，例如 `CINGCING_BUILD_DIR=dist/review npm run build`，防止开发 worker 热重载。构建输出只允许空目录或已识别的 Cingcing 构建目录；不要选择源码或用户资料目录。

安装器测试使用替代子进程执行器，不安装/卸载插件、不发送真实飞书消息。新增行为先写能观察实际效果的失败测试，再实现；测试不能以源文件包含某段字符串代替执行行为。涉及飞书或宿主时使用测试边界，真实联调需使用明确授权的测试应用和非关键项目。

面板修改可运行 `npm run test:ui`；需要本机 Chrome 或另行准备 Playwright Chromium。该命令会更新文档截图，提交前检查截图是否意外带入私人数据。`npm run demo` 使用示例数据，不接入真实应用。

## 提交与讨论

说明触发条件、变更后的行为、验证命令和限制。新增依赖说明必要性；保留锁文件一致性。不要顺带修改不相关的未完成工作。公开 issue/PR 只能包含匿名化复现，不附真实 App ID/Secret、open_id、chat_id、令牌、授权 URL、私人项目路径或会话日志。

安全漏洞请走 [SECURITY.md](SECURITY.md)，不要先公开 exploit 或凭证。发布步骤和尚未完成的隐私审计见[发布指南](docs/releasing.md)。
