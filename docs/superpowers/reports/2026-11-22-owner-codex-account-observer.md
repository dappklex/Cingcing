# 原负责人 Codex 账户见证

原 Main 的私有调用点可以导入 `observeOwnerCodexAccount`。三个参数来自原 Main 的受信任装配。项目面板和项目 token 不接收这些参数或返回见证。

```js
const receipt = await observeOwnerCodexAccount({
  assertBindingCurrent,
  threadId,
  workspacePath,
});
const accountPredicate = receipt.consume();
```

`assertBindingCurrent` 同步复核实际原 tracker 的项目证明、原 owner 和原产品绑定，成功时返回 `undefined`。调用前、观察后和消费时都会检查。观察器独立核对固定官方 macOS arm64 CLI、同 UID 进程、原工作目录和该进程打开的精确线程文件，以及默认持久存储的选择。发现多个匹配进程、进程被替换、绑定改变或范围无法证明会拒绝。旧 PTY 的可投递状态由入口从产品绑定单独核对。

官方 CLI 子进程通过 `accountSession/list(false)`、`account/read(refreshToken:false)` 和再次不刷新的缓存列表核对活动会话、用户、套餐、当前工作区和实际后端。安装标识只放行精确路径并校验前后完整性。其他写入限于临时目录，执行限于固定 CLI，HTTPS 转发只接受官方目的地，hooks、plugins 和远控启动关闭。子进程的协议和原始账户字段留在内存。传回的 `userIdSha256` 是按协议直接对用户 ID 做 SHA-256，历史报告带域前缀的摘要不能代入。

见证四字段经过现有 `snapshotCodex170AccountWitness` 校验。`consume()` 距读取完成最多 30 秒，用过或拒绝后即销毁。入口可将成功结果作为现有私有 `createManagedInteractiveAuthSource` 的 `accountPredicate`。实际执行仍由受审的原入口、登录消耗和回合账本决定。 [观察入口](../../../src/owner-codex-account-observer.mjs) · [固定 CLI 子程序](../../../src/owner-codex-account-probe.py)

```sh
node --test test/owner-codex-account-observer.test.mjs
PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 test/owner-codex-account-probe.test.py
```

脱敏实机检查由临时宿主使用原项目绑定作同步断言，四字段均验证成功，第二次消费拒绝，旧产品 PTY 仍为 orphaned。该检查覆盖实际官方读取与私有模块，不替代负责入口工作区的生产接线验收。 [实机状态日志](/tmp/cingcing-owner-witness-live-check.log)

本次 5 项 Node 与 3 项 Python fixture 通过。观察器单独打包并导入成功，完整打包输出中已确认 Python 子程序与源码一致。完整打包在 Feishu WS 独立依赖检查处退出，同一个错误已在指定基线 `387f6ee` 复现。 [定向测试](/tmp/cingcing-owner-witness-final-fixtures.log) · [基线打包日志](/tmp/cingcing-owner-witness-baseline-build.log)
