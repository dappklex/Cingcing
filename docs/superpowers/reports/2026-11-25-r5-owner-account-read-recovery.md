# R5 账户观察失败的恢复入口

在临时目录复制已部署的 R5 Main bundle 和相邻 Python helper，用本机实际 Orca Helper 和 plugin-host loader 加载。Fixture 仅导出观察器，不执行 R5 默认 activate。同步与异步均执行真实 `inspect`，后者取代 `observe`。实际线程和工作目录通过，helper 路径确实相邻且可读。当前持久的 owner 专用 anchor 也与该线程、项目目录和已绑定目标一致，未观察到 owner reset fence。这个实验证明能从实际 loader 到达 helper，并证明原生产错误无法凭 bundle URL 或本地文件权限解释。它未执行原 Main 的私有运行时绑定回调，只核对已保存的关联。 [实际 R5 loader 证据](/tmp/cingcing-r5-actual-loader.log)

Orca 的 `command.invoke` 将异常统一包装成 `action_failed`。R5 观察器对各类错误共享一句 message，只在异常 `code` 属性区分。本机生产插件日志没有这两次调用的子错误，历史失败阶段无法恢复。独立的读取成功只覆盖其自身一次请求和当时的绑定状态。

补修后错误第一行保留固定阶段及脱敏代码。阶段 `before` 包含绑定起检和 helper 路径，`observe` 包含子进程启动、初始化、缓存和路由读取，`after` 包含回读与绑定复核，`consume` 包含租约及原进程复核。只允许预先定义的代码通过，子进程原文、命令参数、stdout/stderr 和账户信息不拼到消息。实际 Orca loader 对重新打包的版本注入 EACCES，收到 `observe/OWNER_ACCOUNT_HELPER_PERMISSION_DENIED`。 [修复后 loader 证据](/tmp/cingcing-r5-actual-loader-patched.log)

## 恢复步骤

1. 立即复跑同 loader 的无账户 RPC 检查。它使用原产品绑定和 helper 的真实 `inspect`，可以先确认当前线程、包内脚本和宿主进程执行权限。看到最后的 `OWNER_ACCOUNT_OBSERVATION_INVALID` 是夹具预期，它故意把 inspect 回包交给 witness 解析作为防误用检查。

   ```sh
   r5_loader_fixture=$(cat /tmp/cingcing-r5-actual-loader-path)
   node "$r5_loader_fixture/run.mjs" "$r5_loader_fixture"
   ```

2. 将本次观察器补修提交摘到负责人审查的 R5 源分支，重新构建带站点绑定的候选，并沿现场说明的 `verify` 和已有 v6 写入者交接流程复核。R5 正在运行的目录由负责人管理，本次构建仅用临时目录。常规包的构建和 Python 文件对比已通过。构建时需要真实的依赖目录，symlink 会使 esbuild 将依赖报告为外部路径并触发既有 WS 依赖边界检查。 [构建日志](/tmp/cingcing-r5-observer-build-regular.log) · [R5 现场流程](/Users/shuli/orca/projects/Cingcing/.superpowers/releases/owner-pilot-v5-r5/R5-OPERATIONS.md)

3. 如果进入现场已批准的启动窗口，负责人保留第一次返回的阶段与代码。发现 `before/OWNER_ACCOUNT_HELPER_ASSET_MISSING` 时核对发布清单和相邻脚本，发现绑定变化时先复核原 Feishu 代际、项目 epoch、当前 owner anchor 和原批准，发现 `observe` 的初始化、缓存或路由拒绝时仅做相应的读取诊断。每次现场开始前确认输入仍未激活且没有新账本或消费事实。只有已分类故障修正后才重新开始。

这次完成的是错误传播修复和无启动的恢复入口。两次生产请求的具体失败原因仍未知，生产启动及认证调用均由本次任务范围之外的现场负责人掌握。
