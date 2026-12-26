# 多机 Agent 协作开发 · 选型与落地

2026-12-21 ｜ Windows 主力机与 Android 共管，2–3 台 Windows / Linux 机器，优先私有网络。

**建议改成先试产品，再决定写什么。第一组试 Trizano、Ghostex，以现有 Paseo 为对照，第二组用 Orca 检查手机 Git 体验，用 Takt 单独验证卸载构建。** 前一轮只看六个候选，低估了现成方案。先保留已有 Paseo，选一个测试仓库做同题比对。暂不开发两套客户端，不让两款产品同时写同一会话。若手机必须直接做合并或当前已决定做闭源分发，优先评估 Paseo 插件、T3 Code 或 Orca 的扩展边界。

## 一次实际开发应当怎样完成

例子：一个订单项目增加取消功能。主力机 A 上你正在改结算页，有未提交的草稿。闲置 Windows B 跑客户端测试，常驻 Linux C 兼总控、API 开发和集成。两台时 B/C 合一，按资源串行跑重任务。没有 Linux 时先用 Windows 桌面内置服务测试关窗与注销，再决定常驻方式。

1. **建单。** 在 PC 或手机指定仓库、已推送的基准提交 S、验收命令、模型预算。A 上的未提交内容不会自己出现在其他机器。共享接口先提交到契约分支，或把契约作为带版本号的任务附件。
2. **分工。** C 上 Codex 在 task/42-api 改服务，B 上 OpenCode 在 task/42-client 写测试。各机有本地 clone，各自在 S 建 worktree。不要把正在写的目录放进双向同步盘。B 缺 S 时先 fetch 并验证提交，不许退回本机 HEAD。
3. **沟通。** C 发一条“接口 v2 已推，sha=X，新增 409，需回归”的有编号消息。B 确认收到，然后回传测试结果和 Y。需要第三台审查时由中心开同级任务，绕开子任务继续向外转派的一跳限制。聊天、已收件和已完成分别记录。
4. **交付。** 用专门的集成分支合成 X 与 Y，独立 Claude Code 只读审查，测试绑定组合提交 Z。手机查看差异、失败日志和风险，批准的对象是 Z + 目标分支当时的提交。任意一方变化就作废，重新跑受影响测试；合并与删除工作区都需要明确的人类决定。
5. **恢复。** 若手机锁屏或切网，执行不依赖手机。若 B 离线，标为“状态未知”，不自动克隆同一任务到 C。原机回来按 task_id、attempt_id、session、分支和实际提交核对。空闲机器可接新任务，运行中的会话不承诺无损热迁移。

把远程 API 的调用与本地 CPU 工作分开。多机最可能缩短编译、UI 自动化、测试矩阵、独立审查的等待，不会提高同一云账号的配额。强耦合重构、同文件密集编辑和尚未确定的接口先串行做。
## 选择矩阵：同一个动作，谁来完成

|项目|在这套工作流里的角色|已有证据|不能默认的能力|
|---|---|---|---|
|[Trizano v0.11.0](https://github.com/1molchuan/Trizano/releases/tag/v0.11.0)|第一试点，一台 Hub 多个 Node|发布资产有 Win x64 安装包、Windows/Linux 节点、Android APK。Android 12+。会话、通知批准、讨论、跨节点消息与回报|手机只读文件和差异；显式分支；最多一跳。缺自动选闲机、按 SHA 双端合并证据。AGPL-3.0|
|[Paseo](https://github.com/getpaseo/paseo/blob/v0.22.1/public-docs/plugins/reference.md)|现有安装与做插件的首选|多端插件、daemon 侧 RPC、远端 host client 和导入。Apache-2.0，第三方另计|远端插件生命周期不会自动传回。0.22.1 [断线问题](https://github.com/getpaseo/paseo/issues/14167) 对照 [上游修复](https://github.com/getpaseo/paseo/pull/14168)，先测实际安装版|
|[T3 Code](https://github.com/pingdotgg/t3code/blob/v0.1.17/docs/user/subagents.md)|MIT 的委派与 PR 对照|delegate_task 可选 provider、worktree 和已链接机器，子线程完成能唤醒父线程|间接查看不等于目标机写权限。验证直接配对后的审批、导入及移动合并，不强绑定云配对|
|[Orca](https://github.com/stablyai/orca/blob/7b2bcfed2b4251d62b3ad726aa8459f8e4c9ce30/docs/site/content/docs/mobile.mdx#L24)|手机 Git 标杆，MIT|多台主机合并展示、新建时选机器、用手机暂存和提交、Linux 可无窗口服务|移动端文档标 beta，提交不等于受保护合并。缺跨机 Agent 自动回执证据|
|[Kettu](https://github.com/KettuAI/android/blob/06c01b95e1ee8c93d22c6994ef33af602a7d0f41/README.md#L54)|原生 Android、低版本手机备选|Android 8+、多机收件箱、模型与权限模式、Diff、工作流人工关卡、LAN/VPN；桌面、安卓、中继分仓|未确认跨主机多轮回报与自动资源调度。三仓单独查许可|
|[HAPI](https://github.com/tiann/hapi/blob/v0.37.3/docs/guide/peer-sessions.md)|优先参考持久回执、重试与导入|Hub、节点和 peer 会话，跨机消息，worktree。AGPL-3.0|安卓端与网页功能存在差异，桌面应用和完整合并体验待核|
|[Ghostex](https://github.com/maddada/Ghostex/blob/082534132a7d4c1647d449dbf8855df779ec8767/server/src/coordinators/remote_threads.rs#L125)|与 Trizano 并列进入跨机试点，MIT|Rust 端持久登记远端线程、[回传待答状态](https://github.com/maddada/Ghostex/blob/082534132a7d4c1647d449dbf8855df779ec8767/server/src/coordinators/remote_relay.rs#L86)、handoff。Android 有 APK|[Easy Connect](https://github.com/maddada/Ghostex/blob/082534132a7d4c1647d449dbf8855df779ec8767/server/src/tailcat/types.rs#L21) 有厂商与公共回退，验证 SSH/自有网络、Android 独立选机与审批合并。Rust 不能替代占用实测|
|[Lody](https://github.com/LodyAI/Lody/blob/848eb0a3ce37072f5652e5fb3af1476f48474009/apps/mobile/README.md)|ACP 多机派单和团队协作设计，Apache-2.0|手机派工、权限和代码变化，CLI 有 worktree 测试。对话换 provider 受机器能力限制|云工作区与原生移动工程并存，纯自托管和发行版同权未验收|
|[Happier](https://github.com/happier-dev/happier/blob/505c7385a9dceb1d25f1c5cc4d9a9d7b1e6d7fb7/apps/ui/sources/components/sessions/new/components/MachineSelector.tsx)|MIT 跨端选择器、离线态与分支草稿|与 Happy、Happy Agent 分开考察。有跨 Agent 委派的文档证据|同会话切模型、同机委派、不同机器间持续委派需要分别验证|
|[codeg](https://github.com/spacering-net/codeg/blob/7f63a640004105e1a3a108a902d3b8c204fee96a/src/hooks/use-delegated-sub-session.ts)|Apache-2.0，任务与独立 worktree 参考|@ 委派、无人值守待办、桌面与服务、[安卓独立仓库](https://github.com/xintaofei/codeg-android)|让手机连接某台服务，仍未证明可统一调度多个服务|
|[Harness Remote](https://github.com/giuliastro/harness-remote/blob/e6e99c827347e2976bdf0aee1cb68c7ec0b157a3/bridge/src/cross-machine-handoff-server.js#L55)|Apache-2.0，最值得借鉴的重试逻辑|目标节点按 projectId 解路径，clientRequestId 与创建账本防止重复创建|会话交接不能保证运行中的进程迁移，也不自动解决 Git 基准|
|[Takt](https://github.com/crmne/takt/blob/1af199a3fc9e3c7fde44a9f7fe7a8e80d405973a/docs/_agents/agents.md)|独立验证构建和测试卸载；AGPL-3.0|按资源排队、交互低优先级、CLI/MCP、Windows Job Object。Windows 跑 Linux 容器依赖 WSL2|不要用作手机指挥台。不开自动睡眠、自动重试发布或数据库迁移，不把整个交互会话视为可迁移作业|

## Trizano 源码与 Windows 复核

固定 v0.11.0（1fc7704）。[中文说明](https://github.com/1molchuan/Trizano/blob/v0.11.0/README.zh-CN.md#L82) 列出 Claude Code stream-json、Codex app-server、OpenCode ACP 等。发布资产还核到 Windows x64/arm64、Linux amd64/arm64 的 h3 二进制。主机选常在线的电脑，Linux Hub 可加同机 Node；Windows 内置本机端点与无人值守服务的生命周期需要分测。免租公网服务器不代表无需任何网络协调服务。

- [跨机入口](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/hub/orch.go#L156) 先验一跳与目标工作区。目标不唯一时必须指定工作区。接着建会话、发消息、注册 watch，三步之间可能断线。若未明确指定 model/mode，还会解析目标设置。不要让含写入权限的远端任务依赖未查明的默认模式。
- [委派 CLI](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/cmd/trizano-h3/orch_cli.go#L51) 把 worktree 和 base 做成可选项。[会话管理器](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/node/session/manager.go#L932) 有分支名才新建，有路径才解析已有 worktree。因此调度端要回读实际路径与 branch 后再准许写入。
- 手机端 [通知审批](https://github.com/1molchuan/Trizano/blob/v0.11.0/android/app/src/main/kotlin/top/onemolchuan/code/notify/ConnectionService.kt#L118) 与 [工作区浏览](https://github.com/1molchuan/Trizano/blob/v0.11.0/android/app/src/main/kotlin/top/onemolchuan/code/ui/WorkspacePanes.kt#L151) 有源码。命令批准不等于 Git 合并授权。没有据此认定移动端具备桌面全部权限。
### 实际跑了什么

在本机 Windows 用 Go 1.27.5、临时仓库、回环网络和上游模拟 CLI。正式应用未安装，不连接真实模型。下表按单个不同测试计数，不混算重复执行。

|测试|结果和解释|
|---|---|
|[跨节点桥](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/hub/orch_bridge_test.go#L210) 3 项、[worktree](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/node/git/worktree_test.go) 5 项|原样全部通过。验证 watch、缺席节点回报重试、线程归档列表，以及创建、合并中拒绝、移除与列举 worktree。|
|[多入口](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/hub/multientry_e2e_test.go#L39)、[编排与待人工回复](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/hub/orch_e2e_test.go#L15)|初跑前两项通过，末项因整组 210s 超时未完成；延长组时限的第二轮三项均通过。|
|[Codex、ACP、新旧会话](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/hub/agents_e2e_test.go#L19)|原版模拟程序未带 .exe，三项都等不到模型目录。仅给测试桩加 .exe，前两项通过，导入返回空列表。再将模拟记录 cwd 写成 filepath.ToSlash(dir) 后导入通过。[桩比较](https://github.com/1molchuan/Trizano/blob/v0.11.0/server/hub/testdata/fakeacp/main.go#L265) 依赖路径字符串。真实历史、中文目录、大小写、盘符、WSL 映射仍待实测。|

**不能称原版 14/14 全绿。** 结果说明相关机制有实现，可继续做两机一手机试点。多入口共享名册不保证业务数据库无损接管，测试也未证明稳定常驻、安卓后台、电池表现或跨真实家庭网络可用。
## 最少要自己做什么

**先选一套宿主。** 同一节点只接一个负责启动和写会话的执行器。Trizano 最符合拓扑，可先完全按产品试用；若希望深度改界面且倾向宽松许可，单列 Ghostex 和 Paseo。Paseo 路线优先走公开插件与 SDK；若在安卓无法操作远端权限卡，或后台状态随插件重载中断，再分离常驻进程。没有要求第一天同时跑三套宿主。

|能力|优先复用|需补的最小逻辑|
|---|---|---|
|模型接入|宿主的原生 driver。自建时 Codex app-server、OpenCode server/ACP、Claude Code 的官方接口，见专题 06|维护能力表：能启动、能导入、能恢复、能中断、能交互审批。保存真实 provider、model 和 variant，不把不同模型同名档位强行映射|
|调度|常驻机单写入进程 + 本地 SQLite，先手动派单，再加规则。只有已有 CI 时才顺带接 runner|任务、尝试、消息、审批、事件五种记录；每次发送用唯一 request_id。任务状态要独立于聊天摘要。禁止把数据库文件直接放在网络共享盘|
|通信|先用宿主的消息和 watch。异构信箱可对照 [Kampung](https://github.com/jztan/kampung-mcp)，但要核实 OpenCode 收件。MCP Agent Mail 两仓根许可带 Rider，不按普通 MIT 处理|每条消息带 task_id、序号、来源、目标、类型、依赖提交。收件落盘后回执，重复送达按 ID 去重。ACP 连接编辑器与 Agent，A2A 可作跨系统任务接口，均不代替资源调度和 Git 门禁|
|Git|原机独立 clone、worktree、已有私有远端和 PR 保护规则；无远端可对照 Gitea|一次只允许一个有效写入者。合并前核对 head 与 base，验证 CI，手机和桌面提交同一条有版本的决策，旧审批明确拒绝|
|网络|私网首选 Tailscale，核实直连与中继；已有 VPN 先复用。完全自管再评估 Headscale、NetBird|节点只接收已授权控制端，设备可撤销。中心不在线时手机只读并标最后同步时间，不把未送达的停止命令标成成功|
|应用|先用宿主现成桌面和安卓。需要独立 App 才做两屏原型，对比 Tauri 2 与 Flutter；Kotlin 原生做通知兜底|只开发全局任务列表、单任务详情、待审批箱、节点页。桌面并排看 Diff，手机逐文件展开。通知只唤醒，真实操作从服务端补拉|

**资源策略**：主力机默认不接后台派工。每台闲机先放一个槽，先按仓库、OS、工具链、凭据、可用内存和在线状态过滤，再按排队时间和最近负载选节点。连续两次心跳迟到则停止新增任务，不终止正在编译的任务。额度按账号全局限流。首版只对只读检查和幂等测试自动重试。Takt 优先接单个测试目标，用固定的提交和干净 checkout 保证远端看得见修改；带本地未提交内容的作业先明确快照方式。
## 稳定、轻量和真实收益

现有 Paseo 样本只覆盖两个 Windows Node 进程，31 组、约 60 秒。工作集合计中位约 119.83 MiB，私有提交约 315 MiB，CPU 约为一个逻辑核的 0.155%。两种内存指标不能相加。这只是已有短窗口基线；没有同负载复测前不做性能排名，不拿开发语言、包大小或 GitHub 星数当证据。

**试点通过条件建议**：下列均为目标值。先过正确性，再看省了多少时间。

|验证|操作与淘汰条件|
|---|---|
|双端同权|分别在手机和 PC 做一次建单、选机/模型/档位、查看分支与 Diff、授权与拒绝、停止、重派、审查合并。换端不丢状态。若依靠远程桌面或任意 shell 才能合并，不记为同权|
|异机协作|Windows 的 Codex 要求 Linux OpenCode 给出只在 B 上产生的随机口令与提交 B1。A 收到后要求 B 第二轮变更，Claude 审查 B2。测试平台自有委派，和 Codex 内置 spawn_agent 分开记结果|
|历史导入|三种工具各选一条无敏感数据会话。核对最早信息、工具记录、附件、路径、重复导入、继续一轮和原会话占用。只读导入、可恢复、活进程接管分栏|
|断线与一致性|创建确认前中断、第二轮完成时断链、中心重启、手机锁屏 30 分钟并切网、两端并发批准，共做 30 次。恢复 30 秒内一致或明确未知，重复建单、重复合并、静默丢失均为零|
|开销|空闲 15 分钟按进程树分后端、客户端、Agent 与构建。后台工作集目标 ≤250 MiB，平均 CPU 小于单核 1%。1/3/6 任务与裸跑交替十轮，主力构建中位劣化 ≤5%。同温度空闲 24h 增幅 ≤15%。手机记录 8h 熄屏耗电差和漏通知|
|生产价值|5 组同等规模任务对照，连同拆分、排队、人审、冲突、重试、模型费用一起算。目标总周期缩短 20%，若返工或资源消耗抵消收益，只保留远端构建与测试|

**决策顺序**：先在两台机器和一部手机上完成同一个小 PR。只有权限和合并缺口时先接现有代码托管服务；只有空闲利用不足时再接 Takt；如果两款宿主都不能持久派单，再做独立调度服务。不要以“再加一个 Agent”替代任务回执和测试结果。
## 交叉验证说明

10 个独立 OpenCode 会话均指定 my/deepseek-v4.1-flash#high，方向不同，属于同模型分工，不等于 10 个独立模型背书。专题原稿保留各自判断，若有分歧以这里的限定结论和固定版本源码为准。第 04 路对 Git 工具的“未发现跨机”仅适用于它的样本；第 10 路的三套拼装方案先作备选；第 02 路重视原生 UI，第 03 路重视编排，两者都缺手机完整合并验收。新发现的 Trizano 由主审另行核查。上轮六项目和实测数据仅作基线。

仓库表按固定提交读取 README，许可证单列；不是对每个仓库完成代码审计。候选池从 [Awesome Agent Clients](https://github.com/1shiharat/awesome-agent-clients) 的 Markdown 目录解析，属于发现线索，关键词未命中不代表不支持，条目可含组合产品、已归档项目或闭源项目。Context7 本轮额度用尽，关键结论改查项目原始资料与本地 CLI 帮助。未部署生产系统，未对付费分发、实时性能或全部网络环境作保证。
