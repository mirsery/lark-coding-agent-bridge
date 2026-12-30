# lark-channel-bridge

把飞书 / Lark 消息和本地 Claude Code 或 Codex CLI 打通的轻量 bot。用一条命令启动，扫码绑定 PersonalAgent 应用，然后在飞书里和本机编程助手对话，让它读图、处理文件、改代码。

[English README](./README.md)

关于能实现的效果，详情可以阅读[飞书文档](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e)

## 主要功能

- 在飞书私聊直接发消息，或在群里 `@bot`，把任务转给本机 Claude Code / Codex CLI。
- **流式卡片**：文本回复和工具调用实时更新在同一张卡片上；底部有运行时钟和当前步骤，长时间没动静会标出来。完成后回答里的每个代码块（最多 6 个）带一个「📋 复制」按钮，点一下 bridge 把这段代码单独发成纯文本消息，长按 / 右键「复制」即可整段带走。
- **COT 过程消息**：可选先发一条过程消息展示 agent 的阶段性文本和工具调用，再单独发送最终答案。
- **会话延续**：每个聊天、话题或文档评论有自己的会话，不会互相串。
- **排队与消息合并**：短时间连续发送的消息会合并处理；任务运行中收到的普通消息会排队到下一轮，`/new`、`/cd`、`/ws use`、`/stop` 这类命令可以中断当前任务。
- **运行中追加补充**：任务还在跑时，发起人或 bot 主人引用这个任务的原消息或回复卡片回复，或者消息以「补充」「追加」「+」（也可以带斜杠：「/补充」「/追加」）开头，或者在话题群里就在这个任务所在的话题里发，这条消息会直接交给正在运行的 agent，在当前工具调用结束后读到，作为当前任务的补充处理；群里在这个任务所在的话题内，任何能用 bot 的人（包括别的 bot）@ bot 发消息也一样会补进来，不看是不是发起人，任务的权限不变，agent 会被告知这条不是发起人发的、不能当作授权；消息上会出现「Get」表情，回复卡里插入一行「➕ 收到补充」。话题外别人发的、没有这些信号的，或者任务已经在收尾时，照旧排到下一轮。Codex 在 app-server 模式下支持（`turn/steer`，当前回合没读到的补充接着作为同一任务的下一回合处理）；退回 `codex exec` 时照旧排队。
- **额度用完自动续跑**：订阅额度用完时任务暂停，额度重置后自动接着做（Claude、Codex 都支持）。
- **任务台账中断续跑**：bot 主人的长任务被意外中断（进程被杀、bridge 重启）后，按任务台账自动继续；任何人的任务因网络断开中断，网络恢复后自动续跑。
- **多工作空间**：用 `/cd` 切换当前项目，用 `/ws` 保存和复用常用项目目录。
- **图片 / 文件**：直接发给 bot，bridge 下载到本地后交给本机 agent 处理。
- **卡片按钮**：`/help`、`/ws list`、`/status` 返回可点击的交互卡片。

## 前置条件

- Node.js **22.12 或更新版本**，也支持 Node.js 20.19 及以上的 20.x 版本
- Git 和 pnpm
- 本机至少安装并登录一个 agent：
  - Claude Code：`claude`，安装说明：https://docs.anthropic.com/en/docs/claude-code/quickstart
  - Codex CLI：`codex`，安装说明：https://developers.openai.com/codex/cli
- 一个飞书 / Lark PersonalAgent 应用。首次启动的扫码向导可以帮你创建并绑定。

## 安装（本 fork：源码构建 + npm link）

本仓库是 [`mirsery/lark-coding-agent-bridge`](https://github.com/mirsery/lark-coding-agent-bridge) 的定制 fork，包含卡片 Sponsor 署名、任务面板、联调帮助分组等 npm 包里没有的改动。**不要用 `npm i -g lark-channel-bridge` 安装**，否则跑的是上游发布版，本 fork 的改动全部不生效。

```bash
git clone https://github.com/mirsery/lark-coding-agent-bridge.git ~/workspace/lark-coding-agent-bridge
cd ~/workspace/lark-coding-agent-bridge
pnpm install        # prepare 脚本会顺带执行一次 build
pnpm build          # 构建 web 控制台 + dist/
npm link            # 全局 lark-channel-bridge 软链到本仓库
```

确认全局命令指向本仓库，而不是 npm 安装版：

```bash
readlink -f "$(command -v lark-channel-bridge)"
# 期望输出：~/workspace/lark-coding-agent-bridge/bin/lark-channel-bridge.mjs
```

> 如果用 nvm 管理 Node，`npm link` 装在当前 Node 版本的全局目录下。切换 Node 版本后需要重新 `npm link`，并同步更新 launchd plist 里的 node 路径。

## 首次启动

首次绑定 PersonalAgent 应用时在前台跑，并显式指定 profile 和 agent：

```bash
lark-channel-bridge run --profile claude --agent claude
```

第一次运行会进入扫码向导：

1. 终端渲染二维码。
2. 用飞书 App 扫码。
3. 选择或创建 PersonalAgent 应用。
4. 成功后配置写入 `~/.lark-channel/config.json`。

如果已经有 PersonalAgent app，可以加 `--app-id cli_xxx` 跳过创建应用流程，命令会提示输入 App Secret。Lark 国际版应用加 `--tenant lark`。

在飞书私聊 bot，发「请回复『连接成功』」。收到回复后，就可以开始用。要让 bot 常驻，按 `Ctrl-C` 停掉前台进程，再按下文启动后台服务。

### 可选：备份记忆、共享技能

**默认在本机保存，两个库都可以跳过。** 私聊已经能用，可以直接开始聊天、用 `/memory add` 记住约定，或保存本机技能。需要备份、换电脑或让多个 bot 共用内容时，随时回到这里连接你控制的私有 Git 仓库。已有团队 Git 服务时，可以直接用它的仓库。

拿到仓库的 SSH 地址后，先在运行 bridge 的机器上用 `git ls-remote <SSH 地址>` 检查读取权限。空仓库可以成功返回且没有输出。需要配置 GitHub SSH 时，参见 [GitHub 的 SSH 连接说明](https://docs.github.com/zh/authentication/connecting-to-github-with-ssh/testing-your-ssh-connection)。

**备份当前 bot 的记忆和自有技能。** 在 GitHub [新建空的私有记忆库](https://github.com/new?name=bot-knowledge&visibility=private)，保持 README、`.gitignore` 和许可证选项未选中。确认仓库所有者和私有可见性。bridge 会同步整个知识目录，包括各会话的记忆和自有技能。先检查目录内容和仓库成员。记忆库需要让运行 bridge 的账号能读取和推送。

在 bot 主人的飞书私聊里执行下面的命令，把 `YOUR-ACCOUNT` 换成仓库所有者。

```text
/knowledge bind git@github.com:YOUR-ACCOUNT/bot-knowledge.git
/knowledge sync
/knowledge
```

确认 `/knowledge` 显示正确的远端，再到仓库页面检查已推送的文件。[同步细节](#存在哪里怎么同步)

**让多个 bot 共用一套技能。** 在 GitHub [新建私有技能库](https://github.com/new?name=bot-skills&visibility=private)，并提交下面的 `skills/hello/SKILL.md`。

```markdown
---
name: hello
description: 用户说「测试共享技能」时使用。
---

回复「共享技能已加载」。
```

用主人账号分别私聊需要使用该技能的 bot，执行下面的命令。

```text
/skills lib add git@github.com:YOUR-ACCOUNT/bot-skills.git bot-skills
/skills show hello
```

先确认能看到技能，再发「测试共享技能」。bridge 加载技能库只需要读取权限。[技能库详情](#共享-skill-库)

已有团队文档仓库时，可以[订阅团队知识库](#订阅其他知识库部门共享库等)，让 bot 默认只读。

## 本机启动方式

本机常驻两个 launchd 用户服务，都随登录自动启动，并由 `KeepAlive` 保活：

| launchd Label | 启动命令 | 作用 |
|---|---|---|
| `ai.lark-channel-bridge.bot.claude` | `lark-channel-bridge run --profile claude` | 飞书 bot「CC」，接 Claude Code |
| `ai.lark-channel-bridge.bot.supervisor` | `lark-channel-bridge run --web-ui` | 本地 web 控制台 |

两个服务都设置了 `LARK_CHANNEL_HOME=~/.lark-channel`，PATH 里带上 nvm 的 Node bin 目录。

首次安装服务：

```bash
lark-channel-bridge start --profile claude   # 生成并加载 ai.lark-channel-bridge.bot.claude
lark-channel-bridge start --web-ui           # 生成并加载 ai.lark-channel-bridge.bot.supervisor
```

日常查看与启停：

```bash
lark-channel-bridge status --profile claude
lark-channel-bridge restart --profile claude
lark-channel-bridge stop --profile claude
```

控制台端口每次启动随机分配，地址（含 token）记录在 `~/.lark-channel/ui.json`。用 `ui` 命令打开或打印：

```bash
lark-channel-bridge ui           # 在浏览器打开控制台
lark-channel-bridge ui --print   # 只打印地址
```

控制台将独立后台服务托管的 `claude` profile 显示为「在线（外部进程）」。其飞书连接归独立进程管理，详见下文「Web 控制台」。

### 改代码后生效

daemon 只在启动时加载一次 `dist/`，改了源码必须先构建再重启：

```bash
cd ~/workspace/lark-coding-agent-bridge
pnpm build
lark-channel-bridge restart --profile claude
lark-channel-bridge status --profile claude
```

判断正在运行的 daemon 是否落后于代码：比较 `git log -1 --format=%ci` 和 `ls -la dist/cli.js` 的时间，构建早于最新提交就说明没生效。重启会让 bot 断线几秒，挑没有任务在跑的时候做，可以先在飞书发 `/show-tasks` 确认。

### 日志与数据

- bot 日志：`~/.lark-channel/profiles/claude/logs/daemon/daemon-{stdout,stderr}.log`
- 控制台日志：`~/.lark-channel/profiles/supervisor/logs/daemon/`
- 结构化日志：`~/.lark-channel/profiles/claude/logs/bridge-YYYYMMDD.jsonl`
- 会话与运行中任务：`~/.lark-channel/profiles/claude/sessions.json`、`runs.json`

## 后台运行

`run` 适合首次配置和前台调试。确认 bot 能正常收发消息后，先用 `Ctrl-C` 停掉前台进程，再用系统服务常驻后台：

```bash
lark-channel-bridge start
lark-channel-bridge status
lark-channel-bridge stop
```

服务层命令必须先全局安装，不能直接用 `npx`。daemon 的 launchd plist / systemd unit / Windows 任务会记录 bridge CLI 的路径；如果这个路径来自 npm 临时缓存，缓存清掉后 daemon 就起不来。`run` 用 `npx` 单次启动没问题。

服务层命令按 profile 注册，每个 profile 有独立服务：

```bash
lark-channel-bridge start [--profile <name>]
lark-channel-bridge stop [--profile <name>]
lark-channel-bridge restart [--profile <name>]
lark-channel-bridge status [--profile <name>]
lark-channel-bridge unregister [--profile <name>]
```

平台映射：
- **macOS**：launchd 用户代理 `ai.lark-channel-bridge.bot.<profile>`
- **Linux**：systemd 用户单元 `lark-channel-bridge.bot.<profile>.service`
- **Windows**：Task Scheduler 任务 `LarkChannelBridge.Bot.<profile>`，launcher 是 `.cmd`

daemon 日志在 `~/.lark-channel/profiles/<profile>/logs/daemon/`。

### 终端实时面板

在宿主机终端查看 bot 工作状态、当前任务、执行阶段和耗时，以及 CPU、内存、磁盘可用空间与运行时间。单个 TUI 使用通用 ANSI 终端能力，不依赖终端软件的分屏或专属接口。上方使用紫色分区标题、绿黄红实心条形图展示 CPU / 内存 / 磁盘，网络直接显示上下行速率；AlphaESS 吉祥物（戴帽子的小猫）推着平板车上的储能柜，在独立区域左右往返，到达边缘后转身折返；向左走时图形镜像，柜子上的「A」不跟着翻转。下方每个 bot 一组带边框卡片：顶部是名称、agent 和状态，接着是 Sponsor 与额度，再往下是它的各个会话（状态、摘要、来源和耗时）。背景与正文颜色沿用终端设置；自动查询终端背景，分别使用适合亮色或暗色的图表、标题和边框配色。终端不支持背景查询时使用原生 ANSI 调色板，也可用 `--theme light` / `--theme dark` 手动选择前景配色；不会修改终端主题。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/terminal-monitor-dark.png">
  <img alt="终端实时面板示例（演示数据），配色随 GitHub 明暗主题切换" src="docs/images/terminal-monitor-light.png">
</picture>

```bash
lark-channel-bridge monitor --interval 5
lark-channel-bridge monitor --profile codex --interval 5
lark-channel-bridge monitor --once
lark-channel-bridge monitor --json
```

每组头部展示该 bot 的 Sponsor、5 小时和本周已用比例条及本地时区重置时间，空闲时也可查看；用到 90% 以上标红，额度用尽标「额度已用尽」。账户信息每分钟异步更新，查询失败显示 `—`；`--once` / `--json` 等待本次查询完成。Claude 多账号显示下一条任务会使用的账号及其额度，额度接口不可用时使用该账号最近的运行报告。各组顺序固定，不随忙闲跳动；窗口宽度 ≥ 120 列时并排，否则上下堆叠。空间不足时头部先收成一行、再只留名称，放不下的会话折叠为「+N 个会话」。

上面的示例每 5 秒刷新一次；省略 `--interval` 时默认每 10 秒采样。吉祥物独立以每秒 2 帧行走、擦除旧位置并局部刷新，不触发状态采集或日志读取；`--no-animation` 可关闭动画，窄屏或矮窗口自动隐藏吉祥物。

macOS 额外展示物理磁盘读写速率和物理网卡下载/上传速率，按采样间隔差值计算，排除回环和隧道重复计数；首轮采样或采集失败显示 `—`，I/O 采样最多每 5 秒一次。

macOS 上安装 `osx-cpu-temp`（`brew install osx-cpu-temp`）后，面板还会显示 CPU 温度 `TEMP`，最多每 5 秒采集一次；未安装、传感器不支持或采集失败时显示 `—`。无需 sudo。

布局随窗口尺寸调整：宽屏双列展示会话卡片，普通窗口纵向排列，窄窗口压缩宿主机指标；缩放窗口使用已有快照立即重新排版，不额外采样。

每项任务右侧展示群名（或私聊）和发起人姓名，窄屏时另起一行。名称在任务启动时记录，刷新不调用飞书接口；旧任务或未解析到的名称显示待同步。升级后需重启 bridge 才开始记录新任务的来源。

正在工作的 bot 优先显示，长任务摘要会折行，长链接缩为末段标识。按 `q` 退出、空格暂停、`r` 刷新。`--interval <秒>` 支持 0.5–60 秒，`--no-color` 禁用配色。非交互终端自动输出一次快照，`--json` 提供完整状态。

面板只读取本机状态，无需重启 bot。CPU 根据相邻采样计算，首次显示等待；macOS 上 RAM 为真正占用的内存（匿名页 + wired + 压缩器占用的页），文件缓存单独显示、不计入百分比；颜色跟随系统内存压力（正常绿、警告黄、严重红），读不到压力值时按占用 70% 黄、90% 红。其他系统或采样失败超过 60 秒时，改显示非空闲内存并标注可能含文件缓存；网页控制台规则相同。磁盘容量缓存 60 秒，未变化的日志复用解析结果，每次最多读取 256 KiB 日志尾部。任务阶段来自实际日志，不估算完成百分比；退出或过期的任务会标记为已中断。

### 编码任务看板

`monitor` 中按 `b` 切换到编码任务看板，Web 控制台侧栏「编码任务」页展示同一份数据。看板自动发现，不需要手动登记：

- **worktree**：扫描配置目录下各仓库的 linked worktree（分支、未提交改动数、最近提交时间）。目录在飞书 `/config` 或 Web 配置页的「编码看板扫描目录」里设置，可填仓库本身（如 `~/workspace/antelope`）或放仓库的目录，多个用逗号分隔；留空时扫描该 profile 的工作目录。看板汇总所有 profile 的扫描目录；临时调试可用环境变量 `LARK_CODING_ROOTS`（`:` 分隔）覆盖。
- **构建与门禁**：读取 `build-queue` 的锁、排队记录和任务目录（`~/.cache/build-queue.lock.jobs/`，可用 `BUILD_QUEUE_LOCK` 改位置），展示正在构建、排队位置、最近 7 天每次门禁的退出码；进程已退出却没有退出码的标为中断，不当作成功。
- **编译机**：列出 `build-queue` 机器池里的每台机器（`~/.config/build-queue/workers.toml`，没有这个文件就只有本机）：在线 / 离线、离线原因和最后在线时间、槽位占用、负载，正在跑的构建标出在哪台机器上。打开看板时后台约每分钟探测一次。远程机显示最近一次派活前测的网速；Web 页上每台远程机有「接单」开关（默认接单），关掉后正在跑的跑完、不再派新的，显示「已排空」就可以关机带走，命令行对应 `build-queue --pause <机器> [--until 08:30]` / `--resume <机器>`。脚本默认取 `~/.brain/bin/build-queue`，可用 `BUILD_QUEUE_BIN` 改位置。
- **管理编译机**（Web 页）：「编译机」标题旁可以新增，每台远程机可以检查环境、编辑、停用、删除。新加的机器默认不接单，检查通过后再打开。有构建在跑时不能删除或改地址。改动写进 `~/.config/build-queue/workers.toml`，注释保留，旧文件备份在同目录 `backups/`。自定义的 ssh 参数和 shell 只能改文件。需要支持 `--pool` 的 `build-queue`。
- **编译机上的集群页**：控制台在运行时，每台远程机可以在自己的浏览器打开 `http://localhost:27483`，看主机、各编译机、构建队列、编码任务和项目进度，并开关自己这台的接单。只监听 127.0.0.1，不含 profile、会话、额度、命令和日志，也不能改别的。网页由主机经 ssh 推过去，编译机只要有 `python3`；拨开关后显示「等主机确认」，主机约 1 分钟内执行。端口冲突时在机器池里写 `web_port`，不想开就写 `web = false`。需要支持 `--share` 的 `build-queue`。
- **PR**：对有 GitHub 远端的仓库调用 `gh pr list --author @me`，展示 review 状态和 CI 通过/失败/进行中数量。
- **会话**：构建记录里的 agent 会话 ID 对应到 bridge 的会话，展示群名或私聊、最近一次提问和任务台账「下一步」，可直接跳回飞书会话。

同一 Jira 号（分支名、worktree 名或 PR 标题里的 `ABC-123`）的 worktree、构建和 PR 合为一个任务；没有 Jira 号时按 worktree 分组。任务按阶段排序：构建中、构建排队、门禁失败、CI 失败、编码中、CI 中、待合并、等 review、门禁通过。全部已合并或关闭的任务收进底部「已合并」一行（提示可清理）；PR 合并或关闭后，worktree 里留着的未提交改动只有在合并 / 关闭之后改过才算「编码中」，更早的视为遗留，不影响归入「已合并」；既没有未提交改动、构建记录、PR，也没有运行中会话的闲置 worktree 只计数不展开；worktree 已清理的任务不再显示，即使 PR 还开着。

TUI 中 `↑` / `↓` 或 `j` / `k` 选择任务，回车展开（下一步、构建日志尾部、会话），`o` 在飞书中打开该任务的会话，`b` 返回。Web 页可按阶段筛选和搜索，点任务看详情。git 和 `gh` 查询在后台异步刷新并缓存，不阻塞面板；`--once` / `--json` 会等本次查询完成。

`lark-channel-bridge coding-board status` 输出一次看板（`--json` 给脚本和飞书卡片用，`/show-coding` 就读这份数据）。

`coding-board` 命令还保留为覆盖手段：`add` 给任务起标题或把指定 worktree 并入某个任务，`link <任务ID> --archive` 从看板隐藏某个任务，`--unarchive` 恢复。

#### 项目进度与自动挡 / 手动挡

按开发方案推进的整个项目（里程碑 + 切片）可以登记到看板上，存在 `~/.lark-channel/coding-board/projects/<id>.json`，一个项目一个文件。登记和更新状态由开发 skill 通过命令完成：

```bash
lark-channel-bridge coding-board project register <定义.json>   # 新建；再次登记只更新方案结构，保留挡位和已有切片的状态
lark-channel-bridge coding-board project list [--json] [--all]   # --all 含已归档
lark-channel-bridge coding-board project show <id> [--json]
lark-channel-bridge coding-board project item <id> <切片ID> --state <todo|doing|waiting|blocked|done|cut> [--note <说明>] [--pr <owner/repo#n>]
lark-channel-bridge coding-board project mode <id>               # 只输出 auto 或 manual，供脚本读取
lark-channel-bridge coding-board project mode <id> manual        # 切换挡位
lark-channel-bridge coding-board project archive <id>            # unarchive 恢复
```

定义文件字段：`id`（小写字母、数字、`.`、`-`）、`title`、`repo`（`~` 会展开成绝对路径）、可选 `plan`、`ledger`、`due`（`YYYY-MM-DD`）、`mode`（新项目默认 `auto`），以及 `milestones[].items[]`（`id`、`title`，可选 `track`、`due`、`state`、`note`、`pr`）。切片 ID 在项目内唯一。`waiting` 表示等主人确认（方案门、手动挡停下的检查点），`cut` 不计入进度分母。

看板「项目进度」区显示每个项目的挡位、完成数与百分比、各里程碑进度、等确认 / 阻塞 / 进行中的切片、下一项和逾期数。TUI 中 `m` 切换选中项目的挡位，多个项目时 `p` 换选中的项目；Web 控制台「编码任务」页在项目卡片上用「自动挡 / 手动挡」开关切换，点里程碑展开切片清单。挡位记录是谁改的（`cli` / `web` / `tui`）。

项目全部完成（除砍掉的切片外都已 `done`）后，卡片提示「完成 1 天后自动从看板隐藏」，满 1 天（从最后一个切片改状态算起）就不再显示；这只是隐藏，不改项目文件，重新打开切片或登记新切片会让它回到看板。想提前拿掉，点卡片上的「归档」（未完成的项目会先确认），或用 `project archive`；`project list --all` 能看到已归档的项目，`project unarchive` 恢复。

### Web 控制台（`--web-ui`）

给 `start` 加上 `--web-ui` 会启动全机唯一的 supervisor，提供本地 Web 控制台来启动、停止和配置 supervisor 托管的 profile。

```bash
lark-channel-bridge start --web-ui
```

单 profile 后台服务和 Web supervisor 可以在同一台机器上运行。每个 profile 由其中一个进程托管，运行锁会阻止重复连接。控制台将独立进程托管的 profile 显示为「在线（外部进程）」，可在配置页操作 agent 切换。

控制台侧栏的「运行概览」与终端面板同源：顶部是主机 CPU / 内存 / 磁盘 / 网络；下面每个 bot 一张卡片，顺序固定，展示 Sponsor、5 小时和本周额度条及本地重置时间（≥ 90% 标红，用尽标「额度已用尽」），卡片里列出该 bot 的会话（当前步骤、已运行、摘要、所在会话和发起人）。页面每 5 秒刷新；控制台进程托管的任务可以直接停止，其他进程的任务只能查看。侧栏「编码任务」页展示本机编码任务的进度，见[编码任务看板](#编码任务看板)。

![Web 控制台「运行概览」示例（演示数据）](docs/images/web-console-overview.png)

#### Agent 故障切换

在 bot 主人私聊发送 `/agent`（也可从 `/config` 点「管理 Agent 切换」），即可查看当前 agent、选择备用或发起切换。Web 控制台对应入口为「配置 → Agent 切换」。

- 飞书还能收消息时，点「切换到…」即可。检查通过后最多等待进行中的任务 60 秒。也可以点「中断任务并切换」并确认。进度卡会更新为切换结果。
- 整个 profile 离线时，在 Web 点「切换到…并启动」。已安装的独立服务由系统服务管理器启动，其他 profile 由 Web supervisor 启动。
- 备用 agent 需要在宿主机安装并完成登录。切换前 bridge 会发送一条不含会话内容的测试请求。失败时显示原因，切换成功时原 agent 成为备用。
- 飞书身份、工作区和 Bridge 记忆沿用原 profile。切换后，同一会话、工作区、发起人和权限范围内的近期请求、回答和任务台账会自动交接。各 agent 使用自己的原生会话，切回时会带上备用期间的进展。
- 已入队的普通消息可接续处理。被中断的任务可在原会话说「继续」，agent 会先按交接记录核对已做的操作。交接保留最近六轮，最长 30 天。升级前的旧记录可从能核实归属的主人私聊恢复最近一轮。
- `agy` 只承接主人私聊。切入后群聊、定时任务和评论等 agent 入口暂停服务。

### 多 profile：分别运行 Claude 和 Codex

默认情况下，bridge 使用当前激活的 profile；可以通过 `profile use <name>` 切换。每个 profile 会维护独立的应用凭据、会话、工作目录和日志。只有在需要同时连接多个 PersonalAgent 应用，或分别运行 Claude 和 Codex 时，才需要创建多个 profile：

```bash
lark-channel-bridge start --profile claude --agent claude
lark-channel-bridge start --profile codex --agent codex
```

例如只重启 Codex bot：

```bash
lark-channel-bridge restart --profile codex
lark-channel-bridge status --profile codex
```

#### Antigravity CLI（主人私聊）

安装 Antigravity CLI（已验证 1.5.17）后，在运行 bridge 的机器上登录 Google 账号，然后创建独立 profile：

```bash
agy acp --login
lark-channel-bridge profile create agy --agent agy
lark-channel-bridge start --profile agy
```

如果 `agy` 不在当前终端的 `PATH`，创建 profile 时可用 `LARK_CHANNEL_AGY_BIN` 指定二进制绝对路径。bridge 在创建时保存该路径，后台服务也会使用它。

在飞书私聊里发消息即可获得流式回复。同一会话、工作区和权限策略下自动续聊，`/new` 开始新会话，`/resume` 可选回当前工作区最近一条 bridge 会话，`/stop` 取消当前运行。模型和工具权限沿用本机 Antigravity 配置，需要界面确认的工具动作会被 bridge 拒绝。首版使用文本 ACP 输入，仅供该 bot 的主人在私聊中使用。

#### 用已有机器人新建 profile

如果机器人已经在飞书 / Lark 开放平台建好了（不走扫码创建），用它的 App ID 建 profile，再作为后台服务启动：

```bash
# 1. 先登录 agent CLI（以 Codex 为例；Claude 用 claude 自己的登录）
codex login --device-auth

# 2. 用已有应用建 profile。不要写 --app-secret：
#    命令会提示输入，Secret 不会留在 shell 历史里
lark-channel-bridge profile create codex \
  --agent codex \
  --app-id cli_xxxxxxxxxxxx \
  --workspace ~/workspace

# 3. 以系统托管的后台服务启动（登录后自启）
lark-channel-bridge start --profile codex

# 4. 查看状态
lark-channel-bridge status --profile codex
lark-channel-bridge profile list
```

执行第 2 步之前，先在开放平台确认：

- 已开启 **机器人** 能力。
- **事件订阅** 选 **长连接**，并订阅「接收消息」（`im.message.receive_v1`），否则机器人收不到任何消息。
- 想让撤回消息时自动取消对应任务，再订阅「消息被撤回」（`im.message.recalled_v1`）并发布版本：排队中的消息直接移出；任务收到的消息全部撤回时终止任务，卡片写「消息已撤回，任务已取消」；只撤回其中一部分时，让 agent 忽略那条消息继续做。
- 这个应用 **没有被别的 profile 占用**。一个应用接两个 profile，两边会消费同一批事件，同一条消息会被回复两次。

Lark 国际版应用加 `--tenant lark`。日常管理和其他 profile 一样：`restart` / `stop --profile codex`，或用 `lark-channel-bridge ui` 打开网页控制台。

Codex 默认通过 `codex app-server` 运行：同一会话的后续消息交给已经启动的 Codex 进程，不用每条消息重新启动；进程空闲 10 分钟后自动关闭，`/stop` 通过协议干净地中断当前这一轮。profile 开启了 `ignoreUserConfig`，或者要靠 `ignoreRules` 挡住的 execpolicy `.rules` 文件存在时，会自动改用每条消息一个 `codex exec` 进程；也可以在 profile 的 `codex` 配置里写 `"transport": "exec"` 强制使用。

### 重启 `npm link` 出来的本地开发副本

如果 `PATH` 里的 `lark-channel-bridge` 是 `npm link` 到本仓库某个本地 checkout 的（`npm ls -g lark-channel-bridge` 显示的是软链到仓库目录，而不是一个带版本号的 npm 安装），那正在跑的 daemon 只反映它**启动那一刻** `dist/` 里的内容——Node 进程启动时把编译好的 JS 一次性加载进内存，不会热更新。之后改源码、甚至跑了 `pnpm build`，对这个已经在跑的 daemon 都不生效。

```bash
pnpm build                                    # 用当前源码重新编译 dist/
lark-channel-bridge restart --profile <name>  # 让正在跑的 daemon 重新加载
lark-channel-bridge status --profile <name>   # 确认起来了
```

最容易踩的坑是漏掉 `pnpm build` 这一步——单独跑 `restart` 只是拿磁盘上现成的 `dist/` 重新拉起 daemon，如果忘了先编译，加载的还是旧代码，而且不会报错提示你。想不重启就先确认是否过期：对比 `git log -1`（最新 commit 时间）和 `ls -la dist/cli.js`（上次编译时间）——编译时间早于最新 commit，说明该重启了。重启会让 daemon 的在线连接断几秒，launchd/systemd 服务里的 `KeepAlive` 会自动拉起，但最好挑一个手头没有任务正在进行的时间点执行。

## 命令速查

### 宿主 CLI

```text
lark-channel-bridge run [--profile <name>] [--agent claude|codex|agy] [--workspace <path>] [-c <config>]
lark-channel-bridge migrate [--profile <name>] [--agent claude|codex|agy]
lark-channel-bridge ps
lark-channel-bridge kill <id|#>
lark-channel-bridge worklist show|add|update|done|clear   # 会话在办清单，见「在办清单」
lark-channel-bridge brain version|check|upgrade          # 大脑仓库里的 brain 工具，见「大脑仓库的 `brain` 工具」
lark-channel-bridge --help
```

`profile use <name>` 会切换后续默认启动使用的 profile。需要同时跑 Claude / Codex 两个 bot、连接多套 PersonalAgent 应用，或做脚本化部署时，再使用这些 profile 管理命令：

```bash
lark-channel-bridge profile create claude --agent claude
lark-channel-bridge profile create codex --agent codex
lark-channel-bridge profile list
lark-channel-bridge profile use <name>
lark-channel-bridge profile remove <name>
lark-channel-bridge profile remove <name> --purge --yes
lark-channel-bridge profile export <name> [--output ./profile.json] [--force]
lark-channel-bridge profile export <name> --include-secrets --yes
```

`profile remove` 默认归档本地状态，也可以删除当前激活的 profile。若还剩其他 profile，会自动切到下一个；若这是最后一个 profile，会清空 root config，之后可以用同名重新创建。只有加 `--purge --yes` 才会永久删除。`profile export` 默认脱敏 app secret；只有加 `--include-secrets --yes` 才会导出敏感配置。

如果某个 profile 被建成了错误的 agent 类型，先 `stop` 或 `unregister --profile <name>` 清理对应后台服务，再 `profile remove <name>`，然后用正确的 `--agent` 重新创建。

### 飞书内斜杠命令

| 命令 | 作用 |
|---|---|
| `/new`, `/reset` | 清空当前会话 |
| `/cd <path>` | 切换工作目录并重置会话 |
| `/ws list` | 列出命名工作空间 |
| `/ws save <name>` | 把当前工作目录保存为命名工作空间 |
| `/ws use <name>` | 切换到命名工作空间 |
| `/ws remove <name>` | 删除命名工作空间 |
| `/resume [N\|all]` | 恢复本会话用过的历史会话（同 agent、工作目录、权限模式兼容）；`all` 列出全部，仅管理员 |
| `/status` | 查看 profile、agent、工作目录、会话（含当前上下文大小、上次对话时间，开了会话智能压缩时还会提示下一条是否自动开新会话）、lark-cli 身份、运行状态和待续跑的任务；非管理员只看到当前任务进度和续跑时间 |
| `/config` | 调整展示偏好、访问控制和 lark-cli 身份策略 |
| `/invite user @某人` | 允许用户私聊使用 bot |
| `/invite admin @某人` | 添加访问控制管理员 |
| `/invite group` | 允许当前群使用 bot |
| `/invite group restricted @某人...` | 允许当前群使用 bot，但只对 @ 到的人生效 |
| `/invite member @某人` | 把这个人加进当前群的专属名单 |
| `/invite all group` | 允许 bot 所在的所有群使用 |
| `/remove user @某人`, `/remove admin @某人`, `/remove group [群 ID]`, `/remove member @某人` | 移除访问控制条目；`/remove group <群 ID>` 按 ID（或末几位）移除指定的群，私聊里也能用 |
| `/stop` | 停止当前 run，也可点卡片停止按钮；没有在跑的任务时，取消待执行的自动续跑 |
| `/timeout [N\|off\|default]` | 设置或清除当前会话的 idle watchdog |
| `/effort [档位\|default]` | 当前会话改用另一档推理强度（仅管理员）；`/new` 或会话智能压缩开新会话时自动清除。`/show-status`、`/show-tasks`、`/show-cron` 这类只发一张面板卡的消息固定用 `low`（`preferences.lightEffortCommands` 可改，`[]` 关闭；有后台任务在跑时不降档）。**自动切档**：agent 每次回复末尾都写一行 `[[EFFORT: xhigh]]`（对用户隐藏），给下一条消息选档位，默认档合适也写；同一会话的下一轮就用这一档，只管一轮，漏写就回到默认；卡片底部的 Effort 后注明来源，没换档时写「默认」；`/effort` 定了档的会话不自动切，`preferences.autoEffort: false` 关闭。**按阶段切模型**：`preferences.stages` 定义阶段（如 `{"plan": {"model": "fable[1m]", "effort": "high", "fallbackModels": ["opus[1m]"]}}`），某一轮由卡片按钮值里的 `bridge_stage`、kickoff 文件的 `stage`、`preferences.stageCommands` 里的命令（如 `{"/jira-dev": "plan"}`）或回复末尾的 `[[STAGE: 名字]]` 指定阶段，就用该阶段的模型和档位跑这一轮，只管一轮；`/effort` 仍优先于阶段档位，有后台任务时沿用上一轮的阶段，agent 跑不了的模型（如 Codex profile 上的 Claude 别名）忽略 |
| `/memory [add\|forget\|clear]` | 跨会话记忆，`--global` 写到全局 |
| `/worklist [done <id>\|clear]` | 看本会话的在办清单（agent 自己维护）；移除和清空仅管理员 |
| `/skills [show <名字>]` | agent 按需读取的 skill 索引 |
| `/knowledge [bind\|sync\|unbind]` | 记忆与 skill 的 git 同步 |
| `/knowledge lib [add\|sync\|write\|rm]` | 订阅其他知识库（部门共享库等），周会时可写（仅 bot 主人） |
| `/dream [run\|cancel\|prs\|diff\|revert\|review]` | 梦境整理：把已结束的会话整理成记忆 / skill 的 Draft PR（管理员私聊；`review` 仅主人） |
| `/diff [staged\|<ref>]` | 查看工作目录的改动，patch 过长时附带完整文件 |
| `/worktree [add\|use\|remove]` | 管理任务级 worktree，会话自动跟着切 |
| `/pr [编号\|链接]` | 当前分支的 PR、CI 与评审状态 |
| `/cron add [--name <名称>] [--effort <档位>] <时间> \| <任务>` | 新建定时任务 |
| `/cron list\|show\|run\|pause\|resume\|rename\|effort\|remove` | 管理定时任务 |
| `/ps` | 列出本机 bridge 进程 |
| `/exit <id\|#>` | 停止指定 bridge 进程 |
| `/reconnect` | 强制 WebSocket 重连 |
| `/doctor [描述]` | 执行低敏诊断 |
| `/usage [today\|week\|month]` | 用量统计（token 与估算费用）；每个人看自己的，管理员私聊可看所有人 |
| `/accounts` | Claude 订阅账户表：各账户 5 小时 / 本周用量、重置时间、切换线、得分；`/accounts switch [名字或 id]` 切换新任务用的账户（不带名字时选得分最高的可用账户）。仅管理员 |
| `/audit [拦截] [N]` | 最近谁让 bot 执行了什么命令、改了哪些文件、审批结果；`/audit 拦截` 只看访客任务里被拦下的操作，用来发现误判（管理员，私聊） |
| `/help` | 帮助卡片 |

私聊不需要 @。群和话题群默认必须 `@bot`；`@all` 会被忽略。支持的云文档评论里 @bot 就会触发回复。

**群聊上下文**：飞书只把 @ bot 的那条消息推给它，群里其他人的讨论它本来看不到。所以 bridge 在群聊 / 话题里每次开跑前，会把它没收到过的消息读回来，作为背景附在提问前面：

- 第一次进某个话题：带上话题里已有的消息（最多 40 条）。
- 第一次在普通群里被 @：带上最近 12 小时内的最近 20 条。
- 之后每次：只补上它上次回复以后别人说的话（最多 30 条，不含它自己的回复）。

单条超过 4000 字会截断，总量超出时先丢最早的。读到哪里按会话记在 profile 目录的 `chat-context-cursors.json`，重启不会重复注入。私聊不需要这一步。

## 记忆与 skills

每个 profile 有一份跨会话的知识目录——你在一次对话里教会它的约定，不会因为会话重置就消失。

每轮运行都会注入一个 `<bridge_knowledge>` 块：

- **全局记忆**：这个 profile 下所有会话共享的约定。
- **会话记忆**：只属于当前会话／话题的上下文。话题群里的话题还会读到所在群的记忆（`/memory add --group` 记的），话题之间互不可见。两者冲突时以会话记忆为准。
- **skill 索引**：每个 `SKILL.md` 的名字、一句话描述和路径——**只有索引**。正文由 agent 在需要时自己打开，所以十几个 skill 每轮只花几十 token，而不是几千。

```text
/memory                       # 当前生效的记忆
/memory add <内容>            # 记到本会话
/memory add --group <内容>    # 话题里用：记到所在群，群里所有话题生效
/memory add --global <内容>   # 记到全局（管理员）
/memory forget <id>
/memory clear [--group|--global]
/skills                       # skill 索引
/skills show <名字>
```

能在某个会话里用 bot 的人都能写这个会话的记忆；全局记忆和知识仓库是管理员权限，普通成员也无法靠猜 id 删掉一条全局记忆。

### 在办清单

每个会话（私聊或群，按 chatId；话题群里所有话题共用一份）有一份 3–8 行的在办清单：这个会话里还在进行的事、谁发起的、做到哪、下一步。清单不空时，bot 每次在这个会话里被唤起（包括建在这个会话里的定时任务）都会在提示里带一个 `<chat_worklist>` 块，所以开了新会话也知道这里在办什么。清单每轮完整发送，不走 `<bridge_knowledge>` 的版本存根。

清单由 agent 自己维护（系统提示词里有约定：开始要跟进的事就加一行，状态变了就更新，交付了就移除）：

```bash
lark-channel-bridge worklist show [--json]
lark-channel-bridge worklist add "<事项 — 状态/下一步>" [--owner <发起人>]
lark-channel-bridge worklist update <id> ["<新内容>"] [--owner <发起人>]
lark-channel-bridge worklist done <id>
lark-channel-bridge worklist clear
```

- 最多 8 条，每条一行、不超过 100 字；已满时再加会被拒，提示先完成或移除一条。
- 在 bridge 的任务里，会话和 profile 默认取本轮的（`LARK_REQUESTER_CHAT`、`LARK_CHANNEL_PROFILE`）；在本机终端里用要加 `--chat <chatId>`（`--profile` 不写时用当前激活的 profile）。
- 非主人发起的任务只能读写本会话的清单：访客 guard 只放行不带 `--chat` / `--profile`、不改 `LARK_CHANNEL*` 环境变量的 `lark-channel-bridge worklist`，CLI 也拒绝指向别的会话的参数；跑在 OS 沙箱里的访客任务由工具代理在沙箱外代跑，会话按签名身份固定为本会话。
- 存在 `~/.lark-channel/profiles/<profile>/worklists/<chatId>.json`，写入加文件锁并原子替换。
- 飞书里 `/worklist` 所有人可看本会话的清单；`/worklist done <id>`、`/worklist clear` 仅管理员。
- 会话里的每个人都看得到这份清单，不要写密钥、账号或个人隐私。

### 存在哪里，怎么同步

```text
~/.lark-channel/profiles/<profile>/knowledge/
  MEMORY.md                 # 全局记忆
  chats/<scope>.md          # 按会话的记忆
  skills/<名字>/SKILL.md    # 可复用的指令
```

全是 `0600` 的纯 Markdown，随便哪个编辑器都能改——这正是设计目的：这个目录就是一个 git 仓库。

```text
/knowledge                       # 条数、远端、同步状态、自动同步情况
/knowledge bind <git 地址>       # 绑定远端并拉取已有内容
/knowledge sync                  # 立即同步：提交本地改动、拉取、推送
/knowledge unbind                # 解绑但保留本地内容
```

绑定是合并而不是覆盖，所以绑之前写的记忆不会丢。同一个仓库可以给多个 profile、多台机器共用，凭据用的还是那台机器上已有的 git 配置。`/status` 里有一行展示条数与同步状态。

- **自动同步**：绑定远端后，bridge 启动后不久同步一次，之后每 30 分钟一次（提交 → `pull --rebase --autostash` → 推送），所以共用一个仓库的几个 bot 不用手动 `sync` 也能看到彼此的记忆。间隔在 profile 配置的 `knowledge` 段改，`0` 表示关闭、只在手动 `/knowledge sync` 时同步；改完 `/reconnect` 或重启生效（在 Web 控制台改见下文）：

  ```json
  "knowledge": { "syncIntervalMinutes": 30 }
  ```

- **不会互相打架**：自动同步和手动 `/knowledge sync`、`bind`、`unbind` 在同一个目录里排队执行，不会同时动 git。两个 bot 恰好同时推送时，后推的一方会再拉一次重推。
- **记忆文件按行合并**：知识仓库里会自动加一个 `.gitattributes`（`MEMORY.md merge=union`、`chats/*.md merge=union`，已有内容保留、只补缺的行，单独提交），两个 bot 同时往同一个记忆文件末尾追加时两边的行都保留，不会冲突。代价是：一边删掉的记忆如果另一边同时在它附近追加了内容，可能会被合并回来。`MEMORY.md` 不带目录前缀，`notes/` 下同名的记忆索引也按这个规则合并。
- **Web 控制台**：「配置」页的「知识库」卡片能看远端、分支、领先/落后、未提交改动和自动同步状态，也能绑定 / 改绑 / 解绑远端、立即同步、改同步间隔。git 操作当场执行；间隔由控制台托管的 profile 立即生效，由别的进程托管的（单 profile 后台服务）写进配置、下次重启生效。
- **失败提醒**：每次失败都写日志；连续两轮自动同步失败时私聊 bot 主人一次（附 git 的第一行报错、知识目录路径，地址里的凭据会遮掉），恢复前不再提醒，恢复后补一句「已恢复」。有人手动 `/knowledge sync` 成功也算恢复。目录里留着没处理完的 merge / rebase 时不会自动同步，先处理完再说。

Claude 和 Codex 读的是同一份 skill 索引，一个文件同时服务两种 agent。

### 共享 skill 库

知识目录是一个 profile 自己的；想让几个 bot（比如 Claude 的 CC 和 Codex 的 Poki）共用同一批 skill，就把它们放进一个 git 仓库，作为 **skill 库** 加载。bridge 为每个库维护一份只读镜像，把里面的 skill 并进同一份索引，索引里的条目带 `source` 标明出自哪个库。

```text
/skills lib                                   # 已配置的库、同步状态、各自载入的 skill
/skills lib add <git 地址> [名字]              # 加一个库并立即拉取（拉不下来就不保存）
    [--external]                                # 第三方库：固定在拉到的提交
    [--ref <分支/标签/提交>] [--path <子目录>]
    [--only a,b] [--exclude a,b]
/skills lib sync [名字]                        # 立即同步；第三方库只拉取并列出差异
/skills lib update <名字>                      # 第三方库切到上游最新提交
/skills lib rm <名字>                          # 移除，本地镜像一起删掉
```

- **自己的库和第三方库**：每个库有 `owner`。自己的库（`self`，默认）每次同步跟随远端，梦境整理往这里提交新 skill。第三方库（`external`，`--external` 添加，可以有多个，比如部门库、市场上的库）是别人维护的，内容一变就直接成为 bot 的操作指令，所以固定在 `pin` 记录的提交：`sync` 和定时同步只拉取，在 `/skills lib` 里显示上游领先几个提交、新增 / 改动 / 删除了哪些 skill，管理员看过后 `/skills lib update <名字>` 才切过去。第三方库不作为梦境整理的提交目标，注入给 agent 的条目带 `external: true`。

- **布局**：skill 放在 `skills/<名字>/SKILL.md`；仓库里没有 `skills/` 就在根目录找，`--path` 可以指定别的目录；根目录直接就是一个 `SKILL.md` 的仓库算作一个 skill。frontmatter 支持带引号的值和 `>` / `|` 多行描述。
- **只读镜像**：同步是 fetch + 切到远端提交 + 清掉本地改动，从不合并。要改 skill 就去改库的仓库本身。
- **同名优先级**：本 profile 自己 `knowledge/skills/` 里的 skill 优先，其次是自己的库，最后是第三方库，同类里先加的优先；被挡住的会在 `/skills lib` 里列出来。
- **同步**：启动时同步一次，之后每 60 分钟一次（`skills.syncIntervalMinutes` 可改，`0` 表示只在启动和手动 `sync` 时拉）。
- **权限**：`/skills lib` 只有管理员能用——库里的内容会直接成为 bot 的操作指令；`/skills` 查看对所有人开放。私有仓库用本机已配好的 SSH key 访问，不要把 token 写进地址（卡片和日志里的地址会遮掉凭据，但配置文件里是原样）。
- **配置**：存在 profile 配置的 `skills` 段：

```json
"skills": {
  "libraries": [
    { "name": "team-skills", "owner": "self", "url": "git@github.com:acme/team-skills.git", "ref": "main", "exclude": ["old-skill"] },
    { "name": "dept-skills", "owner": "external", "pin": "<40 位提交号>", "url": "git@github.com:dept/skills.git" }
  ],
  "syncIntervalMinutes": 60
}
```

没有 `owner` 的旧条目按 `self` 读，下次保存配置时补上。

镜像在 `~/.lark-channel/profiles/<profile>/skill-libraries/<名字>/`。每个 profile 各自配置、各自拉取，同一个库给几个 bot 用就在每个 bot 里各 `add` 一次。

也可以在 Web 控制台「配置」页的「Skill 库」卡片里管理：按「我的库」「第三方库」分组列出各库的提交、同步时间和载入的 skill（被同名挡住的划掉显示），第三方库还显示上游差异；可以添加（同样先拉取成功才保存，勾选「第三方库」即 `--external`）、单个或全部同步、更新第三方库、移除、改同步间隔。拉取和删镜像当场执行；配置改动由控制台托管的 profile 立即生效，由别的进程托管的写进配置、下次重启生效——在那之前它若又拉回了已移除的库，启动时会把配置里没有的镜像清掉。


### 订阅其他知识库（部门共享库等）

自己的知识目录照常用，另外还可以订阅别人维护的知识仓库，比如部门的共享知识库。bridge 为每个库维护一份只读镜像，跟着远端走，把选中的 Markdown 文件的标题和第一句话放进每一轮的索引（`<bridge_knowledge>` 的 `libraryKnowledge`），正文按需读取。

```text
/knowledge lib                                          # 已订阅的库、拉取状态、写入窗口（也显示在 /knowledge 面板里）
/knowledge lib add <git 地址> [名字] [--read 规则,规则] [--self 目录] [--ref 分支]
/knowledge lib sync [名字]                              # 立即拉取
/knowledge lib write <名字> [分钟]                      # 打开写入窗口（缺省 120 分钟）；off 关闭
/knowledge lib write <名字> job <任务 id>               # 这个定时任务（如每周的机器人周会）运行时自动打开窗口，再执行一次取消
/knowledge lib write <名字> skill <skill 名>            # 读到这个 skill（如 bot-weekly-meeting）时自动打开窗口，手动叫开会也算；再执行一次取消
/knowledge lib rm <名字>                                # 取消订阅，镜像和工作副本一起删掉
```

- **索引**：`--read` 选哪些文件进索引（`*` 不跨目录，`**` 跨目录；缺省所有 `.md`，README / CONTRIBUTING 这类仓库说明不算）。`shared/` 下的条目标为 `authoritative`（审过的公共结论），自己目录（`--self`）下的标为 `own`，和自己目录同级的其他目录（别的 bot 的）标为 `personal`（个人笔记，仅供参考）。冲突时：会话记忆 > profile 记忆 > 公共结论 > 其他 > 个人笔记。索引有字数预算，超出时先丢个人笔记。
- **只读**：镜像的推送地址指向一个不存在的路径，同步时 `checkout --force` + `clean` 回到远端，在镜像里改了什么都会被丢掉。非主人发起的任务能读镜像，不能写。
- **写入窗口**：配了 `--self`（bot 在库里自己的目录，如 `bots/cc`）的库，平时也是只读的；只有窗口开着时（绑定的定时任务运行后、或 agent 读了绑定的 skill 后 3 小时内，或主人用 `/knowledge lib write` 打开），bridge 才在 `knowledge-libraries/<名字>.work/` 准备一份可写的 clone，并在索引里给出 `libraryWrite`。agent 在里面用普通 git 提交推送，git 钩子检查：窗口是否开着；默认分支上只能改自己的目录（`shared/` 这类公共目录要开分支、推分支、发 Draft PR）；新增内容和提交信息里不能有密钥、SN、IP、邮箱、工单号、内部地址；提交信息里不能有 AI 署名。窗口关闭后工作副本删掉，有没推上去的改动就先留着，下次开窗口接着推。绑定 skill 的方式只对 Claude 生效（PreToolUse 钩子盯着 Read），只在主人的会话和主人建的定时任务里装钩子；只认 skill 索引里那份 `SKILL.md`，部门库里同名的 skill 不触发。
- **权限**：`/knowledge lib` 只有 bot 主人能用（管理员也不行）。私有仓库用本机已配好的 SSH key 访问。
- **配置**：存在 profile 配置的 `knowledge` 段，拉取间隔和知识目录共用 `syncIntervalMinutes`：

```json
"knowledge": {
  "syncIntervalMinutes": 30,
  "libraries": [
    {
      "name": "cilab-bot-knowledge",
      "url": "git@github.com:alphaess-developer/cilab-bot-knowledge.git",
      "read": ["shared/**", "bots/*/notes/**"],
      "write": { "self": "bots/cc", "jobs": ["<周会任务 id>"] }
    }
  ]
}
```

梦境整理不往这些库写东西，它只管自己的知识库和 skill 库。

### 大脑仓库的 `brain` 工具

「大脑仓库」是一个带 `brain.toml` 的知识库仓库，用 `~/.brain` 指过去，规则、记忆、钩子放在一起，终端里的 Claude Code / Codex 和飞书 bot 共用一份。装进本机、检查、认人都用仓库里的 `~/.brain/bin/brain`（需要 Python 3.11 以上）：

```bash
~/.brain/bin/brain install --agent claude   # 装进 Claude Code；-n 只预览
~/.brain/bin/brain doctor                   # 检查缺什么
~/.brain/bin/brain search 0x2603 表不存在    # 一次搜完技能、记忆、案例、规则、事故报告、部门知识库
```

`search` 只读本机文件，一秒左右出结果；还想搜别的位置，在 `brain.toml` 的 `[search]` 里写 `extra = ["~/路径/**/*.md"]`。用 `brain eval` 跑回归题时，被测的 claude 读不到、也搜不到题目、历次结果和会话记录；codex 挡不住，得分可能偏高。

这个脚本的源文件在 bridge 的 `brain/` 目录，大脑仓库里的是副本。更新 bridge 后看一眼副本要不要跟着更新：

```bash
lark-channel-bridge brain check             # 一致 / 较旧 / 较新 / 被手工改过
lark-channel-bridge brain upgrade           # 开一个草稿 PR 更新副本；-n 只预览
```

`upgrade` 在远端的临时克隆里改，不碰本机的大脑目录，需要 `gh` 已登录且有写权限。副本被手工改过时会停下，确定不要那些改动再加 `--force`；要保留就提到 bridge 仓库。大脑仓库不在 `~/.brain` 时加 `--brain <路径>`。

各家自己的内容写在 `brain.toml`，都可以不写：

```toml
[entry]                       # 写进 CLAUDE.md / AGENTS.md 的说法
memory_rule = "照团队规范"      # 「新记忆……写到这两个目录」中间的话
review_note = "规则的改动开 PR。"
knowledge_note = "写入走评审。"  # 只读知识库后面的说明

[sync]
protected = ["core/", "bin/", "hooks/"]   # brain sync 不直接推、只走 PR 的路径；brain.toml 总在内

[doctor]
commands = ["git", "python3", "gh"]       # doctor 要求本机有的命令
```

目前没有新建大脑仓库的命令，已有大脑仓库才用得上这一节。

### 自动同步记忆

跑 bridge 的机器由 bridge 定时同步大脑仓库，不用管这一节。只用终端的 Mac 默认在会话写了记忆后弹窗问要不要推，10 秒不选就不推；想让它自己同步，在那台机器上开启：

```bash
~/.brain/bin/brain autosync install -n   # 只预览
~/.brain/bin/brain autosync install      # 开启：马上同步一次，之后每 30 分钟一次，不再弹窗
~/.brain/bin/brain autosync status       # 是否开启、上次成功、上次结果和原因、没推的内容、日志位置
~/.brain/bin/brain autosync run          # 不等定时，马上跑一轮
~/.brain/bin/brain autosync uninstall    # 停用：删掉它装的全部内容，恢复弹窗；没推的内容留在本机
```

- **前提**：macOS；`~/.brain` 已由 `brain install` 链好；本机的 git 不用输密码就能推（SSH 密钥在钥匙串里，或 git 凭证已保存）。仓库由本机 bridge 同步时会拒绝安装。
- **只推记忆**：只提交、推送 `brain.toml` 里 `[memory]` 的 `dir` 和 `lessons`。其他没提交的改动、暂存区里的内容都原样留着。
- **这些情况不推**：没推的提交里有碰到别的文件的（规则、脚本要开 PR），或者有合并提交；当前不在主分支；有没做完的 rebase / merge。原因写在 `status` 里，处理好后自动继续。
- **出问题时**：冲突、断网、认证失败、推送被拒都不会丢本地内容，也不强推，下一轮重试。要人处理的问题发一次系统通知，断网这类连续两轮才发，同一个问题一天最多提醒一次。`brain doctor` 也会报。通知没弹出来时，看「系统设置 → 通知」里「脚本编辑器」有没有打开。
- **睡眠和断网**：每小时固定两个时刻同步，隔 30 分钟，各机器自动错开。睡眠时错过的，醒来补一轮；醒来时网络还没连上，会在这一轮里等一会儿再试，最多 3 次。
- **从 1.1.0 升级**：1.1.0 装的定时在睡眠时错过就不补了。`brain sync` 拿到新版后，在那台机器上重跑一次 `brain autosync install`，设置和记录都保留；没换的话 `status` 和 `brain doctor` 会提示。
- **本机文件**：设置 `~/.config/brain/autosync.json`，后台任务 `~/Library/LaunchAgents/ai.lark-channel-bridge.brain-autosync.plist`，状态和日志 `~/.local/state/brain/autosync*`。都不进大脑仓库，不影响别的机器。
- **重装**：重复运行 `install` 没有影响。换了 Python 或 git 的安装位置后，在新终端里重跑一次 `install`，后台任务会改用新的 PATH。
- **回退**：运行 `uninstall`。命令用不了时手动停掉，再删上面列的本机文件：

  ```bash
  launchctl bootout gui/$(id -u)/ai.lark-channel-bridge.brain-autosync
  ```

### 梦境整理（默认关闭）

会话里定下的约定、验证过的结论、做成功的流程，过后常常没人记得 `/memory add`。打开梦境整理后，管理员可以让 bot 回头把已经结束的会话整理一遍，把值得长期保留的内容做成**待审核的 Draft PR**：记忆和笔记进知识库仓库，skill 进共享 skill 库。合并之前什么都不生效，bridge 不会自己合并——只有 bot 主人在确认卡片上点「合并」时才代为合并（见下）。

```text
/dream                 # 开关、目标仓库、每轮上限、自动整理为什么没跑、最近几轮结果、待审核 PR 数
/dream run             # 立即整理一轮，完成后在私聊里回复结果
/dream cancel          # 取消正在进行的整理（游标不动，下次重读）
/dream prs             # 整理开出的 PR 及其审核状态
/dream diff [批次]     # 某一批的差异（默认最近一次）
/dream revert <批次>   # 撤销某一批：已合并的开 revert Draft PR，未合并的告诉你去关 PR
/dream review          # 确认卡片：逐条处理过时 / 冲突 / 合并标记（仅主人）
/dream review import   # 把卡片出现之前写进 notes/dream-review.md 的标记导入卡片
```

- **开关**：`/config` 的「梦境整理」或 Web 控制台「配置 → 回复与运行」，默认关闭。关掉开关后正在跑的一轮在发布前会停下。`/dream` 只有管理员能用，而且只能私聊——一轮会读到所有会话的内容。
- **自动整理**（`/config` / Web 的「自动整理」，默认关闭，梦境整理开着才生效）：不是每天定时跑，而是**攒够了才做梦**。bridge 每 30 分钟看一次，下面几条全满足才开一轮：在允许时段内（默认 01:00–07:00，每个时段最多一轮）；材料够（有新内容的会话范围达到 5 个，或新对话达到 6 万字）；距上次整理过了 3 天；上一批 PR 已经审完（每个目标仓库还开着的梦境 PR 少于 1 个）；profile 空闲（没有在跑、在排队的用户任务，最近 30 分钟没有新消息）；agent 账号额度没超过 80%。超过 14 天没整理时，有一点新内容也会跑。读不到额度时按一半的预算跑；从不消耗 Codex 的额度重置次数。自动跑的一轮在提交草稿前遇到用户发消息就让位（取消，下次重读），手动 `/dream run` 不让位。连续失败 2 次起按 2、4… 天退避，连续 3 次后暂停，手动跑通一次恢复。自动整理不推送运行结果（开出 PR 后的确认卡片除外，见下），结果和「为什么没跑」（比如「材料不足 3/5 个会话范围」「距上次整理 1/3 天」）在 `/dream` 和 Web 卡片里看。
- **读什么**：只读 bridge 自己跑过的会话（Claude 的会话转录、Codex 的 rollout，按会话句柄精确定位，不扫本机别的历史），只取每轮的用户请求和最终回答，不含工具调用和中间过程；定时任务、会议、云文档评论的会话不读。每个会话有游标，下一轮只读新增的部分；转录被改写时从头重读，已经提过的内容不会重复提。仍在进行（空闲不足 30 分钟）或正在运行的会话留到下一轮。
- **怎么整理**：每个会话范围（一个群 / 私聊 / 话题）单独开一个只读 agent 运行（Claude 用 plan 模式，Codex 用只读沙箱，开不成只读就不跑），只给它看这个范围自己的对话、全局记忆、本会话记忆和 skill 索引。Claude 和 Codex profile 都能用，用的是 profile 自己的 agent。
- **校验**：agent 的输出只是建议，写入前逐条校验——每条都要引用本次输入里真实存在的轮次；提升为全局约定必须有管理员本人在单独发言里直接提出，否则降级为只写进原会话；合并 / 冲突 / 过时默认只做标记（写进 `notes/<范围>/dream-review.md`），不改原条目——打开 `dreamTuning.refine`（精炼）后，合并和过时直接在草稿里改写原条目（合并保留第一个 id、换成合并后的写法并删掉其余条目，过时的删除），冲突仍只标记；跨全局和本会话的、改全局记忆却没有管理员本人直接发言作依据的、最新基线里已被人改过的，都退回成标记并在 PR 里写明原因；疑似密钥、令牌、凭证的条目直接丢弃，给 agent 的对话摘录里也先遮掉；文件路径由 bridge 按范围推出来，agent 不能指定路径。
- **怎么提交**：从远端最新状态新拉一份，在 `dream/<批次>` 分支上提交一次，推送这个新分支并开 Draft PR；不 force push、不碰默认分支、不跑仓库的 hooks。所有目标仓库都先在本地提交，全部成功后才记下检查点（游标前移、候选标为已提）；检查点之前任何一处失败或被取消，整批草稿作废、下次重读，不会出现半批 PR。检查点之后中断（重启、断网）的推送和开 PR 下一轮接着做，不会重复开 PR。PR 正文写明每条的理由、来源（会话、范围、轮次）、哪些被降级、哪些没采纳。不要的条目直接在 PR 里删，整批不要就关掉 PR，同样的候选不会再提；已经合并的用 `/dream revert <批次>` 开一个 revert Draft PR。
- **确认卡片**（`layout: "brain"`）：写进 `notes/dream-review.md` 的过时 / 冲突 / 合并标记，开出 PR 后私聊发给 bot 主人一张卡片，每条一行按钮：过时「删掉 / 保留 / 按新说法改」，冲突「保留旧说法 / 按新说法改」，合并「保留 / 按新说法改」。每次点击就是一个提交：批次 PR 还开着就提交到它的分支，已合并或关闭就提交到 `dream/review-decisions` 的 Draft PR（已有开着的就复用）。删掉 = 删条目，或删记忆文件并去掉索引页里指向它的行（索引页本身不删）；按新说法改 = 替换条目，或在记忆文件开头加一行「更正」；保留 = 只去掉这条标记。基线里条目已被改过的不动，回复原因。只有主人能点，和整理用同一把仓库锁。卡片底部对这张卡的处理提交进去的那个 PR 有两个按钮：「合并」（还有标记没处理时是灰的，提示「先处理完上面的标记」）和「先不合」。「合并」按卡片认可的版本（发卡时 PR 的最新提交，或 bridge 从这张卡的点击推上去的提交）squash 合并，带 `--match-head-commit`，草稿 PR 先转成可合并；PR 没开着、有冲突、有失败或还没跑完的检查（没有检查算通过）时不合并，卡片上写原因；发卡后有别人往 PR 推了提交，就不合并、重新发一张卡。每次真正调到 `gh pr merge` 的尝试都追加一行到 `~/.lark-channel/pr-merge/merged.jsonl`（`mode: "card"`，字段和 `pr-merge` 脚本一致）。只认主人在私聊里点卡片：打字发 `/dream merge` 会被拒绝。「先不合」去掉合并按钮，之后 `/dream review` 会把这张卡重新发出来。一批里没有任何标记时也会发卡，写明整理了多少条，只带「合并」「先不合」；没有待确认标记时发 `/dream review`，会给最近 10 批里每个还开着的整理 PR 各发一张这样的卡。合并成功后 bridge 在同一张卡片上接着做「合并后刷新」，每做完一步卡片更新一次（⏳ / ✅ / ❌ / ⏭）：1. 拉取知识库（和定时同步共用一个队列）；2. 同步这个 PR 改到的技能库镜像（`gh pr view --json files` 看改了哪些技能）；3. 跑知识库里的 `bin/brain refresh` 刷新终端插件；4. 对改到的每个技能依次跑 `bin/brain eval --skill <名字>`（每个最多 10 分钟；第 2 或第 3 步失败时跳过）；5. 对这一轮读过的梦境名单台账跑 `bin/dream-list done <台账> --note "梦境批次 <批次> 已合并"`（只在合并的是这一轮自己的批次 PR 时）。某一步失败不撤销合并、后面的步骤照做；卡片上出现「重试刷新」，主人在私聊里点它从第一个没成功的步骤重跑。同一时间只跑一轮刷新，正在跑时再点回复「正在刷新」；bridge 重启打断的步骤记为失败，同样可以重试。
- **多个 bot 共用仓库**：两个 profile（比如 CC 和 Poki）绑了同一个知识库或 skill 库时，一轮开始前按仓库远端地址拿本机的锁，另一个正在整理同一个仓库就这轮不跑并说明是谁占着。
- **目标仓库**：沿用现有配置——知识库用 `/knowledge bind` 绑定的 `origin`；skill 新建到 `skills.libraries` 里唯一的那个库（有多个库时在 `preferences.dreamTuning.skillLibrary` 指定），更新则回到该 skill 所在的库。当前 `gh` 账号对某个库没有写权限、或库固定在 tag / 提交上时，跳过该库并在结果里说明。`gh` 不可用或开 PR 临时失败时草稿留在本地，下一轮先补推、补开 PR；开着自动整理时，每次检查也会先补一次（没开成的草稿算进待审积压；分支已经有人手动开过 PR 的，直接认领那个 PR，已合并、已关闭的也算）。连续 2 个允许时段该跑却没跑成时，时段结束后私聊主人说明原因，恢复之前只提醒一次。
- **上限**（profile 的 `preferences.dreamTuning`，可选）：

```json
"dreamTuning": {
  "maxSessions": 20,
  "skipBelowTurns": 0,
  "maxInputChars": 120000,
  "maxRunMinutes": 20,
  "minIdleMinutes": 30,
  "skillLibrary": "team-skills",
  "scopes": ["oc_xxx"],
  "refine": false,
  "referenceNotes": ["notes/team/INDEX.md"],
  "taskList": "notes/dream-list.json",
  "layout": "bridge",
  "window": "01:00-07:00",
  "timezone": "Asia/Shanghai",
  "minScopes": 5,
  "minInputChars": 60000,
  "minIntervalDays": 3,
  "maxIntervalDays": 14,
  "maxOpenPrs": 1,
  "maxAutoFailures": 3,
  "maxQuotaPercent": 80
}
```

`scopes` 填了就只整理这些会话范围。`referenceNotes` 列知识库里人工维护的笔记索引（相对知识库根目录的 `.md`，最多 20 份，从本地知识目录读，单份 1.2 万字、合计 4 万字封顶），每个范围的整理都拿它当参照：里面已有的不再提，和它矛盾的记进 `dream-review` 交人处理，这些文件本身不会被改。`taskList` 是知识库里的梦境名单（相对知识库根目录的 `.json`，由任务台账生成，格式 `{"tasks":[{"id","title","scope","status","milestones":{"done","total"},"distill","digest"}]}`）：整理某个范围时，把 `scope` 恰好是这个范围（`chatId` 或 `chatId:threadId`）、`distill` 不以「已提炼」开头的条目一起交给 agent 当补充材料（最多 5 条，每条要点 1200 字封顶），提取时仍引用 transcript 里与该任务相关的轮次。`scope` 明确写 `null` 的条目不属于任何会话：写了要点、已结束、没标「已提炼」的单独成批交给 agent（每次 3 条、每轮最多 12 条，旧的在前），一条只读一次，PR 关掉也不再读；只写成按需查阅的笔记（`bridge` 布局在 `notes/tasks/`），不进每轮注入的记忆，也不产出 skill；填了 `scopes` 时不读。`ledger` 写原文在哪（台账路径，或 `tracker:task/123` 这类引用）；清单只当目录，完整内容留在原处。`window` 起止可以跨午夜（如 `22:00-06:00`），`timezone` 默认本机时区；`maxIntervalDays` 设 0 关掉兜底。`layout` 默认 `bridge`（写 `MEMORY.md`、`chats/`、`notes/<范围>/`）；设成 `brain` 时按「大脑仓库」的目录写：场景做法写成 `notes/memory/<名字>.md`（带 frontmatter），并在 `referenceNotes` 里列出的 `notes/memory/playbook-*.md` 或 `notes/memory/TOPICS.md` 里加一行索引；项目事实按主题写进 `notes/memory/<主题>.md`，索引加在 TOPICS 指定分节下；被纠正或被认可的处理写成案例 `notes/lessons/<日期>-<名字>.md`，并在 `notes/lessons/README.md` 的索引表顶部加一行；`notes/memory/MEMORY.md` 里链接到 `<业务线>/README.md` 的算一条长期业务线，只对它成立的做法和事实写进 `notes/memory/<业务线>/`，索引加在那份 `README.md` 里（做法进「做法」一节，事实进「参考」一节），已有同名文件时仍追加到原来的位置；入口页自动作为参照读入（单份 6 千字、合计 2.4 万字封顶，不占 `referenceNotes` 的额度）；对已有记忆文件的过时 / 冲突标记写进 `notes/dream-review.md`，不自动改。这种布局下每轮都注入的全局记忆最多 15 条、每个会话最多 8 条。会话在 `maxSessions` 截断前先排序：有人纠正或立约定（以后 / 记住 / 不要 / 别再 …）的排最前，其次是梦境名单里有任务的范围，再按新轮数多少、时间新旧。`skipBelowTurns`（默认 `0`，不跳过）：新轮数少于它、又没有这类用词的会话直接标为已读，不交给 agent；设 `2` 跳过单轮问答，积压多时临时调大一段时间。 这些只在配置文件里改，`/config` 和 Web 只有开关。本地记录（读到哪、开了哪些 PR，不含对话内容）在 profile 目录的 `dream-state.json`，草稿的工作副本在 `dream/` 下，只保留最近几轮。

Web 控制台「配置」页有「梦境整理」卡片：显示目标仓库、上限、自动整理的条件和上次检查结果、最近几轮结果（自动跑的带「自动」标记）和 PR 链接；控制台托管的 profile 可以直接「立即整理」/「取消整理」/「撤销」，别的进程托管的只显示状态，请在飞书里私聊发 `/dream run`、`/dream revert`。

## Git 能力

当会话的工作目录是 git 仓库时，bridge 不再对它一无所知。

- **`/status`** 多一行 git 信息：分支、与上游的偏离（`↑2 ↓1`）、未提交的内容，以及当前目录是不是一个 linked worktree。
- **`/diff [staged|<ref>]`** 把改动渲染成卡片：逐文件的 `+`/`-` 数、未跟踪文件，以及一段 patch 摘录。`/diff` 是全部未提交改动，`/diff staged` 只看已暂存，`/diff main` 看这个分支相对 `main`（从共同祖先算起）新增了什么。摘录放不下时，完整 patch 会作为 `.patch` 文件紧跟着发出来，随手就能拿去别处打开。
- **`/worktree`** 管理任务级 worktree。`/worktree add <分支> [起点]` 会在仓库**旁边**创建（`../.worktrees/<仓库>-<分支>`，不放在仓库里面，免得污染父仓库的 status 和文件扫描），然后把会话切过去并重置会话——和 `/cd` 是同一套约定。`/worktree use <分支|路径>` 在已有的之间切换，`/worktree remove <分支|路径> [--force]` 删除。主 checkout 和会话当前所在的那个都受保护。
- **`/pr [编号|链接]`** 展示当前分支的 PR：标题、`head → base`、评审结论、CI 汇总（含失败的 check 名字），还有一个刷新按钮。

`/pr` 走本机的 [GitHub CLI](https://cli.github.com)，用的是**你自己**的 `gh` 登录态，bridge 不需要也不保存任何 GitHub token。没装 `gh` 或没登录时会直接说明，而不是静默失败。其余能力只依赖 `git`；工作目录不是仓库时，一切照旧。

从聊天里传进来的 ref 会先做校验再交给 git，一条消息不可能变成另一个 git 命令。
## 定时任务

`/cron` 按计划执行一段 prompt，并把结果发回创建它的会话——每天巡检日志、发版前自检、或者一个真的会动手的提醒。

```text
/cron add 0 9 * * 1-5 | 总结昨天 CI 的失败
/cron add @daily | 扫一遍 error 日志，挑出新增的问题
/cron add in 30m | 看看那次部署完成没有
/cron add at 2026-10-01 09:30 | 起草月报
/cron add --name "CI 日报" 0 9 * * 1-5 | 总结昨天 CI 的失败
```

- **时间写法**：标准 5 字段 cron（分 时 日 月 周，支持列表、区间和 `*/步长`）、`@hourly` / `@daily` / `@weekly` / `@monthly` 别名，以及一次性的 `in <时长>` 和 `at <时刻>`。全部按宿主机本地时区计算。`|` 用来分隔时间和任务内容。
- **每个任务独立 scope**：任务跑在自己的会话 scope（`cron:<id>`）里，工作目录取创建时的当前目录，不会和聊天本身的会话互相干扰。加 `--continue` 可以让多次运行复用同一个会话，默认每次都是新会话。加 `--effort <档位>`（或之后用 `/cron effort <id> <档位>`）给任务单独定推理强度，不设就跟随会话默认。
- **结果投递**：结果以一条完成后的消息发出（卡片或 markdown，跟随 `/config`），不是实时流——任务触发时不一定有人在看。在话题里创建的任务会回到那个话题里。
- **权限**：`/cron` 仅管理员可用，并且每次触发都会重新校验创建者的权限——把某人移出名单，他留下的任务也会随之停摆。任务只能在创建它的会话里管理。
- **触发时机**：只有持有该 profile 的进程会 tick 调度器，所以任务不会重复触发；bridge 没在跑的时候不会执行。错过超过 6 小时的 cron 触发会跳过而不是补跑（笔记本睡过 09:00、10:00 醒来仍会执行）；一次性任务即使迟到也一定会执行。
- **没事不发消息**：在任务内容里写明「没有要说的就只输出 `[[NO_REPLY]]`」，任务正常跑完且最后一段只有这个标记时，这一次不发消息；运行失败照常报出来。
- **失败处理**：失败会在会话里报出来，连续失败 5 次自动暂停任务，`/cron resume <id>` 恢复并清空失败计数。
- **中断**：`/cron pause <id>` 和 `/cron remove <id>` 会顺带中断该任务正在执行的那一次——定时任务跑在自己的 scope 里，聊天里的 `/stop` 够不到它。

任务按 profile 存在 `jobs.json`（见数据目录）。

### 大脑仓库里的定时任务

几个 bot 共用一份大脑仓库（profile 的知识库）时，可以把定时任务写进仓库根目录的 `jobs.yaml`，每条用 `runOn` 指定由哪个 bot 跑。仓库同步后自动生效，不用重启。

```yaml
jobs:
  - id: weekly-report          # 字母、数字、- 和 _，最长 40 个字符
    name: 周五周报               # 可选
    runOn: [CC]                # profile 名、飞书应用 id 或 bot 名字，可写多个
    cron: "0 17 * * 5"         # 只支持 5 字段 cron 和 @daily 这类别名
    chat: oc_xxx               # 结果发到哪个会话
    chatType: group            # p2p / group / topic，默认 group
    thread: omt_xxx            # 可选，发到指定话题
    session: fresh             # fresh（默认，每次新会话）/ continue
    effort: high               # 可选
    enabled: true              # 默认 true
    prompt: |
      汇总本周的工作，写成周报发到群里。
```

- 任务按 bot 主人的身份运行；主人未确认前不加载。
- `/cron list` 里带「大脑仓库」标记，只能立即运行、暂停、恢复；删除、改名、改 effort 请改 `jobs.yaml`。写错的条目会显示在 `/cron list` 顶部。
- 运行状态和本地暂停存在本 profile 的 `jobs.json`，拉取仓库不会重置。


## 回复展示与 COT

在飞书 `/config` 或 Web 控制台的「消息展示」选择卡片主题。Web 控制台会展示三种主题的卡片缩略图，点击选择后再保存。经典紫、清爽蓝和青绿按 bot 保存。新发的交互回复卡和已接入的待确认卡会使用当前主题，状态提示仍使用各自的颜色。

技能可通过 `lark-channel-bridge card theme-confirmation` 处理自定义待确认卡。把 CardKit 2.0 卡片 JSON 从 stdin 传入，stdout 返回应用标题色后的 JSON，再按原方式发送。主题命令沿用当前 bridge profile，也支持显式 `--profile`。概要、按钮和点击权限由各技能定义。


`/config` 可以调整三类展示选项：

- **消息回复方式**：`消息卡片` 流式更新最终回复；`纯文本` 在 run 完成后一次性发送。
- **工具调用显示**：控制最终回复卡片 / markdown 中是否展示工具块。
- **COT 过程消息**：`关闭` 只发送最终回复；`简略` 先用 COT 消息展示 agent 的过程文本和工具摘要；`详细` 还会展示工具参数和截断后的输出。

开启 COT 后，bridge 会把过程消息和最终答案拆成两条消息。过程消息用于追踪 agent 做了什么；最终答案仍由 agent 原始文本生成，bridge 不做启发式过滤。若 agent 把最终答案也作为普通流式文本输出，COT 过程消息中可能会出现对应片段。

### 长任务完成提醒

回复卡片在任务开始时就发出、之后原地更新，而飞书对消息更新不推送通知——跑了二十分钟的任务结束时，手机不会响。所以任务从提交到结束超过阈值（默认 5 分钟）时，bot 会在原消息下再回一条短消息：

- 群聊 / 话题：@ 发起任务的人（合并处理的一批里有几个人就 @ 几个，不 @ 机器人），写明完成还是异常结束、用了多久。
- 私聊：只有答案落在那张原地更新的卡片里时才补发；答案本来就单独发出（COT、纯文本模式，或 Codex）时已经有推送，不再重复。
- 用户自己 `/stop` 的任务不提醒。

阈值在 profile 的 `preferences.longRunNoticeMinutes`（分钟，`0` 关闭），只能改配置文件。

### 进度卡片

- **运行时钟**：任务进行中，卡片底部显示当前步骤、已运行时长和上次动静距今多久，每 15 秒刷新一次，没有新输出时也能看出任务还活着。超过 3 分钟没有新动静会标 ⚠️。
- **当前步骤**：调用工具时显示 agent 自己写的中文说明（不显示命令原文，以免带出主机名、令牌等）；说明不是中文时只显示工具名。子任务（子 agent）在干活时显示它的当前步骤，子任务的正文不进卡片，只有主 agent 的回答会进卡片。
- **回答太长**：飞书卡片有大小上限，回答超长时卡片里只放截断后的内容，全文另发一条消息。
- **卡片更新失败**：飞书拒绝更新卡片时（如超限、卡片被删），bridge 会在会话里说明，并把答案单独补发，不会让答案丢在卡死的卡片里。

### 额度用完自动续跑

Claude 或 Codex 的订阅额度（5 小时、7 天窗口）用完时，任务不算失败：卡片标为「额度用完，已暂停」（橙色），写明额度何时重置、何时自动继续。到点后（重置后再等 1 分钟）bridge 在原会话里接着做，新进度发一张新卡片，旧卡片上注明已继续。

- Codex 的重置时间优先用同一进程查到的额度窗口（只读，绝不消耗重置次数），查不到再从报错文案里解析。
- agent 没说什么时候重置时，30 分钟后再试。同一个任务最多自动续跑 6 次。
- 续跑以原发起人的身份进行，到点时会重新检查他的访问权限。
- 待续跑的任务记在 profile 目录的 `auto-resume.json`，bridge 重启不丢。`/status` 能看到续跑时间；发起人、管理员或 `access.stoppers` 里的人发 `/stop` 可以取消。

### 多个订阅账户：额度用尽自动切换（Claude）

Claude profile 可以挂多个订阅账户。当前账户到了切换线或额度用完时，正在跑的任务换到下一个账户、续接同一个会话接着做；主账户额度重置后，新任务自动回到主账户。

- **账户**：`default` 是本机 claude CLI 自己的登录；备用账户是 `claude setup-token` 生成的长期令牌，运行时以 `CLAUDE_CODE_OAUTH_TOKEN` 注入该次 claude 进程。只有凭据不同，配置目录、会话转录、设置、技能都还是 `~/.claude` 那一份，所以 `--resume` 能跨账户续接。
- **添加与管理**：先在终端执行 `claude setup-token`，在浏览器里用**备用账户**登录拿到令牌，再执行：

  ```bash
  lark-channel-bridge claude-account add <id> --label <名字> --profile claude   # 不回显地粘贴令牌，或用管道 + --token-stdin
  lark-channel-bridge claude-account list --profile claude
  lark-channel-bridge claude-account set <id> [--label <名字>] [--five-hour <百分比>] [--weekly <百分比>]   # 0 表示跟默认
  lark-channel-bridge claude-account lines --five-hour 98 --weekly 90   # 默认切换线
  lark-channel-bridge claude-account order <id> <id> …   # 调顺序，第一个是主账户
  lark-channel-bridge claude-account switch [id]          # 同 /accounts switch
  lark-channel-bridge claude-account remove <id> --profile claude
  ```

  `add` 先用 haiku 发一条极短的请求验证令牌（`--no-verify` 跳过）。令牌加密存在 profile 的 keystore，清单在 `claude-accounts.json`（顺序即优先级）。运行中的 bridge 每次开跑前按文件修改时间重读，**增删账户不用重启**。
- **怎么选账户**：每个账户在 5 小时窗口和本周窗口各有一条切换线（账户自己设的优先，否则用默认，默认都是 98%）。先按顺序用还没到线的账户；都到线后再从主账户开始按顺序把每个账户用到被拒；全部耗尽才暂停，在最早恢复的账户重置时自动续跑（见上一节）。
- **跑到一半时**：被拒（额度用尽）就换下一个可用账户、`--resume` 同一会话继续。Claude 每条消息只在第一次请求后报一次用量，若这次已超线、且还有没到线的账户，就在下一个没有工具、子 agent、后台任务在跑的间隙换过去；单条消息跑得很长时可能略微超线。换过去后新账户要把整段对话重读一遍（缓存不跨账户），这部分算新账户的。`/stop` 停掉的和后台任务的续跑轮不换号。
- **登录失效**（令牌被吊销或过期，Claude 报 `Failed to authenticate`）：这次运行换下一个可用账户、`--resume` 同一会话重来，失效的账户 6 小时内不再选它；用它跑通一次、或者改了账户清单（`claude-account add` 换新令牌、`order` / `switch` 调顺序）就立即恢复，bridge 重启后也会再试一次。没有别的账户可换时，这次运行按失败结束（定时任务记为失败），卡片写明是哪个账户、怎么修。`/accounts` 里这个账户标「🔑 登录失效」。
- **展示**：回复卡的 `Sponsor:` 是实际付费的账户；中途切换时正文里插一行说明原因（如「5 小时窗口用量到了 80% 的切换线」）。管理员发 `/accounts` 看账户表，`/accounts switch` 手动切换。
- **自动整理的额度门槛**取余量最大的账户：只要还有账户有余量，就不算额度紧张。

只有一个账户（没有 `claude-accounts.json`）时不会换号，额度用完照旧暂停、自动续跑；`/accounts` 仍能看到这个账户最近一次报告的用量。

### 任务台账：长任务中断后自动继续

预计超过 30 分钟、或要拆子任务的大任务，agent 开始前会先在 `~/.lark-channel/tasks/<任务名>.md` 建一份任务台账（目标、里程碑、每步状态和产出、下一步），并在回复里单独一行写出 `📒 任务台账：<路径>`。

只有 **bot 主人本人发起**的任务：如果中途被意外中断（进程被杀、bridge 重启或崩溃），bridge 会在 30 秒后让 agent 读台账和 `git log`，从「下一步」接着做，不重做已完成的部分；同一个任务最多自动接 3 次。主动 `/stop` 的任务不会续跑。其他人发起的任务中断后不会自动继续。

**网络断开**另有一套：任务因为连不上模型服务（如 `API Error: Connection dropped (ECONNRESET)`）中断时，不论谁发起的，bridge 都会在会话里说一句「断点已记下」，之后每分钟检查一次模型 API 通不通，通了就在原消息下新开一张卡片接着做（有台账按台账继续）。最多等 6 小时；同一个任务连续续跑 3 次还断就不再自动接；`/stop` 可以取消。定时任务不走这条，下次按时再跑。

- 台账行不用每轮都写：同一会话里报过一次，后面的轮次（包括会话智能压缩后开的新会话）被打断时也按这份台账续跑。bridge 把每个会话最近报过的台账记在 profile 目录的 `scope-ledgers.json`；一次都没报过的，再去 `dreamTuning.taskList` 梦境名单里找登记在这个会话的台账。
- 只沿用还在进行的台账：文件存在、3 天内改过、没写「提炼要点」、里程碑没有全部打勾。

### 开场任务收件箱：新开的话题不用等回复就开跑

skill 新开一个话题、想让 bot 直接开始做时，把任务写成一个 JSON 文件放进 `~/.lark-channel/profiles/<profile>/kickoffs/`（先写 `<名字>.tmp` 再改名成 `<名字>.json`）：

```json
{ "chatId": "oc_…", "chatType": "group", "threadId": "omt_…",
  "senderId": "ou_…", "originMessageId": "om_…", "prompt": "…" }
```

bridge 每 3 秒取走一份：重新校验 `senderId` 的权限，当作他在这个会话里发了这条 prompt，回复挂在 `originMessageId` 下，和普通消息一样排队。文件取走即删，失败不重试。其他人发起的 Claude 任务碰不到 bridge 目录，写不进来。

## lark-cli 身份策略

每个 profile 都使用当前 profile 的 lark-cli 目录：`~/.lark-channel/profiles/<profile>/lark-cli`。agent 子进程会收到指向这个目录的 `LARKSUITE_CLI_CONFIG_DIR`，所以一个 profile 里的个人授权不会共享给另一个 profile。

默认策略是 `bot-only`：lark-cli 使用应用 / bot 身份，不访问个人资源。当用户为了日历、邮箱、云盘等个人资源完成授权后，当前 profile 可以切到 `user-default`，保留应用身份，同时允许已授权的用户身份。owner/admin 可以在 `/config` 查看或切换这个策略；`/status` 会用 `lark-cli: app` 或 `lark-cli: user-ready` 展示当前摘要。

### 发消息自动去重

agent 子进程的 PATH 最前面是 bridge 自带的 `lark-cli` 包装（`bin/lark-cli-shim/`），agent 的 shell 和它跑的 skill 脚本调用 `lark-cli` 都先经过它。`im +messages-send` / `im +messages-reply` 没带 `--idempotency-key`、`im messages create` / `reply` 的 `--data` 里没有 `uuid` 时，包装按「发送对象 + 消息类型 + 内容（本地文件按内容）+ 身份 + profile」补一个 key 再交给真正的 lark-cli。飞书 1 小时内同一个 key 只发一条，重复调用返回原消息，所以 agent 为了看输出、或没拿到结果而重跑同一条发送命令，不会发出第二条；重跑时 stderr 会提示已经发过。

- 只改发消息，其他 lark-cli 命令原样转交；输出格式类参数（`--format`、`--jq`、`--json`、`--dry-run`）不影响 key。
- 确实要在 1 小时内把同样内容再发一次：自己带一个不同的 `--idempotency-key`，包装不改已带 key 的命令。
- 宿主环境设 `LARK_CHANNEL_SEND_DEDUP=0` 可整体关闭（包装原样转交）。

### claude.ai Artifact 按需加载

Claude 任务默认不加载 claude.ai 的 Artifact 工具（发布、读取 claude.ai 页面）和 claude.ai 账号自带的连接器：它们的说明占开场工具说明的一半以上，中途还会整段重发，却很少用到。本机配置的 MCP 服务（如 Jira）不受影响。

- 消息、引用或群聊上下文里有 `claude.ai/artifact/…` 或 `claude.ai/code/artifact/…` 链接时，这一轮自动加载，可以直接读那个页面。要发布新页面，在消息里写上 `claude.ai/artifact` 即可。
- 任务运行中途补充的链接不会让已启动的进程加载它，等这一轮结束再发一次。
- 宿主环境里设的值优先：`CLAUDE_CODE_ARTIFACT=1` 每轮都加载 Artifact 工具，`0` 始终不加载；`ENABLE_CLAUDEAI_MCP_SERVERS` 同理控制账号连接器。

## 工作目录

每个 profile 都可以有一个默认工作目录：`workspaces.default`。新建 profile 时可以传 `--workspace <path>` 作为初始目录；没传时 bridge 会创建一个 profile 托管的默认工作目录。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `workspaces` 字段。

```json
{
  "workspaces": {
    "default": "/Users/me/.lark-channel-workspaces/claude/default"
  }
}
```

bridge 会检查所选目录存在、是目录，并且不是 `/`、Home 根、系统目录或临时目录根这类范围过大的位置。工作目录只是 agent run 的当前目录，不是文件系统 sandbox；agent 实际能访问哪些文件仍取决于本机 agent 进程及其权限模式。

## 权限模式

推荐给用户配置的是 `permissions.defaultAccess` 和 `permissions.maxAccess`。新 profile 默认两项都是 `full`，以保持 bridge 的本地工具、授权流程、文件写入等能力完整可用。如需收紧权限，可以改成 `workspace` 或 `read-only`；收紧后本地工具执行、登录 / 授权流程、文件写入等能力可能受限。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `permissions` 字段。

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

模式映射：

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

旧版 `sandbox` 字段仍可读取。bridge 保存 profile 后，会把该设置迁移为 canonical `permissions`。

## 数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-channel/config.json` | root config，包含 profiles 和 active profile |
| `~/.lark-channel/active-profile` | 最近选择的 profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | 会话状态 |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | agent-aware 会话索引 |
| `~/.lark-channel/profiles/<profile>/knowledge/` | 记忆与 skills（可作为 git 仓库同步） |
| `~/.lark-channel/profiles/<profile>/worklists/` | 每个会话的在办清单（`<chatId>.json`） |
| `~/.lark-channel/profiles/<profile>/skill-libraries/` | 共享 skill 库的只读镜像（`/skills lib`） |
| `~/.lark-channel/profiles/<profile>/knowledge-libraries/` | 订阅的知识库的只读镜像，以及写入窗口期间的工作副本（`/knowledge lib`） |
| `~/.lark-channel/profiles/<profile>/jobs.json` | 定时任务（`/cron`） |
| `~/.lark-channel/profiles/<profile>/kickoffs/` | 开场任务收件箱，取走即删 |
| `~/.lark-channel/profiles/<profile>/code-snippets.json` | 卡片「复制代码」按钮背后的代码（最多 500 条） |
| `~/.lark-channel/profiles/<profile>/claude-accounts.json` | Claude 订阅账户清单与切换线（`claude-account`）；`claude-accounts-state.json` 是各账户最近一次报告的用量 |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | 当前和命名工作空间绑定 |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | profile 本地加密 secret |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | 当前 profile 的 lark-cli 目录 |
| `~/.lark-channel/profiles/<profile>/media/` | 附件缓存 |
| `~/.lark-channel/profiles/<profile>/logs/` | 结构化运行日志 |
| `~/.lark-channel/registry/processes.json` | 本机进程注册表 |
| `~/.lark-channel/registry/locks/` | profile lock 和 app lock |

设置 `LARK_CHANNEL_HOME=/path/to/state` 可以迁移整棵本地状态目录。`LARK_CHANNEL_LOG_DAYS` 可以调整日志保留天数。

## 访问控制

**聊天访问默认是私有的：开箱即用时，只有"你"能在私聊和群聊里用这个 bot。** 这里的"你" = 创建 / 拥有这个飞书应用的人（也就是扫码把 bot 建起来的那位）。bot 会自动从飞书查出谁是应用 owner，所以**一个人用聊天入口完全不用配置**——你私聊它、在任意群里 @它都正常工作，其他人的聊天消息会被静默忽略（bot 不会回"你没权限"，免得暴露自己的存在）。云文档评论按文档权限生效，见下文。

想让别的同事或某些群也能用，就把他们加进下面三类名单：

| 名单 | 控制谁 | 加入 | 移除 |
|------|--------|------|------|
| **允许私聊的用户** | 谁可以私聊 bot | `/invite user @某人` | `/remove user @某人` |
| **响应的群** | bot 在哪些群里响应（默认**群内所有人**，除非设了专属名单——见下文） | `/invite group`（当前群）/ `/invite all group`（bot 所在的全部群） | `/remove group`（当前群）/ `/remove group <群 ID>`（指定群，私聊可用，适合 bot 已被移出的群） |
| **管理员** | 谁能改设置、并能在任意群用 bot | `/invite admin @某人` | `/remove admin @某人` |

> `/invite`、`/remove` 这些命令只有**你（创建者）和管理员**能发。命令里 @ 的是**对方**（不是 @ bot），bot 会自动把 @ 解析成对应的人，你不用手动去找 ID。

### 只对群内部分人开放

`/invite group` 是把群开放给里面所有人。如果想开放这个群、但只对指定的几个人生效，用群专属名单：

```bash
/invite group restricted @Alice @Bob   # 一步完成：加群 + 设定专属名单
/invite member @Carol                  # 给已经是"仅名单"模式的群追加一个人
/remove member @Alice                  # 只移除这一个人
```

`/invite group restricted` 是原子操作——这个群只会处在"还没加"或"已加且已经限定到这些人"两种状态之一，中间不存在"先对所有人开放、名单还在加"这种过渡态；甚至可以不带任何 @ 直接执行，把群锁定成只有 admin/owner 能用，之后再用 `/invite member` 陆续加人。一个群只要有过专属名单（哪怕当前是空的），单独发 `/invite group` 不会让它重新对所有人开放——想恢复全员开放，得先 `/remove group` 再用普通的 `/invite group` 重新加。`/remove group` 也会顺带清掉这个群的专属名单。

### 两种"畅通无阻"的身份

- **你（创建者）**：不受任何名单限制——私聊、任意群、所有命令都能用，而且**永远锁不死自己**：哪怕名单配乱了，回到 bot 私聊发 `/config` 总能进来。在飞书后台把应用 owner 转给别人后，bot 也会自动跟着切换。
- **管理员**：能私聊、能用 `/config` 等管理命令，而且**不受"响应的群"名单限制**——无论群在不在名单里，bot 都会回他们。适合给一起维护 bot 的同事。

### 几种常见配置

- **只给自己用** → 什么都不用做，默认就是。
- **让某个同事能私聊 bot** → `/invite user @他`
- **让某个工作群里所有人都能用** → 在那个群里发 `/invite group`
- **让某个工作群开放、但只给里面几个人用** → 在那个群里发 `/invite group restricted @某人 @另一个人`
- **第一次配，想把 bot 已经在的群一次性全开放** → 发 `/invite all group` 一键拉取 bot 所在的全部群加入名单，之后再用 `/remove group` 删掉不想要的
- **再拉个人一起当管理员** → `/invite admin @他`

### 还需要知道的

- 改完**下一条消息**就生效，不用重启。
- **群里默认要先 @bot 才会回**（私聊不用 @）。这是另一个独立开关（`/config` →"群里需要 @ bot"），和上面的名单是两回事。
- 陌生人发消息一律静默丢弃，不会有任何回复。唯一的例外：有人在一个还没开放的群里 @bot，bot 会回一句友好提示，告诉他可以让管理员发 `/invite group` 开放这个群。
- 云文档评论按文档权限生效：能在支持的文档里评论并 @bot 的人可以触发回复。

### 非管理员的操作审批（默认关闭）

默认不审批：谁驱动的任务都按 profile 的权限直接运行。在 profile 配置里开启 `approvals.enabled` 后，除 bot 主人和管理员以外的人驱动的任务（私聊、群里 @bot、云文档评论；合并处理的一批消息里只要有非管理员的消息就算）：

- agent 可以随意读文件、搜索、查网页；**运行命令、写文件、调用外部工具（MCP）**之前，会把审批卡片发到 bot 主人和每位管理员的私聊，带「允许 / 本轮都允许 / 拒绝」。发起人那边会看到「等待管理员审批」，可以自己取消。
- 只有管理员能点「允许」；**5 分钟**无人处理按拒绝处理，agent 会被告知这一步没获批准。
- 每次审批结果和执行过的命令 / 改动的文件都按人记入审计日志（不开审批时命令和文件改动也照记）（profile 目录下 `audit.jsonl`，保留 90 天），管理员私聊发 `/audit [N]` 查看最近的记录。
- Claude Code 通过工具调用前的 hook 拦截；Codex 通过 app-server 自带的审批请求（沙箱只读、`approvalPolicy: untrusted`）。退回 `codex exec` 的 Codex profile 没有审批通道，非管理员的任务只读运行。

开关也可以在飞书里发 `/config`，在「运行与权限」的「非管理员操作审批」里切换，提交后立即生效。免审批清单只能改配置文件，在 profile 的 `approvals` 段（改完重启该 profile 生效）：

```json
"approvals": {
  "enabled": true,
  "allowCommands": ["python3 ~/.claude/skills/remote-tcpdump/scripts/tcpdump_client.py"],
  "allowTools": ["mcp__tdengine-*__query"]
}
```

- `enabled`：`true` 开启审批；不写或 `false` 为关闭（默认），非管理员的任务和管理员一样的权限，不弹审批卡。
- `allowCommands`：免审批的命令，按开头的几个词匹配（`~`、`$HOME` 会展开，词要整个对上），上例覆盖这个抓包脚本的所有子命令。`&&` / `|` 连起来的每一段都要么在清单里、要么本身只读；带 `;`、重定向、命令替换的照样要审批；经变量（`$C`）调用的脚本匹配不上。
- `allowTools`：免审批的工具名，`*` 匹配任意字符。写 `Bash` 等于放开所有命令，慎用。
- 免审批放行的操作同样记审计，`/audit` 里显示为「免审批清单」。

### 非主人发起的任务：工具层限制（始终开启）

改动 bridge 和 agent 自身只接受 bot 主人本人的请求。一批消息里只要有一条不是主人本人发的（包括其他 bot 转交、引用或转述主人的话），这一轮就按访客任务运行，在工具层面拦截（Claude Code 与 Codex 都是；与上面的审批同时生效，审批放行的操作照样拦）：

- **不能改**：bridge 源码、`~/.lark-channel`（配置、密钥、日志都读不到，用户发来的附件除外）、`~/.claude` 下的 CLAUDE.md / settings / skills / agents / 记忆、`~/.local/bin`、`~/Library/LaunchAgents`；也不能运行启停 bridge 或 `launchctl` 的命令。claude.ai artifact 只能读别人分享的链接，不能以主人的账户发布、列出或管理（发布会把本机文件传上去）。
- **只能看主人开放的目录**：主目录下只能读写 `guestRoots`、当前工作目录、skill（含 Codex 的 `~/.agents/skills`、`~/.codex/skills`，只读）和附件；`guestReadOnlyRoots` 只读（可以读文件、搜索、用只读 git 查历史）。主目录以外（系统目录、`/tmp`）不受限。
- **长期记忆**：agent 的记忆目录（Claude 的 `~/.claude/projects/<项目>/memory/`）所有任务都能读，只有管理员发起的任务能写。装了大脑仓库（`~/.brain` 指向仓库）时，仓库 `brain.toml` 里 `[memory]` 的 `dir`（记忆）和 `lessons`（案例）两个目录按同样规矩开放，`~/.brain/...` 和真实路径两种写法都认，仓库其余部分照旧不能改。
- **任务台账和认人（仅管理员，只读）**：管理员发起的任务能读台账文件 `~/.lark-channel/tasks/*.md`、用 `ls` 列这个目录，不能改；里面的子目录和其他文件（任务附件、原始素材）不开放；装了大脑仓库时还能直接运行 `~/.brain/bin/brain members [--who <open_id 或名字>]` 认人，这个脚本的其他子命令和选项不开放。普通访客两样都不行。
- `/resume` 只列本会话用过的历史会话，管理员发 `/resume all` 看全部；非管理员发 `/status` 只看到当前任务进度和待续跑时间。

开放范围在 profile 的 `access` 段配置（`~` 可用，改完重启该 profile 生效）：

```json
"access": {
  "guestRoots": ["~/workspace/shared-project"],
  "guestReadOnlyRoots": ["~/workspace/reference-repo"],
  "guestDeniedTools": ["mcp__github", "mcp__jira__jira_create_issue"],
  "guestDeniedCommands": ["^\\s*gh\\b", "git\\s+push"],
  "guestToolGrants": { "ou_xxxxxxxx": ["mcp__jira__jira_create_issue"] }
}
```

- `guestDeniedTools`：访客任务额外禁用的 Claude 权限规则（整个 MCP server 或单个工具），只对 Claude 生效。
- `guestDeniedCommands`：访客任务拒绝的命令正则。
- `guestToolGrants`：按人放开上面两项里的条目（命令写原样的正则字符串）；一批消息里每个人都有这一项才放开，有 bot 参与则不放开。

这是字符串匹配，不是沙箱：拦得住常规写法，agent 的系统提示里也写明了同样的规则。需要内核级边界时打开下面的 OS 沙箱。

#### 访客任务的 OS 沙箱与凭据工具代理（`access.guestSandbox`，Claude）

打开后，访客的 Claude 任务在 Claude Code 自带的 OS 沙箱（macOS Seatbelt）里跑 shell 命令：主目录整体不可读，只放开 `guestRoots`、`guestReadOnlyRoots`、工作目录、skill 与技能库、附件、卡片模板和本工作目录的记忆；嵌套在里面的 bridge 源码、`guestDeniedTools` 里 `Read(//路径/**)` 写的凭据目录再次关上。写入只允许工作目录、`guestRoots`、`/tmp`（管理员任务另加记忆目录）。通配符、`grep -r`、解释器脚本、`find -delete` 这类文本匹配管不到的写法，由内核拦下；hook 对 shell 只保留命令规则（启停 bridge、`guestDeniedCommands`），文件工具（Read/Edit/Write…）仍由 hook 管。

沙箱里读不到凭据，所以要用凭据的工具改由 bridge 在沙箱外代为运行（工具代理）：命令前加 `bt`，例如 `bt efk-query logs …`、`bt python3 <脚本> …`；工具名也直接在沙箱的 PATH 上（`lark-cli …` 自动走代理）。代理核对这一轮的角色（访客 / 管理员，带签名，任务改不了），只运行登记过的脚本，按 `secretFiles` 把输出里出现的凭据值打码，每次调用记审计（`/audit` 里工具名为 `bt`）。

```json
"access": {
  "guestSandbox": {
    "enabled": true,
    "allowRead": ["~/.pyenv"],
    "tools": [
      {
        "name": "prod_mysql",
        "interpreter": "python3",
        "command": "~/.lark-channel/profiles/claude/skill-libraries/lark-bot-skills/skills/prod-mysql-query/scripts/prod_mysql.py",
        "secretFiles": ["~/workspace/.secrets/cloudbeaver.cred"],
        "deniedArgs": ["^--owner$", "^--unmask$"],
        "adminOnly": true
      }
    ]
  }
}
```

- `chats`：只在这些群 / 私聊（chat_id）启用，用于先在内测群试；不写就是所有会话。
- `tools[].command`：脚本或可执行文件；写成数组时，后面几项是同一脚本的其他副本，`bt <路径>` 按真实路径匹配。
- `adminOnly`：只给管理员任务；`deniedArgs`：任一参数匹配这些正则就拒绝；`timeoutSec` 默认 600。
- 工具在沙箱外以主人身份运行，只登记审过、参数不能拿来执行任意命令或写任意路径的脚本。
- 沙箱里内网 IP 直连不通（外网放开），访问内网服务的工具都要登记成代理工具。Codex 任务暂不支持，仍用上面的 hook。

工具也可以写在大脑仓库（profile 的知识库）根目录的 `tools.yaml` 里，装了同一份大脑的机器都有同一套 `bt` 工具。字段和上面 `tools` 一样，另可加 `runOn`（写法同 `jobs.yaml`，不写就是所有 bot）；`command` 写相对路径时指仓库里的脚本。仓库只有主人能改，所以里面的工具照写照用，和 profile 配置里同名的工具以仓库为准；只在本机有的工具继续写在 profile 配置里。改完同步后下一次调用就生效，不用重启。沙箱开不开（`enabled`、`chats`）仍在 profile 配置里，凭据文件只写本机路径，不进仓库。写错的条目跳过并记日志。

```yaml
tools:
  - name: prod_mysql
    interpreter: python3
    command: ~/.lark-channel/profiles/claude/skill-libraries/lark-bot-skills/skills/prod-mysql-query/scripts/prod_mysql.py
    secretFiles: [~/workspace/.secrets/cloudbeaver.cred]
    deniedArgs: ["^--owner$", "^--unmask$"]
    adminOnly: true
  - name: write-ledger
    command: bin/write-ledger      # 仓库里的脚本
    runOn: [CC]
```

Codex 经它的 PreToolUse hook 拦截 shell、`apply_patch` 和看图（`bin/codex-hook.mjs`，与 Claude 共用同一套判断）：

- 第一次用时，bridge 在 Codex 配置目录（默认 `~/.codex`）的 `config.toml` 里登记信任这个 hook（`hooks.state`；Codex 只跑受信任的 hook）；登记不上的访客任务改走 `codex exec`，不会不设防地跑。
- 访客任务不开交互终端（`write_stdin` 的输入不经过 hook）。
- 代码模式（模型在 JS 单元里调 `tools.exec_command`）的命令一律固定在会话工作目录里执行，不认它自己指定的目录。
- 被拦的调用照样出现在卡片和 `/audit 拦截` 里（`codex exec` 兜底时卡片上看不到）。
- MCP 工具不经过这个 hook；`guestDeniedTools` 在 Codex 上不生效，需要禁 MCP 就别给 Codex profile 配那个 server。

#### 发起人身份与 skill 分级（`LARK_REQUESTER_*`、`access.skillAccess`）

skill 脚本要判断「谁在用」时，不要让 agent 在命令行里自报（`--requester`、`--owner` 都是 agent 自己写的，访客能冒充主人）。bridge 每一轮把真实发起人放进 agent 进程的环境变量：

| 变量 | 内容 |
|---|---|
| `LARK_REQUESTER_ROLE` | `owner`（整批消息都是主人）/ `admin`（都是管理员）/ `guest`（其他，含 bot） |
| `LARK_REQUESTER_ID` | 发起人 open_id，多人时逗号分隔 |
| `LARK_REQUESTER_CHAT` | 会话 chat_id |

定时任务按创建人算。访客任务的 shell 命令改写或清掉这些变量（以及 `LARK_CHANNEL`）会被拦下；开了 `access.guestSandbox` 的会话里，工具代理按签过名的调用身份重新设置这几个变量，并拒绝 `--owner` 和不是本轮发起人的 `--requester`；参数里的路径（含 `--opt=路径`、`@文件`、相对路径，符号链接按真实位置算）和工作目录也要落在这一轮沙箱能访问的范围内，凭据目录除外。脚本的写法：在 bridge 里（有 `LARK_CHANNEL`）只认这几个变量，缺失就报错；只有本机终端运行时才认命令行参数。

skill 在注入的列表里给谁看，由 `SKILL.md` frontmatter 的 `access: owner | admin | guest` 决定（不写等于 `guest`）：主人看全部，管理员看 `admin` 和 `guest`，其他人只看 `guest`。改不了 frontmatter 的第三方 skill 用配置覆盖：

```json
"access": { "skillAccess": { "cilab-jira": "admin" } }
```

列表过滤只是不提示，真正的拦截在脚本（看 `LARK_REQUESTER_ROLE`）和工具代理（`adminOnly`）里。

#### 按群开放 skill（`access.chatGrants`）

某个 skill 只想在一个群里对所有人开放（比如管理员 skill 交给某个协作群直接用），按 chat_id 配：

```json
"access": {
  "chatGrants": {
    "oc_xxxxxxxx": {
      "skills": ["ems-firmware-kb"],
      "readOnlyRoots": ["~/.brain/firmware", "~/.local/share/firmware-kb"]
    }
  }
}
```

- `skills`：在这个群里，这些 skill 不论 `access:` 是哪一级都出现在所有人的 skill 列表里；本轮的 `LARK_REQUESTER_SKILLS` 带上它们（逗号分隔，经工具代理运行时同样带上并签名）。脚本据此放行：角色是 `guest` 但自己的名字在 `LARK_REQUESTER_SKILLS` 里，就按开放处理。别的群不受影响。
- `readOnlyRoots`：这个群的访客任务另外能读的目录（同 `guestReadOnlyRoots`，只读不写），给 skill 需要查看的缓存、知识库用。
- 这个变量和其他 `LARK_REQUESTER_*` 一样，访客命令改写会被拦下。

### 受限群（`access.restrictedChats`）

按 chat_id 指定的群里，**每一次运行（包括主人自己）**都再加一层守卫：只做数据和文档处理，不碰集群、云、各环境的配置和数据，也不扫描、介绍项目代码。

```json
"access": {
  "restrictedChats": {
    "oc_xxxxxxxx": {
      "deniedCommands": ["(^|[\\s;|&(/])(kubectl|helm)(\\s|$)", "net-debug"],
      "deniedPaths": ["~/.kube"],
      "deniedTools": ["mcp__jira", "WebFetch"],
      "workspace": "~/.lark-channel-workspaces/restricted",
      "refusal": "这是一个危险操作，暂时不支持"
    }
  }
}
```

- `deniedCommands`：拒绝的命令正则；同样用来检查写进文件的内容和文件路径，脚本里夹带也拦。
- `deniedPaths`：既不能读也不能改的路径，shell 和文件工具都拦。
- `deniedTools`：额外禁用的 Claude 权限规则，叠加在访客限制之上。
- `workspace`：这个群固定的工作目录，优先于 `/cd` 和默认目录。
- `refusal`：被拦时唯一的回复，默认「这是一个危险操作，暂时不支持」；agent 不解释原因、不提规则。

访客在受限群里两层限制同时生效。Codex 同样拦截，`deniedTools` 除外（见上）。

### 过载保护：额度紧张时不回其他 bot（默认关闭）

列出的群里，额度紧张时**只由 bot 发来的提问**不再回答，改回一张红色「算力过载」卡，不起模型，把剩下的额度留给人。批次里只要有真人的消息就照常回答；私聊不受影响。只能在配置文件里开：

```json
"preferences": {
  "botOverload": {
    "chats": ["*"],
    "weekPercent": 80, "weekGraceHours": 6,
    "sessionPercent": 80, "sessionGraceHours": 1,
    "cooldownMinutes": 10,
    "exceptChats": ["oc_xxxxxxxx"],
    "exceptBots": ["cli_xxxxxxxx", "ou_xxxxxxxx"],
    "botOwners": [{ "name": "某 bot", "ids": ["cli_xxxxxxxx", "ou_xxxxxxxx"], "owner": "ou_主人", "ownerName": "主人" }]
  }
}
```

- `chats`：生效的群（`oc_…`），`"*"` 为所有群和话题群；为空即关闭。
- 何时算紧张：本周窗口已用超过 `weekPercent` 且离重置还有 `weekGraceHours` 以上，或 5 小时窗口超过 `sessionPercent` 且离重置还有 `sessionGraceHours` 以上。快重置时剩下的额度反正要作废，照常回答。额度每 5 分钟读一次（多账户时取余量最大的账户）；读不到一律放行。
- 卡片开头 @ 提问 bot 的主人（查 `botOwners` 映射表，按 bot 的 open_id 或 app id 匹配），再跟一个纯文字的「@ALL」——不是真的 @所有人，不打扰全群，也不会唤醒群里的 bot；**绝不 @ 任何 bot**。同一个群 `cooldownMinutes` 内只发一张，其余静默不回。
- 白名单：`exceptChats` 里的群不拦；`exceptBots` 里的 bot 发来的消息照常回答。

### 终止任务权限

`/stop` 和进度卡「终止」按钮只有当前任务的发起人、bot 主人、管理员和 `access.stoppers` 白名单里的人能用。按钮会先要求确认；无权的人点了不会让按钮失效。后台任务沿用最后一轮的发起人。用 `/stop <scope>` 停止其他会话的任务仅限管理员。

Claude 任务终止时会一起结束它的子进程，宽限期后强制清理残留进程；主动终止显示「已中断」。

### 会话智能压缩（默认关闭）

bridge 默认一直续用同一个会话。会话越聊越长，每一轮（以及每一次工具调用）都要把整段上下文重读一遍；空闲超过 1 小时缓存过期后，再说话还要按写缓存的价格把整段上下文重写一次。在飞书里发 `/config`，打开「运行与权限」里的「会话智能压缩」（提交后立即生效），也可在 Web 控制台的「配置 → 回复与运行」中打开同名开关并保存。bridge 会：

- **空闲后自动开新会话**：新消息到来时，如果上次对话已经过去 1 小时以上且上下文超过 15 万 token，或者已经过去 8 小时以上，就不再续用旧会话，直接开新会话。
- **agent 判断事情做完时收尾**：agent 在最终回复末尾写 `[[NEW_SESSION: 一句话摘要]]`，bridge 把这个标记从回复里去掉，下一条消息从新会话开始。这个收尾请求存在 profile 目录的 `pending-rotations.json`，中间重启 bridge 也不会丢；如果下一条消息前已经 `/new`、`/resume` 或 `/cd` 换了会话，请求作废。
- **长会话提前压缩**（Claude Code / Codex）：默认设置 30 万 token；Claude Code 使用压缩窗口，Codex 的 app-server 和 exec 都使用原生自动压缩阈值。实际压缩时机仍受模型上下文上限约束。关闭开关会恢复 CLI 原生默认策略。

旧会话不会丢：照常归档，`/resume` 可以找回。新会话的第一轮会带上一段交接说明（上一段会话的摘要或最后一个问题），回复卡底部也会提示「已自动开启新会话」。会话还有后台任务在跑、或者用户用引用回复指着之前的消息时，不会切换。

阈值可以在配置文件里调（profile 的 `preferences`，改完重启该 profile 生效）：

```json
"smartSessionTuning": {
  "idleMinutes": 60,
  "minContextTokens": 150000,
  "hardIdleMinutes": 480,
  "compactWindowTokens": 300000
}
```

### 强制话题回复（默认关闭）

在 `/config` 或 Web 控制台「回复与运行」开启后，群聊和私聊的新请求会先创建话题，再在其中处理；已有话题继续沿用。创建时会发送一条「已收到，请在此话题中继续。」消息，供 bridge 确定话题和关联会话。如果无法取得话题 ID，bridge 不会执行该请求，并在消息中提示重试。由 agent 直接通过外部工具发送的消息不经过此路由。

也可设置 profile 的 `preferences.forceReplyInThread: true`；手动修改配置文件后需重启该 profile。

### 话题会话保留（默认 3 个月）

bridge 在启动时和之后每小时检查一次话题会话。默认按宿主机本地日历，从最近活动起保留 3 个自然月（例如 1 月 31 日加 1 个月是 2 月 28/29 日）。每次成功接收的新一轮都会刷新活动时间，包括复用常驻进程的后续消息。正在运行、等待并发名额、消息排队、保留进程和等待自动续跑的话题都会保留。

到期只清理这个话题由 bridge 管理的续聊状态：会话 store、catalog 条目、待处理的智能压缩轮换、群聊上下文游标和相关内存缓存。话题绑定的工作目录和 `/timeout` 覆盖会保留；飞书消息、Claude/Codex 原始会话历史、排队任务、知识库和梦境记录都不会删除。

可在 `/config` 的「话题会话保留」或 Web 控制台「配置 → 回复与运行」中设置；在线 profile 保存后无需重启。也可直接改 profile 的 `preferences`，这种方式重启该 profile 后生效。值必须是正整数自然月，`0` 表示永不清理；非法值会被拒绝。

```json
{
  "topicSessionRetentionMonths": 3
}
```

### Worktree 自动清理（默认关闭）

在 `/config` 的「运行与权限」或 Web 控制台「配置 → 回复与运行」打开「Worktree 自动清理」，保存后生效。bridge 每小时检查一次，通过 `/worktree add` 创建并登记的 worktree 默认闲置 7 天后才参与清理；已有的、或 agent 在终端自行创建的 worktree 不会自动纳入。

只清理已合入仓库默认分支的 worktree（优先使用 `origin/HEAD` 指向的本地分支，否则使用 `main` / `master`）。主工作区、锁定或分离 HEAD 的 worktree、切换过分支的目录，以及有改动、未跟踪或忽略文件的目录都会保留。其他 profile 的当前/命名工作区、默认目录和定时任务目录也受保护；有任务或保留进程时延后检查。不会强制删除。

清理 worktree 后，只删除 bridge 新建的分支；借用的已有分支保留。删除分支时校验提交号，期间有新提交则保留分支。清理记录写入 bridge 日志，不删除远端分支。可在 profile 的 `preferences` 设置闲置天数（1–365，默认 7）：

```json
{
  "autoWorktreeCleanup": true,
  "worktreeCleanupIdleDays": 7
}
```

依赖目录、构建产物等即使被 `.gitignore` 忽略，也会阻止自动清理；需要先自行移除。关闭开关会停止后续清理，已删除的 worktree 不会自动恢复。

### 高级：直接改配置文件

不想在飞书里点的话，`/invite`、`/config` 背后写的是 `~/.lark-channel/config.json` 中对应 profile 的 `access` 字段。空白名单表示这个名单没人，不表示所有人都能用。下面只是 profile 里的字段片段，不要整段覆盖 `config.json`：

```json
{
  "schemaVersion": 2,
  "profiles": {
    "claude": {
      "agentKind": "claude",
      "access": {
        "allowedUsers": ["ou_xxxxxxxxxxxxx"],
        "allowedChats": ["oc_xxxxxxxxxxxxx"],
        "admins": ["ou_xxxxxxxxxxxxx"],
        "requireMentionInGroup": true
      }
    }
  }
}
```

`allowedUsers` / `admins` 填用户 `open_id`，`allowedChats` 填群 `chat_id`。手动找 ID 最简单的办法：让对方给 bot 发条消息（群里就 @ 它一下），然后看当前 profile 的日志：

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/<profile>/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

每行都带 `chatId`（群 / 私聊 ID）和 `senderId`（用户 `open_id`）。手改完后**重启 bridge**，或在允许的 admin 上下文里发 `/reconnect` 让它生效。日常调整还是 `/invite` / `/config` 更省事，直接改文件主要用于部署脚本预填。

## 云文档评论

云文档评论不再需要单独绑定工作目录或维护文档白名单。支持的文档评论里 @bot 后，bridge 会在同一个评论线程里回复。评论运行复用文档级 session key；没有记录过文档 cwd 时回退到用户 home 目录。

## 常见问题

**bot 没反应 / agent 不回复**：通常是本机 `claude` 或 `codex` CLI 没登录，或者当前会话指向了不存在的工作目录。发 `/status` 看当前状态；`/new` 重开会话往往就好。

**agent 子进程假死（卡片停在最后一帧不动）**：支持 idle 探活。agent 一段时间没输出就会被 SIGTERM kill，卡片末尾会标出自动终止原因。默认关闭。开启方式：`/config` 设全局值（分钟），或 `/timeout 10` 只对当前会话生效；`/timeout off` 关掉当前会话的探活；`/timeout default` 清掉会话覆盖，回退到全局设置。

**图片发过去 agent 说看不到**：升级到最新版，0.1.0 之前的版本有文件名去重 bug。

## 测试与 CI

本地检查：

```bash
pnpm test
pnpm test:brain   # brain 工具的 Python 测试，需要 Python 3.11 以上
pnpm typecheck
pnpm build
```

`pnpm test` 包含 unit、integration 和 process-level adapter 测试。CI 在 macOS、Ubuntu 上执行 `pnpm install --frozen-lockfile`、`pnpm test`、`pnpm test:brain`、`pnpm typecheck` 和 `pnpm build`。

改代码的完整约定（worktree 迭代流程、门禁 `pnpm ci:local`、架构地图、新增 agent 的步骤）见仓库根目录的 `AGENTS.md`（Claude Code 经 `CLAUDE.md` 导入，Codex 直接读取，两者共用一份），操作步骤在 `docs/dev/`。

## 可选：遥测（Telemetry）

默认情况下 bridge **不上报任何数据**：没有指标、没有日志离开你的机器，也不引入任何遥测依赖。下面这个钩子在你主动开启前完全是空操作。

想接自己的监控时，用环境变量指向一个 default export（或导出 `createAdapter`）`AdapterFactory` 的模块：

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package lark-channel-bridge start
```

该模块会收到每一条 `log.*` 事件，以及错误 / 指标钩子，转发到任何你想要的地方。接口从包根导出：

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'lark-channel-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* 上报事件 */},
  recordError(err, ctx) {/* 上报异常 */},
  recordMetric(name, value, tags) {/* 上报指标 */},
  flush(timeoutMs) {/* 冲刷缓冲事件 */},
});
export default createAdapter;
```

模块不存在、工厂函数不合法、或者 adapter 抛错，都会降级为空操作——遥测永远不会阻止 bridge 启动，也不会打断日志。

## 许可

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="飞书反馈群二维码" width="360">

### 宿主机内存压力观测（macOS）

每个 bridge profile 每 30 秒记录一次系统内存压力余量、swap、磁盘可用空间和 RSS 最高的进程（仅进程名、PID、父 PID、RSS，不记录参数）。记录位于 profile 的 `logs/host-memory.jsonl`，达到 1 MiB 时轮转，保留一份上一文件；停止 bridge 即停止采样。采样反映整台宿主机，但并发控制只作用于当前 bridge 进程，无法限制其他 profile、容器或自行启动的构建。

默认仅记录并在连续三次压力余量不高于 15% 时写警告，连续三次达到 25% 后记录恢复。先观察采样并校准阈值；如要试用自动排队，可在 Web Config 或飞书 `/config` 打开「内存压力保护」。启用后高压只暂停当前 bridge 新任务，已有任务不终止；压力恢复后继续，连续三次采样失败则解除暂停。关闭开关后恢复仅观测模式；旧版环境变量 `LARK_CHANNEL_MEMORY_GATE` 不再控制此功能。排队任务仍受现有策略有效期限制，重启处理遵循原有队列规则。这些阈值为初始值，并不能保证避免系统内存耗尽。
