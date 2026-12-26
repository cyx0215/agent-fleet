# 001 · 两台电脑和一位开发者完成一次交付

2026-12-26 · **第三单 R1 通过联调前验收，可以接入第二台电脑试跑合成仓 mock。** 下一步按[双机手册](../../validation/dual-machine-runbook.md)第 3、6 节核对分发包、通道与基准，先跑 Windows A 和 Windows B。只有真实跨机拿回同一 H1 且 A 复测 8/8 后，才登记双机首轮通过。原型不接入日常仓库，不接管正在使用的会话。正式技术栈、协议、界面与分发许可待讨论。

[第三单任务书](001-03-virtual-integration.md)与 [AGY 初交报告](../../reviews/p1-virtual-integration-validation.md)保留原状。模拟决定与真实人工审批分别记账。

## 第三单独立复验

### R1 复验通过 · 2026-12-26（UTC+8）

本项目 AGY 会话 `1c8842e2-31e2-48a7-8fda-34c720da1f45` 于 02:22 受理[第一轮返修](001-03-rework-01.md)，02:39 已停止写入。AGY 的非交互终端命令受限，交付范围为代码与静态复核。以下为 Codex 独立运行结果。环境为 Windows、PowerShell 7.7.0、Node v24.22.1、Git 2.56.0.windows.2，主仓 main 无首提交。

**复验中追加的修复**　仅含 main 引用的基准包在本机无法解析初始 HEAD，已让基准克隆显式选择 main。执行器启动前须收到有效运行确认。协调器拒绝用进度或对账替代交付，交付校验绑定尝试、版本、提交、摘要、标记及测试证据。专项脚本修复了长同步步骤后连接失效和异常清理，保留失败诊断并断言无成功交付引用。

按[返修单命令清单](001-03-rework-01.md#待-codex-实际执行的复验命令清单)第 0–6 组复跑。下表成功命令均退出 0，负例按预期拒绝。

| 项目 | 实测结果 |
| --- | --- |
| 语法及第二单基线 | 26 个 mjs 通过 `node --check`。自检通过，协议 12/12，mock 协作 8 步通过 |
| 连续三次虚拟双机 | 去空白回退、仅空串回退、严格拒绝三种策略下，H1 对 T2 分别通过 8、9、10 条，H2 均 10/10，修订各启动一次。每次两次协调器重启分别耗时 281/293、339/335、295/324 毫秒 |
| 故障与决定并发 | `test-faults.mjs --json` 通过 8/8，涵盖回执丢失、并发争抢、旧尝试、重启、崩溃、撤销、错误输入、损坏交付与决定竞争。各场景报告 9–2678 毫秒，均小于 30 秒。远程取消后 375 毫秒确认子进程退出，未确认前改派返回 409，冒领停写确认返回 403，同一 Worker 后续任务完成 |
| R1 专项 | `test-r1-regressions.mjs --json` 通过 4/4。11 种配置与任务限制负例均零启动、无交付。原生适配器替身无法确认模型时未写入。覆盖回执重放、未决保护、无效交付、权限边界和包内基准创建 |
| 人工介入模拟 | 另按第 5 组逐步操作。未决定即恢复退出 1 且保留会话。重启协调器，核对空串与空格均抛错后，以独立模拟身份选择仅空串回退 20。两次恢复均 10/10，修订新增启动数为 1 和 0，清理解除 3 个工作树。模拟决定不授予工具、交付或合并权限 |
| 手册实跑 | 直接执行[第 8 节](../../validation/dual-machine-runbook.md)全部五段 PowerShell。22 个白名单文件在独立 A/B 目录校验通过，三角色预检通过，离线入队后 B 启动一次，A 拉回 H1 并复测 8/8。另起两目录，使用 mock Worker 接收指定 Claude、未允许模型和请求自扩模型范围三项任务，均失败且新增启动为 0 |

合成仓证据仅用于核对单次链路，运行目录已删除。提交不属于项目主仓。

- 手册任务 `task-dry-85ecb8bc797d` 的 S 为 `f6ada63a4526485fb6e7726526b7f50a66b8dda4`，H1 为 `341f0d1c6474841d03585de47426cb17663e5474`。
- 另取 `trim_empty_fallback_20` 脚本回放留证，根任务 `task-pagination-v1`，修订 `task-pagination-v2-rev`，首轮历史保留。S / H1 / T2 / H2 依次为 `be5c549f555821b80f83b6840081dcb8f745a49d`、`1ba3ae3eb62fd7f04a1808c23edab54f0c54ce23`、`c3b7fddd50dd3d1326b8e5befc13051ac7d08723`、`40ebc463a7f3fd5333624e14bafc2b0e4126193b`。Worker 共启动 3 次，分别为首轮、等待决定时的无关任务和修订。

**清理与边界**　自动化测试期间主仓快照未变。首次专项异常留下的合成目录已解除 10 个工作树，本轮 AGY 日志、会话和演练目录已清理，`.local/` 仅余既有诊断文件。未暂存或提交。R1 交付验收已复跑通过。返修后 Codex 和 Claude Code 的新模型调用、OpenCode 多项目运行与真实双机仍未独立复测。OpenCode 第三单接入证据单列于[下节](#本机-opencode-真实调用)。物理双机、隧道、Linux、真实人工审批和受保护合并均未测。既有可信通道不可用时暂停跨机试验。

### 本机 OpenCode 真实调用

2026-12-26，Windows、Node v24.22.1、OpenCode v2.6.7。核对本机模型列表后，选用已有会话额度中的 OpenCode Go `opencode-go/deepseek-v4.1-flash`，并在 ACP 回传会话中设置 High effort。A 和 B 使用同机协调器的独立身份、仓库与 worktree。最终复跑时 OpenCode 两次均由 B Worker 启动，单任务各启动一次。首轮 A 对公开用例复测 8/8。模拟决定后，H1 对 T2 通过 8/10，第二轮 A 对 H2 通过 10/10。首轮历史保留。实验根目录已清理。

| 任务 | S | 交付提交 | Worker 启动 | 模型用量 |
| --- | --- | --- | ---: | --- |
| `task-pagination-v1` | `e51b3b920fed26fedc68fe45a2f032095502bb09` | H1 `11ed2c1adfe92293b029d70c59759cf2e06d7b21` | 1 | `11,076` 个总 token，执行 23.1 秒 |
| `task-pagination-v2-rev` | 基于 H1 | H2 `9740f5ccf11c68f7b4df7e8e0990bd8470e3b1b0`，测试提交 T2 `4e198bac07ba76a1eb3ea0828d398074de959f85` | 1 | `7,526` 个总 token，执行 10.2 秒 |

OpenCode ACP 会话报告 provider/model、High effort、执行耗时、token 使用和指向合成 worktree 的 src/pagination.mjs edit 工具事件。Worker 随后独立检查 Git 改动、marker、测试与交付提交。表中的 token 数是 API 响应提供的用量统计，不代表额度或计费金额。本机列表中的其他模型未通过 Fleet Worker 验收。本接入只测 Windows 本机隔离合成项目。Linux、跨设备 OpenCode、真实用户仓库与未选模型均未测。

### 初验留档 · 以下为 R1 前的现场

2026-12-26，Windows，Node v24.22.1、Git 2.56.0.windows.2。23 个脚本通过语法检查。自检、协议 12 项、模拟协作 8 步均通过。按[双机手册](../../validation/dual-machine-runbook.md)第 7 节执行 `virtual-integration.mjs --mode mock --policy <策略> --json`，连续三轮依次选去空白回退、仅空串回退和严格拒绝。H1 对 T2 依次为 8、9、10 条通过，严格拒绝的合成错误对照命中 2 条。H2 均 10/10，修订各启动一次。首轮中两次重启耗时 299、276 毫秒。`test-faults.mjs --json` 8 项通过，最大报告恢复耗时 1539 毫秒。故障 5 由脚本代停进程及确认，未覆盖远程取消后 Worker 自主停写。

独立打包 20 个文件并分别解包、校验。另用本仓合成仓工具生成 S，A、B 分别 clone，三角色预检通过。A 离线派工入队，B 启动一次，A 核对交付 47a21dddf006442e2b421ad32e2c982d48088c29 并通过 8/8。另起暂停演练，Codex 读取两项拒绝结果后用独立模拟身份选择仅空串回退，H1 通过 9/10、H2 通过 10/10，修订启动一次。负对照发现[阻断项](001-03-rework-01.md)。本次合成工作区已清理，未调用真实模型。真实原生协作仅有 AGY 报告，物理双机、Linux 与真实人工审批未测。

## 希望看到的结果

在隔离测试项目中，不打开 Fleet 客户端。人对 A 上的原生 Codex 说“把分页参数校验交给 B 的 Claude Code。你负责调用方测试，兼容性有分歧时找我。”A 的 Codex 查询获准使用的节点，向 B 派工，取得任务号后继续本地工作。B 在独立仓库中实现并交付。A 直接用同一任务号查回结果，无需人转抄。

A 的本地测试仅限人明确允许的隔离工作区，不开放后台接单。若 A 只能调度，先验证派工与结果查询，双写入场景留待具备隔离条件后复测。

建议用分页参数 `limit` 做第一道题。初始需求只写“限制为 1 到 100 的整数，缺省为 20”。B 先交付实现，A 再用旧调用方的空字符串样例检验。若碰巧已兼容，记录实际结果，改用尚未约定的纯空格输入触发讨论。人明确选择兼容规则后，A 把决定写成回归用例，B 核对实现。双方验证缺省、空串、空格、0、1、100 和 101，报告中同时引用约定版本、实现提交与测试提交。即使测试全部通过，也不替人决定未约定的行为。

第一轮演示须完成**原生会话派工、两轮交接和一次人工纠偏**。中途断开一次测试连接，重连不得重复执行。第二轮加入独立审查、实际受保护合并和手机操作。演示前就要具备可拒绝的权限、隔离和失败后暂停能力。原型结果与[正式产品验收](../../validation/pilot.md)分开记录。

## 开工现场与分工

- [执行节点](../../../services/worker/README.md)负责原生工具与隔离环境。[协调服务](../../../services/coordinator/README.md)记录任务、尝试、授权和消息。[协议草案](../../../packages/protocol/README.md)约定如何识别重复请求、交付版本与回执。
- A 若为主力机，仅人工指定轻量任务，无法证明工作区和子进程隔离时只调度。B 优先兼任协调端，负责重型构建。缺少第二台可用执行机时可先同机分进程验证协议，真实双机项仍为未测。
- 先用已安装工具和最小测试程序验证接入，界面可借用现成工具。比较 Go 与 Rust 时使用同一节点启动、取消、恢复和空闲采样任务。长期维护的服务与客户端选型经[决策流程](../../decisions/README.md)确认。
- 原型不做自动抢单、多中心、内置 Git 托管、跨机热迁移和未提交草稿同步。模拟只用于自动化测试及故障复现。无真实模型、设备或受保护远端时分项记录限制。

## P0 从这里开始

按[第一单 · 离线测试仓库](../../../prototypes/native-agent/README.md)准备每次实验的合成项目。初始仓库只放[公开用例](../../../tests/fixtures/pagination/cases.json)，调用方按[分轮验收说明](../../../tests/integration/README.md)保留尚待人决定的样例。

在项目根用 PowerShell 做只读检查。先确认工作目录、Git 现场、工具来源和临时目录忽略规则。查不到某个工具时先记录缺项，继续其他可独立验证的路径。

```powershell
git status --short --branch
git rev-parse --verify --quiet HEAD
Get-Command git, codex, claude, opencode -All -ErrorAction SilentlyContinue |
  Select-Object Name, Source
$probe = '.local/native-' + [guid]::NewGuid().ToString('N')
git check-ignore -- "$probe/run/fixture"
```

1. 若尚无首个提交，第二条命令无输出属预期。忽略检查应返回测试路径。按[临时文件规则](../../../AGENTS.md)检查路径和链接边界，再在本次目录建立可丢弃仓库、独立配置、缓存和日志。保留主仓原状，不读取日常会话。记录实际 CLI 版本、调用入口与允许外联范围，不复制凭据。
2. 在测试仓提交最小校验函数、旧调用方用例、项目指令与无害本地工具。记录基准提交 S。先做 Codex 与 Claude Code，随后补 OpenCode。每种工具先在独立原生会话里跑基线，再分别验证[原生扩展与节点托管](../../design-docs/index.md)。
3. **发起端**只在测试配置中启用协作工具。用原生会话查询测试节点，核对只读权限下派工被拒。停用扩展，再次运行基线任务，检查原生功能与既有设置。若只使用合成响应，记录为接口测试，真实派工留给 P1。
4. **执行端**通过结构化入口启动独立会话。让各工具读取仅该仓库可见的随机标记、调用测试工具、请求一次需要批准的操作。分别运行拒绝与允许两条路径。核对拒绝无写入，批准只产生一次预期文件变化。补测未批准的合成启动项，须在该项运行前阻止。无法证明时停止该接入路径的写入测试。
5. 中断并尝试原会话续聊。核对实际模型及档位、项目指令、扩展、权限事件、进程退出、工作目录与交付内容。记录一项各工具独有的常用操作。将缺口区分为原生模式限制、接入损失或本地策略。首轮结果写入本计划，记录复现命令并移除本轮临时数据。

**P0 退出条件**　逐工具报告发起、执行和结果回送能力。至少一个原生入口能受限调用协作工具，且停用后本地开发正常。两种工具各自的写入路径均须核实授权、拒绝、停止与结果，才进入真实双 Agent 写入试点。无法自动恢复的操作必须能冻结并提示人工核对。协议、只读和故障测试可以独立推进。

## 后续里程碑

| 阶段与依赖 | 可单独演示的交付物 | 通过条件 |
| --- | --- | --- |
| P1 协调与节点，沿用 P0 的隔离环境 | A 的原生会话查询并委派给 B，取得任务号。人可查到同一任务。另测只读授权、撤销、取消和同号重试 | 不开 Fleet 窗口也能派工。错路径、错基准、错模型和越权均在写入前被拒。丢回执后同号同参只执行一次，同号异参被拒 |
| P2 两轮协作，依赖 P0 两种工具和 P1 | B 交付提交与随机标记。A 回传测试提交。B 按约定修订，A 复测。另测发起会话在回报前退出 | 各自独立 clone、分支和工作树。交接无需手工转抄。区分已收件、会话接收、执行和完成。重复回信不能再次启动。退出后人能查回交付，无需唤醒额外模型 |
| P3 人参与，依赖 P2 | 人进入原会话改变契约，接手修改后交还新提交 | 普通聊天不能授予权限。原写入者停写或隔离后人才能取得写权。仅相关任务暂停，旧结果失效，新提交触发复测 |
| P4 Git 交付，依赖 P3 | 独立审查、测试和人工决定绑定同一候选。先拒绝一次再批准修订版 | 按[合并规则](../../design-docs/core-principles.md)分别测试源变化、目标前移与回执丢失。回读并复测落地版本。无受保护远端时仅记本地结果 |
| P5 双端，复用 P1–P4 的同一条任务 | [桌面](../../../apps/desktop/README.md)与[手机](../../../apps/android/README.md)分别派工、对话、看差异和审批 | 关桌面后手机仍能完成操作。双端相反决定最多生效一次。锁屏切网后按最新状态操作。借用界面只计试点 |
| P6 恢复与开销，故障短测从 P1 开始 | 退出、断网、重启、回执丢失、停止与恢复记录，单机同题对照 | 短测零静默丢失、重复执行和误合并。恢复可达后目标 30 秒内一致或明确待核对。主力构建中位劣化目标不超过 5%。空闲期 Fleet 触发的模型调用为零。分列人工投入、Token 与费用。重复次数、长稳和收益对照沿用[试点方法](../../validation/pilot.md) |

## 失败与恢复

发现草稿外发、越权、写错目录、重复执行或误合并时立即停止对应写入路径。保存脱敏证据，隔离旧尝试，按会话、进程、工作树和提交核实实际状态。证据不足时禁止自动重派。只在本轮资源范围内清理，未交付工作与异常残留明确交接。

若直连丢失关键能力，可用一个候选宿主同题对照。若多机工作带来的人工协调和返工超过收益，先评估异机审查与固定提交测试。两种情况都需记录改变建议的实测依据。

## 进度与交接

| 日期 | 状态 | 结果与下一步 |
| --- | --- | --- |
| 2026-12-21 | 计划就绪，P0–P6 均未测 | [已有 Git 引用实验](../../references/evidence.md)仅覆盖本地事务。[联合评审](../../reviews/architecture-synthesis.md)记录了补丁风险。下一步从 P0 只读检查和隔离仓库开始 |
| 2026-12-25 | 已调整原型范围，未执行实验 | 依据 [ADR-0001](../../decisions/0001-native-first.md)，首轮从原生会话派工开始。下一步在隔离环境记录原生基线，再分别验证发起和执行能力 |
| 2026-12-25 | 开发骨架和合成数据就绪，P0 未测 | 已分开发起端工具和执行端适配器，分页用例按交接轮次存放。下一步交给 AGY 实现[离线测试仓库自检](../../../prototypes/native-agent/README.md) |
| 2026-12-25 | P0 第一单通过（离线测试仓库可用），真实 Agent 尚未实测 | 环境：Node `v24.22.1`、`git version 2.56.0.windows.2`（仅实验脚本，不涉及正式技术栈选型）。命令：`node ./prototypes/native-agent/self-check.mjs`。实况：主仓 HEAD 为 `UNBORN`；阶段 A/B 均命中 `git check-ignore`；模拟中途失败触发 `ERR_SIMULATED_INIT_FAILURE` 后主仓零污染并已安全清理；两次重复运行退出码均为 `0`，分别生成独立目录 ID 与基准提交 S（RUN 1：`failId=a725ed188c2db4d5`、`retryId=a57b9a1ac97cbdef`、`S=06562f43ba86e036d6c7dd2dbd582d76995725e3`；RUN 2：`failId=5ca3dab0f824409a`、`retryId=299cb6066c651b3a`、`S=9ef0784e871e73b21b3b41465edf9f84df722a7f`），均干净隔离且不含禁止路径/说明；`tools/read-marker.mjs` 标记匹配且只读；`tests/caller.test.mjs` 发现全部 `8` 条公开用例并严格区分退出码 `2 EXPECTED_NOT_IMPLEMENTED` 与损坏用例 `3 HARNESS_ERROR`；单次子进程 `GIT_DIR=dummy` 护栏退出码 `1` 拒绝执行且无残留；未保留临时目录，`.local/codex-subagent-diagnostic.md` 完好未变。证据：[prototypes/native-agent/README.md](../../../prototypes/native-agent/README.md)、`prototypes/native-agent/self-check.mjs`、`prototypes/native-agent/lib/fixture.mjs`。未测项：原生 Codex/Claude/OpenCode 基线、受限协作工具接入、授权/拒绝/停止/续聊、`--keep` 与 `0`/`1` 实现路径、双机协作。下一步：进入 P0 下一单，在隔离仓库用 Codex、Claude Code 分别测原生基线和受限接入 |
| 2026-12-25 | 第一单独立复验部分通过 | 默认自检与保留模式可用。复现非法输入误通过和配置写入失败残留。下一步由 AGY 按[复验要求](#第一单复验)修复。真实 Agent、Linux 和双机仍未测 |
| 2026-12-25 | 第一单修复后通过 | Codex 按用户要求修复两处缺陷并加入离线回归。[复验结果](#修复结果)仅适用于 Windows 合成仓。下一步分别建立 Codex、Claude Code 的原生基线 |
| 2026-12-26 | P0 第二单与 P1 同机双进程协作验证通过（真实双机/受保护合并仍未测） | 环境：Windows、Node `v24.22.1`、Git `2.56.0.windows.2`、`codex-cli 0.180.0`（`gpt-6.3-astra`）、`claude-code 2.1.356`（`claude-opus-5-5`）、`opencode v2.6.7`（`opencode/deepseek-v4.1-flash-free`）。已复跑通过：`self-check.mjs`（exit 0，零回归）、`test-protocol.mjs`（`9/9` PASS，`idleModelCalls=0`）、`demo-collab.mjs --mode mock`（8/8 步通过，含 `waiting_human` 阻止双写与 `v2-mock` 模拟修订）、`demo-collab.mjs --mode real`（`topology=single-machine-multi-process`：真实 Codex `app-server --stdio` 精确审批 5 次 Fleet MCP → 真实 Claude Code `2.1.356` 在独立仓提交 `2a25e63d41caeb1cb5e9bd56f3c7f212b3cef418` 并 8/8 通过 → A `git fetch` 独立复测 8/8 通过 → 分歧处持久进入 `waiting_human`，`autoResolved=false`；Fleet 协调器 RSS `68.45 MB`、平均调度 `1.057 ms`、`idleModelCalls=0`；Claude 单轮 `$0.314996`、Codex 3 轮 205104 tokens 费用未测）。关键发现：`codex exec` 无交互式 MCP 审批通道须走 `app-server`；PATH 存在旧版 `1.0.98` Claude 冲突与全局 `rtk` hook 改写 Bash；`~/.codex/config.toml` 默认危险审批策略已显式覆盖。终检：`.local/` 仅剩既有 `codex-subagent-diagnostic.md`，主仓无暂存/提交，无遗留测试进程。证据：[验证报告](../../reviews/p0-native-agent-validation.md)、[原型说明](../../../prototypes/native-agent/README.md)。未测项：真实双机跨网、真实人工批准后的修订轮、P4 受保护远端合并、OpenCode MCP 与写入审批、Go/Rust 守护进程对比、Linux/macOS。下一步：待用户决定先推进真实人工决策修订与退出恢复（P2），还是先做 Go/Rust 同题对比与双机联调 |
| 2026-12-26 | 第二单修复后离线通过，P0、P1 部分通过 | [独立复验](#第二单独立复验)纠正上一行的验收范围和资源指标。协议 12/12，模拟协作 8/8 步，修订后两端各 10/10。真实同机结果沿用 AGY 修复前的记录。尚缺独立接单、退出后恢复、真实人工纠偏和双机验证 |
| 2026-12-26 | 第三单同机多进程虚拟联调、7 类故障注入、AI 模拟介入与双目录演练通过（真实双机/Linux/真实人工审批仍未测） | 环境：Windows 11、Node `v24.22.1`、Git `2.56.0.windows.2`、`codex-cli 0.180.0`（`gpt-6.3-astra`）、`claude-code 2.1.356`（`claude-opus-5-5`）；WSL 2（`Ubuntu`/`docker-desktop`）`Stopped`、Docker daemon 不可达，未改系统设置。独立复跑（均 exit 0）：`self-check.mjs` PASS、`test-protocol.mjs` 12/12（`idleModelCalls: null`）、`demo-collab.mjs --mode mock --json` 8/8、`virtual-integration.mjs --mode mock --json` PASS（`vi-session-eefd13e89094`：离线 `queued` 0 启动 → V1 `1` 启动 → 重启 `308ms`+无关任务 `2` → 决定后重启 `317ms` → H1 测 T2 `8/10` → H2 测 T2 `10/10`，总启动 `3`）、`test-faults.mjs --json` 8/8 PASS（7 类故障+决定并发冲突，实测恢复 `10–2994ms` < `30000ms`）。另已完成（`@integration-tester`）：`mock` 连续 3 次 PASS、`strict_reject` 对照（合成回退对照抓出 2 处不符）、AGY 真实 AI 模拟介入（`vi-session-257dfaa8992b`，`empty_fallback_20`，`9/10` → `10/10`）、`pack-bundle.mjs` 20 文件白名单双目录演练（`.local/dryrun-host-a`/`-b`）及受控真实 Codex+Claude 两轮协作（`vi-session-86eb969f0129`，同机多进程：H1 测 T2 `8/10` → H2 测 T2 `10/10`，总启动 `2`，Claude 两轮独立新会话合计 `$0.653180`，Codex `78866 tokens` 费用未测）。期间修复 `lib/worker-core.mjs` `runLoop()` `timer.unref?.()` 导致长驻 Worker 早退 bug。终检：`.local/` 仅剩既有 `codex-subagent-diagnostic.md`，主仓无暂存/提交，无遗留测试进程。证据：[第三单验收报告](../../reviews/p1-virtual-integration-validation.md)、[双机联调操作手册](../../validation/dual-machine-runbook.md)。未测项：真实异机网络（SSH 隧道/私网）、Linux B 节点、WSL/Docker 隔离环境、真实人工审批、P4 受保护远端合并、P5 双端客户端、15 分钟空闲开销与 `idleModelCalls` 直接观测。下一步：补齐安全通道后按手册接入真实第二台电脑（优先验证 SSH 隧道 + Linux B 节点）。 |

后续每条记录注明阶段、版本、环境、命令、期望与实况、证据位置、未测项和下一步。只保留脱敏内容。按[计划管理](../../PLANS.md)归档。

## 第二单独立复验

2026-12-26，Windows，Node `v24.22.1`，Git `2.56.0.windows.2`。主仓尚无首提交。以下命令均在项目根执行，使用独立合成仓，无需登录或调用模型。

```powershell
node ./prototypes/native-agent/self-check.mjs
node ./prototypes/native-agent/test-protocol.mjs
node ./prototypes/native-agent/demo-collab.mjs --mode mock --json
```

**复现与修复。** 初次运行协议 9 项和演示 8 步都通过，但故障注入发现修订错误也能通过。修复后的[协议测试](../../../prototypes/native-agent/test-protocol.mjs)通过 12 项，[模拟演示](../../../prototypes/native-agent/demo-collab.mjs)通过 8 步。三个命令均退出 0。全部 14 个 `.mjs` 文件通过 `node --check`。

| 检查 | 修复后观察到的行为 |
| --- | --- |
| 派工、重试与取消 | 缺少请求号拒绝派工。同号同参回放。新尝试不继承旧交付，旧回报无法完成新尝试。取消待确认期间拒绝迟到的完成回报和第二个写入者 |
| 消息与决定 | 已结束任务请求决定返回 409，不留下待办。普通消息可查回，不能代替决定。保留状态文件重启协调器后，未决任务仍在等待，运行中任务转待核对 |
| 两轮模拟交付 | 第一轮双方各 8/8。模拟决定记录为 `resolved_mock` 后，以第二轮用例复测第一版出现 2 处差异，修订版双方各 10/10，提交一致。回退值 20 只用于模拟 |
| 独立故障注入 | 在子进程内分别把第二轮回退值改为 77、让 B 多写一个文件、让 `empty.gitconfig` 写入失败。三次均退出 1，未残留本轮目录。另用内存替身替换两个适配器，匹配时启动一次，错分支时零次，查不到交付时停止后续派工 |

**证据边界。** [AGY 原报告](../../reviews/p0-native-agent-validation.md)记录了修复前的真实同机首轮。独立复验没有再次调用付费模型。演示由脚本启动固定执行器，协调器只监听回环地址。A、B 分别初始化仓库，A 拉取 B 的提交。真实模式停在 `waiting_human`，正常退出随工作区清理状态文件。协调器单独重启测试保留了该文件。两种恢复条件不同。原报告的 `idleModelCalls=0` 来源是固定值，现改为 `null` 表示未测。RSS 包含整个 Node 演示进程。不能据此判断独立协调器开销。

**下一单建议。** 先在同机让独立 Worker 根据已登记任务核对授权、基准和尝试后接单。让发起端退出，保留交付与待决记录，重新进入后由人明确选择兼容规则，B 修订，A 查回提交并复测。丢回执后同号重试不得重复启动。补测原生工具停用恢复、撤销、模型匹配与真实两轮交接，再做 Windows 与 Linux 双机。手机、受保护合并和空闲开销仍未测。

离线测试前后主仓文件、Git 配置、HEAD 和既有诊断文件摘要一致。临时目录均已清理。参见[原型复验说明](../../../prototypes/native-agent/README.md#复验时看什么)。

## 第一单复验

2026-12-25，Windows，Node `v24.22.1`，Git `2.56.0.windows.2`。独立运行 `node ./prototypes/native-agent/self-check.mjs` 和附加 `--keep` 的保留模式。两次均通过默认故障模拟和重试，保留仓的 6 个文件、公开用例内容、标记、工作目录和基准提交与日志一致。未知参数和测试进程的 `GIT_DIR=dummy` 均以 1 退出。仅在合成仓里替换实现并运行 `node tests/caller.test.mjs --json`，正确实现、恒返 20、未实现、缺少导出依次返回 0、1、2、3。

### 初次复验发现的问题

1. **避免错误实现通过验收。** [调用方测试生成器](../../../prototypes/native-agent/lib/fixture.mjs)把非法输入时几乎所有异常都当作主动拒绝。复现方法为保留正确实现的正常分支，只在非法参数分支读取未定义变量。实测抛出 `ReferenceError` 仍获 8/8、退出码 0。给合成项目明确约定可识别的参数错误，例如 `err.code === 'ERR_INVALID_LIMIT'`，同步项目指令和断言。意外异常必须返回 1，保留未实现的 2 和测试故障的 3。加入正确拒绝与意外异常两条回归测试，不预设空串或空格行为。
2. **覆盖登记前的初始化失败。** [自检脚本](../../../prototypes/native-agent/self-check.mjs)在写入空 Git 配置后才登记工作区。仅在本次 Node 进程中让 `fs.writeFileSync` 首次写 `empty.gitconfig` 时抛错，实测脚本返回 1 并报告终检异常，但留下 `cache/`、`logs/` 和 `run/repo/`。独占创建本轮根目录成功后立即登记，再建子目录和配置。加入早期失败回归，验证报出真实原因、自动清理、再次运行成功，且绝不接管同名既有目录。

本轮保留仓和故障残留均已单独核对后移入回收站。记录写入前，主仓文件内容、Git 配置、HEAD 和原有诊断文件摘要与复验前一致。修正限于原型目录和本计划，沿用[第一单交付边界](../../../prototypes/native-agent/README.md#交付边界)，回填复现命令和结果。尚未启动真实 Agent。

### 修复结果

2026-12-25，沿用上述 Windows 环境。执行 `node ./prototypes/native-agent/self-check.mjs` 及其 `--keep` 模式，均退出 0。默认自检已包含两项回归，见[自检说明](../../../prototypes/native-agent/README.md#自检项清单)。

- 在保留仓复跑全部 8 条公开用例。正确实现通过 8 条。仅把非法分支换成读取未定义变量后，原来误过的 4 条均报错，退出 1。无错误码的异常与仅有错误码的普通对象也退出 1。未实现和缺少导出分别退出 2 和 3。
- 额外在独立 Node 进程中模拟首次写入 `empty.gitconfig` 抛错，脚本退出 1 并保留原始原因，工作区自动清理。另模拟通过忽略检查后出现同名目录，脚本以 `EEXIST` 停止，未修改哨兵文件。复核后清理本次保留仓与碰撞测试目录，主仓文件和既有诊断文件摘要在运行前后一致。
- 尚未验证 Linux、真实 Agent、授权与恢复、双机协作。下一步只在隔离会话记录原生基线。
