# 原生 Agent 协作原型

先读 [AGENTS.md](../../AGENTS.md) 和 [001 的 P0 步骤](../../docs/exec-plans/active/001-prototype.md#p0-从这里开始)。第一单的隔离仓库和第二单的离线协作已通过 Windows 复验。复跑第二单见[常用命令](#第二单常用命令)，验收范围见[独立复验](../../docs/exec-plans/active/001-prototype.md#第二单独立复验)。

## 第一单目标

1. 在本目录提供一条可从项目根目录执行的离线自检命令。使用本机已有工具，写清所需版本，无需下载依赖、登录或启动模型。实验语言不决定正式产品选型。
2. 按项目临时文件规则，确认忽略路径后，在 `.local/native-<唯一编号>/run/` 下建立独立 Git 仓库。仅在这个仓库提交合成项目，记录基准提交 S。用仓库级或进程级测试身份，不修改全局设置。不得复制主仓、用户配置或真实会话。
3. 合成项目包括待实现的分页函数、能运行的调用方测试、项目指令和一个只读本地工具。工具读取本次生成的随机标记，验证运行位置。测试从[公开用例](../../tests/fixtures/pagination/cases.json)读取输入和预期。保留函数实现给后续执行方，首轮禁止复制[第二轮材料](../../tests/integration/README.md)或预设空串和空格的行为。
4. 自检确认基准仓库干净、标记匹配、用例全部被发现、未实现函数按预期报错。区分预期失败与测试程序自身故障。模拟一次初始化中途失败，核实不会污染主仓，重运行可获得独立工作区。按规则清理本轮资源，无法安全清理时报告残留路径。

## 前置依赖与版本要求

- **Node.js**：`>= 18`（纯 ESM，零外部依赖；实测 `v24.22.1`）。
- **Git**：`>= 2.28`（需支持 `git init --initial-branch=main`；实测 `2.56.0.windows.2`）。
- 无需下载依赖、无需登录、无需模型或网络访问；实验脚本使用 Node.js 不代表正式产品技术栈已定。

## 一键离线自检命令

在项目根目录执行：

```powershell
node ./prototypes/native-agent/self-check.mjs
```

如需人工检查合成仓库和脱敏日志，可附加 `--keep` 保留重试阶段工作区。两次模拟失败的目录仍会自动清理。

```powershell
node ./prototypes/native-agent/self-check.mjs --keep
```

其他未知参数会报错并以退出码 `1` 结束。

## 文件说明

- [self-check.mjs](self-check.mjs)：离线自检入口。负责前置检查（目录、版本、禁止 `GIT_*` 环境变量覆盖、`.local` 边界与主仓快照）、`git check-ignore` 校验、隔离 Git 初始化、阶段 A 模拟失败与零污染清理、阶段 B 重试与基准自检、阶段 C 安全清理与终检，并输出中文验收报告。
- [lib/fixture.mjs](lib/fixture.mjs)：合成项目生成模块。导出 `SimulatedInitError`、`loadPublicCases` 与 `materializeFixture`，仅写入合成仓库所需的 `AGENTS.md`、`fixtures/cases.json`、`.fleet-marker.json`、`src/pagination.mjs`、`tools/read-marker.mjs` 和 `tests/caller.test.mjs`，不读取也不复制 `tests/integration/`。

## 退出码说明

### 自检脚本 `self-check.mjs`

| 退出码 | 含义 |
| --- | --- |
| `0` | 全部自检项、安全清理与终检均通过（若带 `--keep`，重试目录按约定保留） |
| `1` | 参数非法、前置检查未通过、任一自检项失败、存在异常残留或终检发现污染 |

### 合成仓库内 `tests/caller.test.mjs`

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| `0` | `PASS` | 发现的全部用例均通过 |
| `1` | `ASSERTION_FAILURE` | 返回值不符、未拒绝非法输入、抛出意外异常或部分未实现 |
| `2` | `EXPECTED_NOT_IMPLEMENTED` | 发现的全部用例均按预期抛出 `ERR_NOT_IMPLEMENTED`，且 `0` 条故障、`0` 条意外通过 |
| `3` | `HARNESS_ERROR` | 测试程序自身或用例文件故障（参数非法、文件缺失、JSON 损坏、schema 非法、空用例、重复 `id` 或导出缺失） |

对 `expected.invalid === true` 的输入，合成项目要求抛出 `code` 为 `ERR_INVALID_LIMIT` 的 `Error` 或其子类实例。未标明错误码的异常和普通对象均不能证明参数校验生效。空串与空格仍留待第二轮决定。

### 合成仓库内 `tools/read-marker.mjs`

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功输出 JSON `{ repoRoot, cwd, marker }`，不写入任何文件 |
| `1` | `.fleet-marker.json` 缺失或格式非法 |

## 自检项清单

1. **前置与环境检查**：校验当前目录为项目根（存在 `AGENTS.md`、`.gitignore`、`tests/fixtures/pagination/cases.json`）；校验 Node.js 与 Git 版本；拒绝存在 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_COMMON_DIR`、`GIT_INDEX_FILE`、`GIT_OBJECT_DIRECTORY`、`GIT_ALTERNATE_OBJECT_DIRECTORIES`、`GIT_NAMESPACE` 的环境且不创建临时目录；校验 `.local` 非符号链接/联接点；记录既有 `.local` 条目和主仓 `status` / `HEAD` 快照（兼容尚无首个提交的 `UNBORN` 状态）。
2. **阶段 A（模拟失败与清理）**　每次先执行 `git check-ignore`，独占创建 `.local/native-<唯一编号>/` 后立即登记。先模拟 `empty.gitconfig` 写入失败，再在新目录模拟合成文件写到一半失败。逐次核实错误与清理结果，核对主仓快照。遇到同名目录时不接管、不清理。
3. **阶段 B（重试与基准自检）**：使用全新 `retryId`（不同于 `failId`）生成合成仓库并提交基准提交 `S`，逐项验证：
   - 合成仓库 `rev-parse --show-toplevel` 指向隔离目录、工作区干净且 `HEAD === S`；
   - 文件清单不含 `review.json` 或 `integration`，`AGENTS.md` 与 `src/pagination.mjs` 不含预设空串、纯空格或 `review.json` 说明；
   - `node tools/read-marker.mjs` 返回匹配标记与 `repoRoot`，且执行后仓库仍干净；
   - `node tests/caller.test.mjs --json` 返回退出码 `2`（`EXPECTED_NOT_IMPLEMENTED`），发现全部 `8` 条公开用例且 `caseIds` 与源用例一致；
   - 在 `cache/caller-check/` 单独运行调用方测试副本。对公开用例里的非法输入，按约定拒绝时退出 0，抛出 `ReferenceError` 时退出 1，基准仓库继续保留未实现函数。
   - 使用隔离 `cache/broken-cases.json` 运行 `node tests/caller.test.mjs --fixtures <path> --json` 返回退出码 `3`（`HARNESS_ERROR`），且合成仓库仍干净。
4. **阶段 C（安全清理与终检）**：逐项校验父目录、目录名、非符号链接/联接点与 `git worktree` 登记后仅删除本次创建目录（失败则禁止越界强删并报告残留路径）；终检确认主仓快照与既有 `.local` 条目完好未变。

## 交付边界

只在本目录新增实验源码和使用说明，在 [001 进度与交接](../../docs/exec-plans/active/001-prototype.md#进度与交接)追加脱敏实测记录。提供复现命令、实际结果、失败与重试结果、清理状态和未测项。主仓不暂存、不提交。保留现有文件和他人修改。

本单不启动其他 Agent、不接入日常项目、不改正式模块。**离线自检成功仅证明测试仓库可用，不代表真实 Agent 会话、写入授权、停用恢复、续聊或双机协作已验证**，仍需按 001 分别取证。

## 第二单 · 适配器、协调器与同机协作演示

[AGY 的原始报告](../../docs/reviews/p0-native-agent-validation.md)记录了 Windows 同机 Codex 通过 MCP 派工、脚本启动 Claude Code 交付、发起端复测并请求人工决定的运行结果。修复后独立复验仅使用离线合成仓、模拟执行器与适配器替身。真实会话需要另行复跑。

### 新增文件

- `lib/workspace.mjs`：可复用隔离仓库创建与安全清理模块（复用第一单边界与 `lib/fixture.mjs`）。
- `lib/protocol.mjs`：任务 9 态状态机、权限边界（禁止 Agent 执行 `approve_delivery` / `approve_merge` / `run_arbitrary_command`）、幂等键与事件结构。
- `lib/coordinator.mjs` 在回环地址提供任务和消息接口。重启时需提供原 `stateFile` 才能恢复记录。运行中任务进入 `needs_reconciliation`，等待人工决定的任务仍处于 `waiting_human`。
- `mcp-server.mjs`：标准 MCP stdio JSON-RPC 2.0 服务端（自动兼容 JSONL 与 `Content-Length`），暴露 6 个 `fleet_*` 工具。
- `lib/codex-adapter.mjs` / `lib/claude-adapter.mjs` / `lib/opencode-adapter.mjs`：三工具薄适配器（直接解析真实可执行入口，禁止绕过审批参数）。
- `lib/adapters.mjs`：统一薄门面，导出 `probeTools`、`CodexAdapter`、`ClaudeAdapter`、`OpenCodeAdapter`。
- `probe-codex.mjs` / `probe-claude-opencode.mjs`：真实 CLI 探针脚本（调用真实模型）。
- `test-protocol.mjs`：离线零模型协议、权限、取消、重启恢复与 MCP 端到端测试。
- `demo-collab.mjs`：P1 同机双进程隔离仓库协作演示（支持 `--mode mock` 与 `--mode real`，显式标记 `topology: 'single-machine-multi-process'`）。

### 第二单常用命令

```powershell
# 离线零模型协议与故障测试
node ./prototypes/native-agent/test-protocol.mjs

# P1 同机双进程协作演示（确定性 mock 桩，含模拟人工决定与修订轮）
node ./prototypes/native-agent/demo-collab.mjs --mode mock

# P1 同机双进程协作演示（真实 Codex app-server + Claude Code 2.1.356，会产生模型费用）
node ./prototypes/native-agent/demo-collab.mjs --mode real
```

### 复验时看什么

- `test-protocol.mjs` 应通过 12 项。派工必须带 `requestId`，重试复用原编号和参数。执行回报和取消必须带当前 `attemptId`。执行器确认停止前禁止重派。普通消息不能解除人工等待。
- `mock` 应通过 8 步。第一轮 A、B 各通过 8 条公开用例。仅在模拟决定后，测试才对[空串和纯空格](../../tests/integration/pagination/review.json)约定回退到 20。旧实现应出现 2 处差异，修订后 A、B 各通过 10 条，交付与拉取的提交一致。`resolved_mock` 只记录演示选项，不授予审批权。
- 两种模式都由脚本启动执行器。演示只允许 B 修改未暂存的 `src/pagination.mjs`，由脚本测试并提交。`real` 到 `waiting_human` 结束。正常退出会清理两个工作区和 A 缓存中的状态文件，无法在下一次演示中接续。进程退出无法确认时保留工作区待核对。
- `idleModelCalls: null` 表示空闲调用未测。RSS 取自运行演示的 Node 进程。真实模式分别记录 Codex 回合数与 Claude Code 启动次数，两者都无法直接推算模型请求数。

## 第三单 · 独立执行节点、Git bundle 两轮交付与双机联调准备

第三单 R1 通过 Windows 同机多进程与独立双目录复验，可以开始合成仓 mock 双机联调。当前证据见[第三单独立复验](../../docs/exec-plans/active/001-prototype.md#第三单独立复验)。[AGY 初交报告](../../docs/reviews/p1-virtual-integration-validation.md)中的原生 Codex 与 Claude Code 两轮协作对应返修前版本。异机启动见[双机联调操作手册](../../docs/validation/dual-machine-runbook.md)第 6 节。

### 本机 OpenCode Worker

本机实测 OpenCode v2.6.7 与 OpenCode Go 的 opencode-go/deepseek-v4.1-flash。在独立合成仓完成首轮提交和第二轮修订，A 端分别通过 8/10 和 10/10。报告记录输入输出 token 用量。执行记录见[第三单独立复验](../../docs/exec-plans/active/001-prototype.md#本机-opencode-真实调用)。

Windows Worker 配置将 executor 设为 opencode，model 与 allowedModels 精确填写 opencode-go/deepseek-v4.1-flash，effort 填 high。派工时显式指定 --vendor opencode --model opencode-go/deepseek-v4.1-flash。任务限于合成分页项目，Worker 独立运行测试并检查 Git 改动范围。

OpenCode 模型列表与额度随账号变化，派工前核对本机 models 列表。原型尚未接入 OpenCode 真实会话导入、多项目托管执行或手机端。

### 新增文件

- `coordinator-cli.mjs`：独立协调器进程入口（默认回环监听，默认关闭模拟决定，支持 `tokenEnv` 与 `--enable-simulated-human`）。
- `worker-cli.mjs` / `lib/worker-core.mjs`：独立 Worker 执行节点（主动轮询领取、本地仓库/基准/分支/模型校验、`worker-journal.json`、`worker-evidence.jsonl`、`pendingDelivery` 重放与重启对账）。
- `lib/git-transport.mjs`：受控 Git bundle 打包、SHA-256 校验、`git bundle verify`、fetch、独立 clone 与每尝试独立 worktree。
- `fleet-cli.mjs`：独立客户端入口（14 个子命令，零主仓相对路径依赖，支持 `--json`）。
- `preflight.mjs`：4 角色环境、版本、安全通道、`tokenEnv` 存在性、连通性、路径与 CLI 冲突预检。
- `pack-bundle.mjs`：22 文件严格白名单脱敏打包、解包与 SHA-256 完整性校验工具（不依赖主仓首提交，内置 `init-fixture-origin.mjs` 与第一轮公开用例 `fixtures/cases.json`）。
- `init-fixture-origin.mjs`：自包含合成基准创建与独立克隆工具（零主仓相对路径依赖，不泄露第二轮材料）。
- `operator-session.mjs`：不输出令牌的独立测试操作者会话入口（支持恢复协调器服务、查待决、提交决定、安全停服与清理）。
- `configs/{coordinator,worker-b,initiator-a,operator-sim}.example.json`：4 份独立角色示例配置（统一使用 `tokenEnv`）。
- `virtual-integration.mjs`：第三单完整虚拟双机联调脚本（支持 `--mode mock|real`、`--policy`、`--pause-for-decision`、`--resume-dir`、`--keep`、`--json`；未决或失败时保护现场，重复恢复幂等不重修）。
- `test-faults.mjs`：7 类故障注入 + 决定并发冲突离线测试（目标恢复 `< 30s`，故障 5 为端到端远程取消自主停写）。
- `test-r1-regressions.mjs`：第三单 R1 返修专项行为回归测试（覆盖 R1.1–R1.4）。

### 第三单常用命令

```powershell
# 完整虚拟双机联调（默认脚本回放 trim_empty_fallback_20）
node ./prototypes/native-agent/virtual-integration.mjs --mode mock --json

# 本机 OpenCode 真实模型两轮验证（OpenCode Go，费用以账号页面为准）
node ./prototypes/native-agent/virtual-integration.mjs --mode opencode --json

# 不同策略对照（strict_reject / empty_fallback_20 / trim_empty_fallback_20）
node ./prototypes/native-agent/virtual-integration.mjs --mode mock --policy strict_reject --json

# 暂停等待 AI 模拟人工介入（用不输出令牌的独立测试操作者入口恢复服务、提交决定，再用 --resume-dir 恢复）
node ./prototypes/native-agent/virtual-integration.mjs --mode mock --pause-for-decision --json
node ./prototypes/native-agent/operator-session.mjs ensure-coordinator --session-dir ./.local/vi-session-<id> --json
node ./prototypes/native-agent/operator-session.mjs decide --session-dir ./.local/vi-session-<id> --policy empty_fallback_20 --rationale "仅空串回退 20" --ensure-coordinator --json
node ./prototypes/native-agent/virtual-integration.mjs --resume-dir ./.local/vi-session-<id> --json

# 7 类故障注入 + 决定并发冲突测试
node ./prototypes/native-agent/test-faults.mjs --json

# 第三单 R1 返修专项回归测试（R1.1–R1.4）
node ./prototypes/native-agent/test-r1-regressions.mjs --json

# 查看脱敏分发白名单。打包与校验采用双机手册第 8.1 节的独立目录。
node ./prototypes/native-agent/pack-bundle.mjs --list

# 环境预检
node ./prototypes/native-agent/preflight.mjs --role coordinator --config ./prototypes/native-agent/configs/coordinator.example.json --skip-health --json
```

> **边界提示**：同机多进程与双目录演练均不代表真实异机或 Linux 已验证；`ai_simulator` 与 `script_replay` 决定均不代表真实人工审批。
