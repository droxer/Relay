# Goal 模式设计

**状态**　独立会话统一使用 `/goal`。已接入 Codex、Claude Code、Antigravity、OpenCode、Grok Build 的原生执行路径和 Relay 协作循环。ACP 适配器按当前 ACP 会话实际公布的命令选择路径。已实现的请求和结果字段见 [API 参考](../api.md#goal-mode)。

- 在会话中输入 `/goal 修复 CSV 导出并通过测试`，需要技能时输入 `/goal $review 修复 CSV`。继续使用现有执行者选择和 @ 提及。去掉命令、收件人和技能前缀后的正文作为一条完成条件。
- 后端先解析执行者，满足原生条件时交给运行时在独立会话中续轮。ACP 适配器在发送第一条消息前确认命令支持。其余受支持的请求由 Relay 在同一 Run Request 内按原参与者续轮。目标达成依据执行方报告，未独立验证文件版本。
- 停止使用现有按钮。无有效结论、轮数耗尽或连续两轮缺口和证据相同会请求确认。后续可用新命令发起新目标。专用暂停和续期接口、Task 验收、Workflow 集成、其他原生 Runtime 和独立验证仍在设计阶段。

用户给出可检查的完成条件，Relay 让选定的 Agent 持续推进，直到达成条件、需要人决定或达到上限。离开页面后仍能继续，回来时可查看目标状态和需要确认的问题。

**核心决策**　一个 Goal 只有一个组件可以决定是否再执行一轮。单 Agent 能可靠使用原生 Goal 时，由 Agent Runtime 续轮。涉及多个 Logical Agent 时，由 Relay 组织执行和复核。已有审查循环的 Workflow 沿用自己的循环。所有路径都保留 Relay 的权限、停止、恢复和 Task 验收规则。

## 从一个例子看循环

用户选择后端 Agent 和测试 Agent，要求「修复 CSV 导出，中文列名和空表都能通过回归测试，保留原有列顺序」。最多运行三轮。首轮前将三个条件编号，后续反馈必须指出具体缺口。

| 轮次 | 谁做了什么 | Relay 接受的判断 | 接下来 |
| --- | --- | --- | --- |
| 1 | 后端 Agent 修复编码，测试 Agent 运行回归测试 | 中文和列顺序通过，空表仍返回 500。测试结果关联本次运行和版本 A | 将空表用例和失败证据交回后端 Agent |
| 2 | 后端 Agent 只改空表分支，测试 Agent 在版本 B 重跑受影响的三个用例 | 三项均通过，记录本次测试结果和版本 B | 停止续轮。如果 Task 需要人工验收，进入 Review |
| 异常分支 | 测试环境需要用户选择数据源 | 记录问题和当前轮次 | 等待回答。重启服务或刷新页面都不能替用户选数据源 |

如果首轮其实已经产生了带 `workItemId` 的修复请求，先按现有轮内修复规则处理。只有整轮结束后仍有可执行的缺口，才需要第二轮。已发送的通知、已发布的版本等外部动作只核对回执，未经用户授权不得重做。

## 开启和选择执行方式

在 Thread 的执行请求或 Task 配置上显式开启。只接受 `accomplish` 类型的工作。讨论、只读提问、普通审查、Project 简介中的 `goal`、Agent 建议和历史消息都不自动开启。首版覆盖手动发起的工作，Automation 暂不开放。每个 Thread 同时最多有一个未结束的 Goal。

建议在现有消息或 Task 请求上增加可选的 `goalMode`。原消息或 Task 保留完整需求，条件只描述可观察的结果。以下是提议的请求片段。

```json
{
  "goalMode": {
    "criteria": ["中文列名正确", "空表导出成功", "列顺序与输入一致"],
    "maxRounds": 3,
    "maxMinutes": 30
  }
}
```

由后端校验非空条件、长度和正整数边界，冻结原始请求引用、条件编号、范围、预算和执行方式。建议 1–12 项，条件合计最多 4,000 字符，执行时限默认 30 分钟、最多 240 分钟。适配后超出原生限制时不截断。已有 Task 验收条件和交付要求始终生效。修改目标要先结束旧 Goal，再新建并引用此前证据。

| 请求 | 唯一续轮方 | 选择规则 |
| --- | --- | --- |
| 单独选择 Codex、Claude Code、Antigravity、OpenCode 或 Grok Build，纯文本，未指定轮次上限 | 原生 Runtime 优先 | 本地原生权限和客户端能力均支持时使用。原生执行期间不再委派 Relay 工作 |
| 其他单 Agent 请求 | Relay | 保留委派策略，沿用执行和复核规则。客户端必须支持 Relay Goal |
| 多 Agent、Team、Project 协作 | Collaboration Conductor | 各成员只接收本轮职责和相关条件。成员不得再开启原生 Goal。Runtime 内部子 Agent 计入当前执行 |
| 已有 AI acceptance 或 Custom Workflow 审查循环 | Workflow Run | 将条件交给原审查步骤，沿用其返工范围和次数。无合适审查步骤时提示先配置，禁止隐式重跑整条 Workflow |

调用方只提供完成条件和可选限制。根据本次解析出的执行者、附件、限制和客户端能力选择执行方式。两个使用 Codex 的 Logical Agent 仍是两个参与者。启动后保持同一续轮方，失败或达到上限时禁止切换并重复执行。

## 原生 Goal 接入

在 [AGENT_REGISTRY](../../packages/relay-core/src/agents.ts) 声明适配器。Daemon 按 Computer 上的安装版本、实际启动通道、沙箱、权限策略和模型探测能力，在注册时分别报告。后端只根据最新声明选择路径，Daemon 启动前再次核对。探测无需发起模型请求。

| Agent Runtime | 可用依据及接入设计 |
| --- | --- |
| [Codex](https://developers.openai.com/codex/app-server/#manage-a-thread-goal) | 优先接入 app-server。先订阅并读取 `thread/goal/get`，用 `thread/goal/set` 设置目标，监听 `thread/goal/updated` 和 `thread/goal/cleared`。本机 0.180.0 的标准 schema 有 `active`、`paused`、`blocked`、`usageLimited`、`budgetLimited`、`complete`。只有匹配的 `complete` 提供达成声明。恢复时只改状态，避免替换目标重置用量 |
| [Claude Code](https://code.claude.com/docs/en/goal#run-non-interactively) | 通过 `claude -p` 的 stream-json 输入发送一次 `/goal`。保留原权限代理。只接受同一会话的命令确认和成功终态，并核对本次运行逐项报告。CLI 正常退出本身不能证明目标达成 |
| [OpenCode](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/plugin/goal.ts) | 当前会话公布 `goal` 时，发送一次命令，收到 `end_turn` 后继续等待同一目标的 `opencode/goal` 终态。超过 4,000 字符的任务说明使用本次执行的私有输入文件。后台执行的答复通过同一会话的 `session/load` 取回 |
| [Antigravity](https://antigravity.google/docs/commands/goal/) | 通过 ACP 的 `available_commands_update` 核对当前会话是否提供 `goal`。支持时只发送一次 `/goal`，以 `end_turn` 和当前执行的逐项证据复核。未公布时在首次发送前采用普通提示，按 Relay 规则推进 |
| [Grok Build](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/04-slash-commands.md) | 内置 `/goal`，支持状态查询、暂停、恢复、清除及 token 预算。[ACP 会话源码](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/session/acp_session.rs#L1292-L1296) 根据会话开关及工具条件决定是否提供命令。会话创建后最多等待 5 秒。本机 2.0.31 在 `grokShell=false` 时公布的 `goal` 指向内置 Skill，未观察到目标状态事件，此时由 Relay 续轮。公布原生命令时，按会话、目标标识和目标内容匹配 [`goal_updated` 事件](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/session/goal_orchestrator.rs)。只有 `complete` 可以报告达成。暂停、阻塞或预算耗尽时停止 |
| [Pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/slash-commands.ts) | 内置命令表没有 `/goal`。本机 1.10.0 在离线、无用户配置的 RPC 探测中也未注册该扩展命令。[pi-goal](https://pi.dev/packages/pi-goal) 可另行安装，属于第三方扩展。Relay 不假定已安装，使用自己的续轮机制 |

**启动与收尾。** 为原生 Goal 绑定独立的 Runtime 会话和 `goalId`，通过 Relay 交接上下文。保留原 Thread、Computer、工作区、Agent 指令和权限。禁止覆盖用户已有的原生目标，也禁止普通消息自动恢复仍有原生目标的会话。由适配器按已验证版本的启动顺序只触发一次首轮，普通 prompt 不能再重复发起相同工作。Claude 的命令参数须作为数据传入，防止空条件、`clear` 等控制词或 shell 插值改变操作。

[Codex 适配器](../../packages/relay-daemon/src/permission-adapters/codex-app-server.ts) 在目标激活时保持同一会话，结束前读回目标。[Claude 流式适配器](../../packages/relay-daemon/src/permission-adapters/claude-stream.ts) 过滤包含完整内部提示的命令回显。[ACP 适配器](../../packages/relay-daemon/src/permission-adapters/acp-goals.ts) 忽略其他会话或首条消息发送后才到达的命令声明。OpenCode 和 Grok Build 原生执行期间，先停止当前目标再发送新指令。

**故障切换。** 对已接收输入的原生调用，禁止在异常退出、限额、超时或信号丢失后自动切换为 Relay 重做。只有确定从未接收输入，才可按启动前确认过的备用路径派发。否则保留最后证据，等待用户处理。原生 Goal 内发生的工具权限请求继续用 Permission Prompt，Goal 不改变 `ask` 或 `yolo`。

| 原生信号 | Relay 处理 |
| --- | --- |
| 目标仍激活，单个 turn 完成 | 保持同一 run，更新当前 turn 和累计用量。不得重复派发或把累计值逐次相加 |
| 明确达成，目标与本次调用匹配 | 记录 Runtime 判断，确认正常收尾后交给现有工作检查和验收 |
| 暂停、不可达、用量受限或触发停止条件 | 停止自动推进，展示原因和剩余工作。用户明确恢复后再检查原生状态和额度 |
| 目标被清空、与本次绑定不符、退出但缺少明确结论 | 标记结果待确认。若进程也未确认退出，优先走执行恢复 |

## 多 Agent 的执行与复核

```mermaid
flowchart TD
  A[冻结目标和本轮职责] --> B[Daemon 执行成员任务]
  B --> C{轮内工作是否结束}
  C -->|委派返回、咨询或可修复发现| B
  C -->|问题、审批或失败| H[等待处理或按原路径恢复]
  C -->|必需工作已执行| D[按条件复核当前版本]
  D --> E{复核结论}
  E -->|达成且通过工作检查| F[停止续轮，应用原验收策略]
  E -->|证据无效或需要人| H
  E -->|有具体缺口| G{有预算且可安全推进}
  G -->|是| A
  G -->|否| H
```

1. **分工。** [Conductor](../../backend/relay/collaboration/request.py) 按现有授权生成不可变 manifest，记录 `goalId`、轮号、前一轮引用和分工。Team 沿用已有计划和必需参与者。Direct Delegation 由请求者让出执行槽，受托人返回后，请求者负责原目标。只派给同一 Computer 上有权参与的 Logical Agent。
2. **执行。** [现有策略](../../backend/relay/collaboration/policy.py) 先处理咨询、委派、修复和审批。修复后使依赖旧版本的下游结论失效。保留已有次数上限，耗尽时升级给人，禁止借 Goal 新开一轮绕过。成员的 `done`、`continue`、`nextSteps` 都不能直接决定整个 Goal。第一版保持顺序执行，平行步骤沿用 Workflow 的隔离和汇合规则。
3. **复核。** 由当前 manifest 的 `workGraph.completion.resultOwnerWorkItemId` 对应的 Logical Agent 负责。能在最终汇总时看到全部结果就合并复核，否则在编译时安排一次只负责检查的 assignment，仍由 Daemon 执行。指定独立审查人时沿用该审查人。单 Agent 自查要明确标注。后端只校验结构、归属和已记录的检查结果，不调用模型判断自然语言。
4. **决定。** 先处理取消、过期运行和未确认退出，再处理真实问题、必需工作失败、未解决的发现和审批。只有这些都允许继续，才消费复核结论。通过后调用原有 [Task 验收策略](../../backend/relay/tasks/flow.py)。需要人工验收、指定文件或验证检查的工作仍进 Review，不能提前释放依赖。
5. **续轮。** 将未满足的条件、对应证据、下一步和仍有效的交付引用交给下一轮。重新核对资格并生成新 manifest，保留必需角色和审批。只重做受影响的工作，未受影响的必需成员可以核对已有交付。严禁根据模型输出增派无权访问的 Agent 或改变工作范围。

### 复核决定

复用绑定当前 run 的结果通道，为指定复核 assignment 增加版本化的 `goalDecision`。普通成员仍可省略完成报告。以下为第一轮示意，引用由后端提供并按本次执行校验。

```json
{
  "version": 1,
  "goalId": "g1",
  "iteration": 1,
  "runId": "r7",
  "verdict": "revise",
  "checks": [
    { "id": "c1", "state": "met", "refs": ["e21"] },
    { "id": "c2", "state": "open", "refs": ["e22"] },
    { "id": "c3", "state": "met", "refs": ["e23"] }
  ],
  "next": "修复空表返回 500，并重跑导出测试"
}
```

| 决定 | 后端规则 |
| --- | --- |
| `met` | 所有条件恰好出现一次且均满足，引用有效，无冲突。保存判断来源和证据强度。Agent 声明不能代替配置的检查或人工签字 |
| `revise` | 至少一项未满足，有具体且允许执行的下一步。若只缺证据，下一步仅做核验，禁止重复交付 |
| `blocked` | 给出需要人的问题或障碍。Task 使用既有 Wait，Thread 显示原因与可用动作 |
| 缺失、截断、矛盾、无法确认 | 不算达成，不自动重做。保留结果供人核对。旧轮或错误身份的输入只记诊断，不覆盖当前决定 |

证据限本次授权范围内的事件、检查记录或确切 Artifact 版本。标明哪些只是 Agent 自述。原生路径记录 Runtime 对整组条件的单一判断，不能虚构逐项测试结果。普通成功退出仍遵守 [ADR-034](../adr/034-optional-completion-reports.md)。Goal 模式显式要求的是一个控制决定，类似审查 verdict。不得仅因缺少可选报告而强制返工。交接继续使用 [HANDOFF.md](../adr/040-markdown-handoff.md)，其内容不提供调度权限。

## 循环上限和人工控制

| 限制 | 如何计算 | 达到限制后 |
| --- | --- | --- |
| Relay 轮数 | 一次执行到复核算一轮，首轮计入。新一轮获准时按唯一轮号计一次。未指定时用 [Task 有效轮数](../../backend/relay/tasks/rounds.py) 或组织默认值，当前默认 5。显式设置只能收紧该值 | 最后一轮可以达成。仍需修改时记录 `budget`，等待用户明确追加额度 |
| 执行时限 | 所有路径共用。首次启动确定绝对截止时间，后续派发只传剩余期限。包括排队续轮和等人时间，刷新、进程重启和普通回答不重置 | 后端拒绝新派发，Daemon 本地计时并中断活动执行，即使断网也生效。保留待回答问题，继续前须补足额度 |
| 无进展 | 连续两次复核的未满足条件相同，且相关交付版本、可复现的检查结果都没有变化。忽略文字改写、时间戳和新 run ID | 暂停，展示重复失败项。核验无法安全重试的外部动作时，第一次不确定就暂停 |
| 原生与 Workflow 限制 | 原生按可强制执行的时限及支持的 token 上限约束。用户指定轮数而原生无法保证时用 Relay。Workflow 使用既有 `maxIterations` 或 AI 验收的 `maxReworks`，不额外乘上 Goal 轮数 | 原生限额触发后不得另开会话续跑。Workflow 按原规则阻塞或转人工 Review，保留原有返工决定 |

Relay 的无进展判断只适用于 Relay 主导的复核。原生路径用自身停滞判断和 Daemon 时限。token 用量可能缺报，展示已知消耗及缺失标记，不能承诺统一的费用硬上限。Workflow 的步骤重试、轮内修复和委派消耗时间，并沿用各自的次数限制。

**用户操作。** 桌面与手机使用同一个 `/goal` 入口。运行中显示「目标进行中」，沿用停止按钮。结束显示「目标达成」「需要确认 · 仍有测试失败」或「已停止」。目标状态不展示执行方式、参与人数和轮次。

- **暂停**立即阻止后续派发，正在执行的调用收到停止请求。确认退出后才允许恢复。暂停不撤销已经发生的修改。若不确定上次是否已交付，恢复只能先检查。
- **继续**沿用同一目标、工作区和剩余额度。回答问题使用原 `questionId`，审批使用原绑定，均不能替代追加额度。Task 人工回答按现有规则开启新的无人值守预算，Goal 的累计上限仍然有效。
- **停止**撤销所有待续轮，沿用原执行取消流程。等待退出时显示「正在停止」。停止后旧消息、旧审批和晚到的成功事件都不能重新启动 Goal。
- **补充说明**遵守原有实时消息送达规则。投递不明时暂停自动派发，不能自动重发。新工作排入原队列，目标存续期间不自动抢占。修改范围须显式结束当前目标。需要手动处理的审批、问题、权限及执行恢复入口始终可达。

## 持久化与恢复

**状态归属。** Task 事件保存用户配置及原有执行、续轮和验收状态。首次获准执行时，在 Session 事件中冻结本次有效配置。后续 Goal 的状态从 Session 事件重放，Task 通过执行范围和 Goal 引用读取进度。已有的 `workOutcome` 保持原义。建议采用以下最小事件集。

| Session 事件 | 记录的事实 |
| --- | --- |
| `goal.started` | `goalId`、源请求、执行范围、用户、条件、执行方式、预算及截止时间 |
| `goal.iteration_started` | 轮号、绑定的根 round 或 Workflow Run、上次决定。委派和计划产生的子 manifest 继承轮号 |
| `goal.evaluated` | 复核来源、执行身份、条件和证据引用、结论、下一步或等待原因 |
| `goal.controlled` | 暂停、恢复、增加预算或停止的操作者、原因和版本。系统触发的限制分别记因 |
| `goal.ended` | 达成、用户结束、取消或确认失败，引用最终判断。人工直接验收须单独归因 |

从这些事件推导当前阶段、轮数、未满足项及单调递增的 `goalRevision`。派发、运行、等待退出和失联由现有 execution 投影提供。暂停或等待期间没有新的执行权。运行中的 Permission Prompt 保持原执行槽，已结束并等待回答的轮次释放进程容量。暂停请求与完成同时到达时按持久化顺序裁决，已经生效的暂停阻止自动推进。

**只保留一个派发入口。**

- Task 由 [round closeout](../../backend/relay/daemon_registry/runs/completion.py) 消费合格的 `revise`，写入现有 `continue`、`continuationSessionId` 及决定引用。[TaskScheduler](../../backend/relay/tasks/scheduler.py) 在认领时同时检查原有预算和 Goal 限制。仅接受对应 `taskExecutionOwner` 的收尾，旧 claim 不得写新一轮。没有当前执行权的历史 Thread 链接不能驱动 Task。
- Standalone Thread 首版在原 Run Request 的终态认领内完成复核和续轮，沿用原执行预留。先记录子轮次，再更新游标，不伪造 `user.message` 或创建 Task。若未来需要释放预留后再恢复，可扩展 [Thread 队列派发器](../../backend/relay/collaboration/thread_queue/dispatcher.py) 的候选查询。
- Workflow 只由现有 [Workflow 结果规则](../../backend/relay/collaboration/workflow/results.py) 消费 `reviewVerdict` 和 `reviewFeedback`。复用审查证据生成 Goal 投影。限定最后一个有效审查覆盖全部条件，后续不得有使其失效的写步骤。缺少 verdict 按原规则处理。原生路径只在一个受监督的 run 内推进。两种路径都不生成外层 `continue`。

**最危险的竞态。** 第 1 轮复核要求修改，服务在存下决定后重启。两个后端实例同时收到重复终态，用户此时点停止。

1. 验证 command、lease、run、assignment、逻辑身份和当前执行范围。复核事件按 Goal、轮号和有效复核 attempt 去重。终态重投只补齐未完成写入，禁止再次计数。
2. 在原写入锁与版本检查下，使用 `(scope, goalId, nextIteration)` 作为唯一续轮键，绑定原决定和请求指纹。复用 prepared request、manifest 持久化和 staged command。发生中断时恢复同一请求。没有完整收尾记录不得发布下一轮。
3. 停止先解析真实 Task 范围，再设置持久取消标记并撤销待续轮。认领、发布和 Daemon 取命令时均复查。停止先提交则零次新执行。已交付时发出取消，等待退出证据或归因到人的 reconcile。心跳超时不释放已交付的执行预留。
4. 恢复前重新检查原 Computer、Placement、Project 成员、角色授权、容量和工作区。拒绝切换 Computer 或自动从空工作区重做。运行结果不明时先走 [执行恢复](../adr/028-runtime-and-collaboration-boundaries.md)。旧结果可留作审计，不能推进新目标。

## 接口和交付顺序

- **控制面。** 在现有请求指纹中包含 `goalMode`。拟增 `POST /api/v1/threads/{id}/goals/{goalId}/actions`，接收 `action`、`expectedRevision`、`idempotencyKey` 及受限的额度增量。仅允许有相应 Thread 和 Task 控制权的用户，沿用人工决定的身份校验。重复请求返回原结果，版本过期返回 409。权限请求、审批和验收仍走原接口。将判断规则放在 Python collaboration 纯策略模块，registry 只应用决定。
- **Daemon。** 提议增加可选协议能力 `goal-mode-v1` 和按 Runtime 区分的原生能力声明。缺少可选能力不影响普通工作，也不把 Computer 判为过期。所有 Goal 命令要求 Daemon 能执行截止时间并校验绑定。`run.start` 携带执行方式、职责、条件和期限。终态附归一化的原生结果或复核决定，进度事件只作展示。禁止从终端文案猜测成功。旧 Daemon 未声明协议时拒绝 Goal 启动。
- **客户端。** Python、relay-core 和 Web 的事件归约、SSE 合并、历史导入导出和摘要保持一致。操作后同步刷新 Thread、Task 及相关列表。旧数据无 Goal，旧客户端发普通消息不能清除或替代 Goal。所有者操作显示待处理状态，冲突时刷新并保留草稿。修改产品 UI 前单独预览桌面、手机、中英文、明暗主题与两种密度，确认键盘和触摸操作。
- **发布。** 先升级读端与恢复逻辑，再发布协议和 Daemon、开放 Relay 循环，最后按通道逐个开放已通过验证的原生适配器。实际修改 relay-core 或 Daemon 时同步提升 Daemon 版本和 lockfile。优先用事件和现有队列投影，无历史回填。若候选查询需要新索引，先测量再添加可重建的投影和迁移。回滚先关闭新建，停止并核实活动执行，保留能读取新事件的版本。

## 验收场景

| 覆盖面 | 必须证明的结果 |
| --- | --- |
| 原生协议 | 在受控 CLI 下验证至少两个内部 turn、目标更新乱序、暂停、限额、正常退出但目标未达成、停止后普通消息。每次只有一次首轮输入和一个 Relay 终态 |
| 跨 Runtime 协作 | Codex 实现、Claude 或 Pi 复核。按示例先修改再通过。两轮均在原工作区，只有复核决定能续轮，未重复外部交付 |
| 停滞与预算 | 首轮即通过、最后一轮通过、连续无进展、时间到但离线、回答后额度仍耗尽。均无越界派发 |
| 恢复与隔离 | 在决定落盘、Task 写入、命令发布三个边界分别中断并重放。并发停止、错租约、旧复核、撤销成员、删除 Thread、同 Runtime 不同 Agent 均不得越权或重复执行 |
| 原有验收 | AI 返工上限、Workflow 审批及重试、必需 Artifact、检查不通过、人工 Review 和普通无报告成功保持原行为。刷新或 SSE 乱序后页面与事件重放一致 |

基线可从[同一 Thread 续轮](../../backend/tests/unit/test_continuation_thread.py)、[协作与修复](../../backend/tests/unit/test_collaboration_work.py)和 [AI 验收](../../backend/tests/api/test_ai_acceptance.py)扩展。原生能力以真实版本和启动通道的合约测试为开放条件。仅通过既有测试不能证明 Goal 模式已可用。
