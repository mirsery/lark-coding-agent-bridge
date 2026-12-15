# Bridge 行为规格

这里记录能从飞书、控制台或命令行观察和验证的行为。以 README、实现和回归测试为起点建立基线。规则使用稳定编号，测试和变更说明引用编号。改动取舍见 [BDR](../bdr/README.md)，开发步骤见 [STDD](../dev/stdd.md)。

| 规则 | 行为 | 验证位置 |
| --- | --- | --- |
| IM-01 | 同一飞书会话的消息依序处理。当前任务支持追加时，同一发起人或 bot 主人的显式补充进入当前任务。 | [消息流](../../tests/integration/bot/markdown-stream-startup-failure.test.ts) |
| IM-02 | 每个 profile 可选择回复方式。普通回复、进度更新和最终结果按该选择发送。卡片更新失败时，回复仍应通过现有补发路径送达。 | [消息流](../../tests/integration/bot/markdown-stream-startup-failure.test.ts)、[飞书回复方式](../../README.zh.md#回复展示与-cot) |
| IM-03 | 交互回复卡展示运行状态和最终结果。运行中可终止，适用时在最终卡提供代码复制。 | [运行卡测试](../../tests/unit/card/live-card.test.ts) |
| IM-04 | agent 发飞书消息不因重跑而重复。给定 bridge 启动的 Claude、Codex 或 Antigravity 任务（含沙箱里的访客任务），当它或它跑的脚本用 `lark-cli` 发消息（`im +messages-send` / `+messages-reply`，或 `im messages create` / `reply`）且没带幂等 key 时，则按发送对象、消息类型、内容、身份和 profile 自动补 key，同样的发送在 1 小时内只出一条，重跑时提示已经发过。已带 key 的命令、其他 lark-cli 命令原样转交；输出格式类参数不影响 key；`LARK_CHANNEL_SEND_DEDUP=0` 整体关闭。 | [包装与环境测试](../../tests/unit/agent/lark-cli-shim.test.ts)、[Claude 进程](../../tests/process/claude-adapter.test.ts)、[Codex 进程](../../tests/process/codex-adapter.test.ts)、[沙箱读取](../../tests/unit/policy/owner-guard.test.ts)、[说明](../../README.zh.md#发消息自动去重) |
| CFG-01 | 每个 profile 独立保存回复等偏好。缺失的偏好使用默认值，飞书配置面板和 Web 控制台读取并更新同一份 profile 配置。 | [配置卡测试](../../tests/unit/card/config-card.test.ts)、[控制台测试](../../tests/integration/ui/server.test.ts) |
| CFG-02 | 给定 Codex 的本地模型列表已过期，当重新打开飞书 `/config` 或 Web 配置页时，bridge 请当前 profile 的 Codex CLI 获取模型列表。更新后的选项可保存并用于运行。CLI 查询失败时沿用本地列表，本地列表不可用时使用内置选项。Codex 改写缓存后，bridge 在下次读取时看到变化。 | [飞书命令测试](../../tests/integration/commands/commands-v1.test.ts)、[模型列表测试](../../tests/unit/agent/models.test.ts) |
| AUTH-01 | bridge 按请求身份、会话和 profile 策略决定权限。需要授权的按钮点击和工具审批沿用各自的权限与状态检查。 | [访问控制](../../README.zh.md#访问控制)、[卡片分发实现](../../src/card/dispatcher.ts)、[审批卡测试](../../tests/unit/card/approval-cards.test.ts) |
| AUTH-02 | 大脑仓库根目录 `tools.yaml` 声明的凭据工具并入工具代理（`bt`），`runOn` 不含本 bot 的跳过，相对 `command` 指仓库内脚本；与 profile 配置同名时以仓库为准。文件改动在下一次调用时生效；写错的条目跳过不影响其余工具；沙箱开关仍以 profile 配置为准。 | [BDR-0004](../bdr/0004-brain-tools.md)、[解析测试](../../tests/unit/runtime/brain-tools.test.ts)、[说明](../../README.zh.md#访客任务的-os-沙箱与凭据工具代理accessguestsandboxclaude) |
| OPS-01 | 系统服务可单独启动、重启或查询指定 profile。重启后应重新连到飞书，未完成任务按现有恢复约定处理。 | [后台运行](../../README.zh.md#后台运行)、[重启说明](../dev/restart-bridge.md) |
| OPS-02 | 给定 bot 主人的长任务在某个会话（私聊、群或话题）里报过任务台账（`📒 任务台账：…`），当同一会话后面的某一轮没再写这一行（包括会话智能压缩后开的新会话），且这一轮被 bridge 关闭、重启或进程被杀打断时，则沿用这个会话的台账自动续跑。沿用顺序：轮换前旧会话报过的台账 → 本会话上次报过的（存在 profile 的 `scope-ledgers.json`，重启不丢）→ `dreamTuning.taskList` 梦境名单里登记在本会话、未完成的台账。只沿用文件还在、3 天内改过、没写「提炼要点」且没有全部打勾的台账；本轮自己报了台账就以本轮为准。只查被打断的这一个会话，不扫其他会话。 | [消息流](../../tests/integration/bot/markdown-stream-startup-failure.test.ts)、[沿用规则](../../tests/unit/bot/scope-ledgers.test.ts)、[梦境名单](../../tests/unit/dream/tasks.test.ts) |
| SESSION-01 | 不同私聊、群或话题的会话独立，继续处理时使用所属会话的历史。主动开新会话或轮换后，后续运行进入新的会话。 | [会话恢复](../../tests/integration/session/resume.test.ts)、[会话轮换](../../tests/integration/session/smart-session-rotation.test.ts) |
| WORK-01 | 启动任务前按当前会话的工作区和权限策略检查可用路径，工作目录决定本轮执行位置。 | [工作区说明](../../README.zh.md#工作目录)、[路径策略](../../tests/unit/policy/workspace.test.ts) |
| SCHED-01 | 定时任务按登记的时间和目标会话发起运行。任务使用自己的会话范围，可配置连续运行是否复用会话。 | [定时任务说明](../../README.zh.md#定时任务)、[定时集成测试](../../tests/integration/scheduler/scheduler.test.ts) |
| SCHED-02 | 大脑仓库（profile 的知识库 clone）根目录的 `jobs.yaml` 声明的定时任务，`runOn` 写到本 bot（profile 名、飞书应用 id 或 bot 名字之一）时由本 bot 按主人身份运行；仓库同步后自动生效，主人未知时不加载。这类任务在 `/cron` 里只能运行、暂停、恢复，删除、改名、改 effort 要改仓库；运行状态和本地暂停存在本 profile 的 `jobs.json`，与本机 `/cron` 任务 id 冲突时跳过并在 `/cron list` 里说明原因。 | [大脑仓库定时任务](../../README.zh.md#大脑仓库里的定时任务)、[BDR-0003](../bdr/0003-brain-jobs.md)、[解析测试](../../tests/unit/scheduler/brain-jobs.test.ts)、[定时集成测试](../../tests/integration/scheduler/scheduler.test.ts)、[命令测试](../../tests/integration/commands/cron-command.test.ts) |
| KNOW-01 | 会话使用所在 profile 的技能和记忆。订阅库按配置同步，第三方技能固定到审核通过的版本。 | [记忆与技能说明](../../README.zh.md#记忆与-skills)、[技能库集成测试](../../tests/integration/knowledge/libraries.test.ts) |
| KNOW-03 | 装了大脑仓库（`~/.brain` 链到仓库、`brain.toml` 有 `[memory]` 的 `dir` / `lessons`）时，非主人任务能读这两个目录，管理员任务还能写；`~/.brain/...` 与真实路径两种写法一致，仓库其余部分和 `~/.lark-channel` 的其他内容照旧不能改。没有大脑时与原来一样。 | [守卫测试](../../tests/unit/policy/owner-guard.test.ts)、[目录解析测试](../../tests/unit/agent/brain-memory.test.ts)、[访问控制](../../README.zh.md#非主人发起的任务工具层限制始终开启) |
| KNOW-02 | 梦境整理只从本次有依据的材料提出变更。成果通过草稿 PR 供人工查看，审核合并后才生效。 | [整理集成测试](../../tests/integration/dream/service.test.ts)、[发布测试](../../tests/integration/dream/publish.test.ts) |
| MEET-01 | 已配置的会议智能体按会议区分实时会话和产物，各会议独立收集上下文。 | [多会议测试](../../tests/unit/meeting/multi-meeting.test.ts) |
| BOARD-01 | 编码看板按工作区汇总编码任务、构建与 PR 的状态。终端视图与控制台以看板的快照为输入。 | [看板快照](../../tests/unit/coding-board/snapshot.test.ts)、[命令和看板说明](../../README.zh.md) |
| BOARD-02 | 按开发方案登记的项目（里程碑和切片）在看板上显示整体与各里程碑进度、进行中 / 等确认 / 阻塞的切片、下一项和逾期数。项目有自动挡和手动挡，默认自动挡；命令行、终端看板（`m`）和控制台都能切换，开发 skill 在每个检查点用 `coding-board project mode` 读取。重新登记只更新方案结构，保留挡位和已有切片的状态。项目文件损坏时跳过该项目并提示，不覆盖。全部完成（除 `cut` 外都已 `done`）的项目在最后一个切片改状态满 1 天后从看板隐藏（不改文件，重新打开切片会回来）；控制台项目卡片上可直接归档。 | [项目存储与汇总](../../tests/unit/coding-board/projects.test.ts)、[项目命令](../../tests/unit/cli/coding-board-project.test.ts)、[终端看板](../../tests/unit/terminal/coding-board.test.ts)、[控制台接口](../../tests/integration/ui/server.test.ts)、[命令说明](../../README.zh.md#编码任务看板) |

扩展规格：[飞书回复与确认卡主题](card-theme.md)。
