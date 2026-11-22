# 安装、升级与卸载

这是从本地源码构建的开发预览。已验证 macOS + Orca 1.4.255，要求 Node.js 22+ 与 npm。manifest 最低版本为 Orca 1.4.248；其后台 worker 生命周期能力是下限声明，其他版本和系统未获得同等端到端保证。安装器会拒绝低于下限或无法识别的版本。当前安装器自动化测试使用隔离目录和替代宿主，没有据此宣称真实安装、升级或卸载已经完成验收。

## 安装前

取得可信源码后先审阅代码、锁文件和 manifest。`npm ci` 会联网获取依赖；Orca 安装的 trusted-worker 可访问本机项目、调用终端、启动 Agent、写入工作区并保存自己的 secrets。请核对实际安装授权内容。

**若已经通过 `plugin dev watch` 加载 Cingcing，先在 Orca 停止该开发加载并停用/卸载对应开发实例，保留状态，再启用安装版。** 同一个状态目录只能有一个 worker。安装器不自动卸载、杀进程、清锁或改动开发加载，不保证自动发现跨开发/安装环境的冲突。遇到运行锁请按[排障指南](troubleshooting.md)核对实例。

确保 `node`、`npm` 和目标 Orca CLI 在 PATH。宿主选择顺序为：

1. `ORCA_CLI_COMMAND`：完整可执行文件名/路径，路径可以包含空格；不是 shell 命令字符串。
2. 设置 `ORCA_DEV_REPO_ROOT` 时选择 `orca-dev`，该环境变量也传给子进程。
3. Linux 使用 `orca-ide`，其他平台使用 `orca`。

选择后失败不会换另一套宿主。显式选择开发宿主时，安装目标仍固定为该宿主的 **local** 插件环境。

## 源码安装入口

在源码目录中运行（也可以用安装脚本的绝对路径从其他目录运行）：

```sh
node scripts/install.mjs --help
node scripts/install.mjs --dry-run
node scripts/install.mjs --prepare-only
node scripts/install.mjs
```

等价入口是 `npm run install:plugin -- <选项>` 和 POSIX `sh ./install.sh <选项>`。没有名为 `install` 的 npm 生命周期钩子；`npm ci` 不会自动安装宿主插件。

`--dry-run` 只读 manifest 并显示计划，不执行子进程、不写文件。`--prepare-only` 会执行依赖安装、测试、构建和 Orca 验证，但不会执行宿主安装。模式选项互斥；未知、重复或缺值参数会在执行前失败。

正常流程：

1. 检查 Node.js 版本、`npm --version` 和目标 Orca 的 `--version`。
2. 在源码根目录依次执行 `npm ci`、`npm run check`、`npm test`。
3. 设置 `CINGCING_BUILD_DIR` 为源码内 `dist/install/cingcing` 并运行构建。
4. 执行 `orca plugin validate '<暂存目录>' --json`。
5. 执行 `orca plugin install '<暂存目录>' --environment local --json`。

以上 `orca` 代表前述选定宿主。任何步骤失败都会停止，不自动重试或跳过校验。构建不会覆盖开发目录 `dist/cingcing`；任意非空非构建目录也不能用作构建输出。

当前根 manifest 指向编译后的 `main.mjs`，源码入口实际位于 `src/main.mjs`，因此**不要直接执行 GitHub 仓库地址安装**。待发布可验证的编译资产或调整发布结构后才可增加该入口；本文不提供尚不存在的下载地址。

## 人工授权与退出码

首次安装可能在真正安装前退出 **3**，输出权限和授权指纹。这是 Orca 的审阅步骤。核对来源、路径和权限后，再显式运行：

```sh
node scripts/install.mjs --approve '<fingerprint>'
```

把占位符替换为你审阅的真实指纹。脚本只原样传递你提供的值，不从平台输出提取指纹、不自动重试授权、不跳过同意。准备步骤会重新运行；若源码变化导致指纹改变，应重新审阅。

子进程退出码原样保留（含 3）；无法启动、版本拒绝、超时或信号中断返回 1。脚本显示失败命令及平台输出。超时不证明宿主没有安装，先查看 Orca 的插件列表/管理界面，再决定是否重试。不要把含凭证或私人标识的输出直接贴到公开 issue。

## 升级、卸载与备份

升级前暂停重要投递，停用插件并确认 worker 已停止，再备份 `~/.local/share/cingcing/state.json`。其中包含项目路径、owner 身份、历史文字和决策，按私人数据保存。凭证在 Orca secrets 中，复制 state.json 不会复制凭证；不要将 secrets 导出到工单或仓库。项目中的 `.cingcing/connection.json` 含本机能力令牌，也不应公开备份。

审阅新源码，执行同一安装流程；不要同时激活旧开发版和新安装版。升级后检查项目连接、负责人绑定、原生同步状态和一次无副作用文本往返。Orca 升级可能使内部原生同步接口失效；显式 CLI 回复仍是主要交付方式。

卸载时先在 Orca 插件管理中停用，再移除 Cingcing 安装项。不要猜测 CLI 子命令，必要时查目标宿主的 `plugin --help`。卸载不等同于抹除私人历史；确认备份和保留策略后，再手动处理状态文件、项目连接文件及 Orca 中对应 secrets。恢复状态只应在单 worker 停止时进行；结果不明的投递不能自动重放。
