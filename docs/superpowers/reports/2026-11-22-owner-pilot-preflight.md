# 负责人侧试运行离线预检

核对工作区 `f495a80` 和主线 `7e9a2ff` 的已提交代码。**当前结论为拒绝启动。** Main 能验证原组件身份，但现有入口缺少将两份原始决定绑定到本次候选的可信生产者。本预检不授予启停、登录或模型提交权限。

## 两份决定的证据

| 决定 | 已有离线证据 | 启动前仍需从原 Core 核对 |
| --- | --- | --- |
| 真实试运行 | 先前负责人记录给出完整 ID `e9b86a3d-495f-4114-9b3e-8cc4eb794881`、选择 `current_subscription_readonly` 和交付定位符 `cdbd2690`。范围为当前订阅、原账户、原负责人、当前模型两轮只读。历史本地观察将模型定位为 `gpt-6.1-sol`。 | 从原始卡片回执确认完整交付、项目、决定版本、解析操作者和目标，核对本次候选群及绑定修订是否被明确批准。交付短标识只能定位。 [此前资格报告](/tmp/cingcing-codex-pilot-qualification.rNKWAS/report.md) |
| 一次隔离登录 | 主线已记录用户批准在同一账户和工作区进行一次隔离登录。 | 本次可用的离线材料没有这一决定的完整 ID、原始卡片回执、版本及绑定目标，也无法验证精确账户和工作区关联。须保留为缺证。 [主线进度](../../development-backlog.md) |

既有 v5 离线报告记录真实回合已用 **0/2**。这是历史记录，预检不能据此签发新的剩余额度。两份决定应分别核对，登录批准不改变真实试运行范围，试运行决定不能补齐登录回执。 [v5 离线记录](/tmp/cingcing-v5-binding.cjZvsJxV/review.md)

## 第一个可复现断点

原 Runtime 卡片经 `cardAuthorized` 和 `applyDecision` 校验项目、原 owner、决定版本、失效时间及回放。存在显式群目的地时会核对已发卡消息和群授权。旧私聊事件可能缺少卡消息字段，预检必须将这种记录视为缺证。同一 Core 事务记录 `resolvedBy/resolvedAt/choice`、`project:card:eventId` 和保留原卡片输入的 inbound `kind:decision`。 [Runtime](../../../src/runtime.mjs) · [Core](../../../src/core.mjs)

Main 的 `claimAtomicManagedComposition` 只接受原 Runtime、Store 和 ContextService。其 `attachAuthority` 仍直接收受信任构造器提供的 `approvedRecords`。A1 复核项目、原 owner、应用、绑定修订及实际目标，但 `decisionRef` 仅为字符串。现有 `startAtomicManagedFixturePilot` 只接受固定 fixture 可执行路径、摘要和模型。生产默认走 legacy 入口。主线的受限 profile 制品绑定未增加原始决定到 Main 的入口。 [Main](../../../src/main.mjs) · [A1](../../../src/managed-pilot-authority.mjs)

在原 Main fixture 中，直接断言 `claimed.snapshot().decisions` 是空数组，再断言已返回的原 A2 attachment 仍为 `liveEligibility: "unqualified"`。现有固定 fixture 测试同时验证零 auth declaration、零 route 请求、零 provider trace。该结果证明目前缺少决定来源消费，并未发现生产入口可用合成决定登录或提交。 [探针](/tmp/cingcing-owner-offline-main-witness.mjs) · [探针输出](/tmp/cingcing-owner-offline-main-witness.log)

## 预检流程与验收条件

优先沿原 Main 做一个私有只读预检，返回不携带原始回执内容的拒绝原因及候选范围摘要。公开卡片和 `default-target` 操作可提供原始事实，不能自行开启 pilot。离线预检成功只证明记录关联，交给未来的同一 Main 私有启动点重新核验。

1. **取原始决定。** 仅从当前原 Main 持有的 Core 取一个一致快照。按受审核的两个完整 ID、确切项目及决定类型分别查找单一最新版本。每条都要关联原始已发卡、同一消息及会话中的解析者、同项目 `kind:decision` 原始输入和同事务的 `project:card:eventId`。核对版本、选项契约、选中项、时间与生效期限。找不到决定、只有摘要、缺完整回执、重复或新版本都拒绝。通用 Agent 可创建决定卡，选项字符串本身不能绑定候选。如果两份决定只确认政策和登录权限，还需现有负责人侧可信来源明确绑定本次候选。
2. **固定项目与目标。** 在该原 Main 关联上比对有效项目、原 owner、应用与端点、明确允许的试运行群、canonical channel/Agent、选定目标、绑定修订、工作区真实路径和 profile/契约版本。审批版本、绑定修订与 fork 鉴权版本分别校验。保持原 Tracker 证明，切换后又切回也不能恢复旧授权。不能将作出决定的负责人会话推断为 pilot 的执行目标，或用另一个项目的同名群、ID 或目标替代。
3. **保留或恢复原负责人。** 首选保留原项目默认负责人、私聊和既有群路由，仅为已批准的独立试运行群设置明确目标。启动前和停止后核对原负责人目标的物理元组、默认项及所有原 chat 选择。若实际临时切换过，且恢复动作已获准，走现有 `default-target` 对当前原目标重新发现并提交；只恢复被临时改动的范围。若当前绑定变化、位置丢失、原目标缺失或不能确认，报告未知并保持 pilot 栅栏。继续按原目标结算已接纳回执，禁止向恢复后的负责人重发旧事务。已经被拒绝的试运行群不能作为恢复 owner 的手段回落到 legacy。
4. **单独核对真实预算。** 两轮是实际 provider 的显式提交上限。Main 的两个来源槽与最多两条业务输入是保护措施，也可能被拒绝输入占用，不能作为真实提交计数。验收须对同一批准、原 source/dispatch/turn 和 provider 提交边界对账。缺提交结果时保持额度占用和未知，重启、重复事件、查询和更换目标不能重置预算或允许第三次提交。工具续轮产生的 HTTP 请求数与显式提交数分列。一次隔离登录的资格、实际挑战和结果另计，对同一现有账户与精确工作区核对通过后才可进入未来模型门。离线 fixture 不占真实额度，精确额度仍须原始提交证据。
5. **保持关闭。** 缺任一证明即停在只读结果，零 attach、reserve、auth declaration 和模型提交。未来受审的入口应在现有私有 Main 装配点、实际挂接前重验同一原 Store、Tracker、Owner 及 service，并在审批撤销或改版时同步封住新工作。首次 live 仍依赖独立的受限执行器、已批准的候选和原写入者证明。Astra 的 fork/controller 不属于这项设计。

### Fixture 检查矩阵

| 场景 | 安全预期 | 本次验证层 |
| --- | --- | --- |
| 缺任一决定、只有相同选项名或合成 `decisionRef` | 未来预检拒绝，零启停动作 | Main 探针确认当前只有未获资格的 A2，现有 fixture 固定入口零声明。完整两决定 gate 待实现 |
| 跨项目卡片、其他群的同名目标，或版本已过时 | 无原回执关联或无当前项目证明 | Core actor/version/expiry/replay、Runtime 原卡消息比对、A1 原 Tracker 和当前目标 fixture |
| 绑定发生变化、切回原负责人或恢复目标已不在 | 原证明失效，现有原目标继续承接既有回执，无法确认时停止 | A1 允许列表 ABA、Runtime 绑定与目标重查、原 child 决定在切回 owner 后仍指向 child |
| 登录额度耗尽、已提交两轮、未知提交或重启 | 不再登录或起第三轮，原状态保留 | 验收边界设计。真实预算对账仍需原 provider 提交账本，本轮未产生登录或模型回合 |

## 复跑记录

```sh
node --test --test-concurrency=1 --test-name-pattern='^default assembly has no declaration|^retired original attachment cannot start|^decisions enforce actor, version|^decision is delivered only once|^allowed groups still cannot submit a decision|^child decisions retain the original target|^operator default-target (chatId|rechecks current authority|refuses absent)' test/core.test.mjs test/runtime.test.mjs test/prompt-integration.test.mjs
node --test --test-concurrency=1 --test-name-pattern='^implicit owner|^shape-correct/foreign|^group allowlist committed|^exact approval schema|^custom target must exist|^a real foreign Tracker' test/managed-pilot-authority.test.mjs
node --import /tmp/cingcing-owner-offline-main-witness.mjs --test --test-concurrency=1 --test-name-pattern='^default assembly has no declaration' test/prompt-integration.test.mjs
```

结果依次为 **19/19、6/6、1/1**。探针只加入本地 fixture 断言，其断言位置是 `setup` 里 `claimed.attachAuthority` 返回之后。未读取实际 Core 持久状态、调用登录或模型、运行受限制品或部署。 [Core/Runtime/Main 日志](/tmp/cingcing-owner-offline-entry-fixtures.log) · [A1 日志](/tmp/cingcing-owner-offline-authority-fixtures.log)

## 只读实现与后续核对

本节更新此前的缺决定进度。负责人已从原 Core 核实试运行决定 `e9b86a3d-495f-4114-9b3e-8cc4eb794881` 和隔离登录决定 `38c2f6b4-6d13-4289-836a-d664870e89be`，均为 version 1、resolved、有原 messageId，且项目和 terminalHandle 与当前负责人一致。本工作区仅以临时 Core 复跑，不把该说明或这两个 ID 作为输入授权。当前批准范围收敛为同项目私有测试会话，前文提及试运行群的假设不适用。

预检未挂接到 Main 的默认入口。调用方传入原 `runtime/store/service`，请求只描述精确项目、应用、owner、绑定修订、owner 物理元组和私有 chat。两份决定的完整 ID、v1、允许选择和完整选项 ID 集合由模块私有固定，调用方传入决定、选择或选项合同会被拒绝。试运行只接受 `current_subscription_readonly`，隔离登录只接受 `allow_same_account_ephemeral_login`。完整同名合同和回执换用另一个 ID 仍找不到原决定。显示标签取自原记录，合成 fixture 使用合成显示标签，这次固定的是经过负责人核实的选项 ID 及选择语义。 [预检实现](../../../src/managed-owner-pilot-preflight.mjs)

现有 Main 私有关联验证实际 Runtime、Store、ContextService，再从该原 Core 读取一次快照。预检只以固定 ID 定位，从实际已发卡、解析回执及同事务卡片事件复核当前项目和绑定。历史卡片的到期时间用于确认当时的选择在有效期内。新的上线期限、独立执行会话新鲜度和历史绑定 ABA 仍需启动阶段的原始证明。

即使匹配，结果仍为 `liveEligibility: "unqualified"`，并明确列出账户、工作区和真实回合预算待核实。项目及私有目标只表示当前检查到的记录关联。预检不写 Core、不占用预算、不创建 attachment 或声明。现有目标切回 owner 后也只能重新检查原记录，旧回执不会因此成为新权限。

```sh
node --test --test-concurrency=1 --test-name-pattern='^owner pilot preflight|^default assembly has no declaration|^retired original attachment cannot start|^decisions enforce actor, version|^decision is delivered only once|^allowed groups still cannot submit a decision|^child decisions retain the original target|^operator default-target (chatId|rechecks current authority|refuses absent)' test/core.test.mjs test/runtime.test.mjs test/prompt-integration.test.mjs
```

新增 fixture 从真实原 Main 读取临时 Core，使用已有 `applyDecision`，覆盖两条完整回执、缺决定、跨项目、版本与映射变化、误报私聊、缺失和重复回执及伪造 Store。正反例都检查预检期间文件与 fork 帧无变化，并确认零声明、零路由请求、零 provider trace。 [定向日志](/tmp/cingcing-owner-preflight-implementation-final.log)

复审在 `4124431` 上复现了两处误报。持有完整 `keep_existing_login_only` 回执时，可以用同选项的请求获得 `matched`，调用者也可以送入与修改后的 Core 相同的选项集合。补修后测试覆盖三个拒绝选项的完整回执、同名同合同异 ID、补造选项和拒绝旧请求形状。 [补修前日志](/tmp/cingcing-owner-preflight-reviewed-contract-red.log) · [补修后日志](/tmp/cingcing-owner-preflight-reviewed-contract-green.log)
