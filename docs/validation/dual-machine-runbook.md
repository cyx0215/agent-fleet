# 双机联调操作手册（Windows A · Windows/Linux B）

2026-12-26 · 面向 `prototypes/native-agent/` 第三单原型。首轮只联调隔离合成仓和 mock 执行器。正式产品技术栈、协议、数据库、传输与分发许可均未拍板。

- **电脑 A（发起端）**：默认关闭后台接单，负责查节点、派工、通过认证 Git bundle 拉取交付、独立复测与提交待决事项。
- **电脑 B（协调器 + Worker）**：运行 `coordinator-cli.mjs` 与独立执行节点 `worker-cli.mjs`，主动领取任务并维护 `worker-journal.json`、`worker-evidence.jsonl`。
- **测试操作者（可选，仅隔离实验）**：仅在协调器显式开启 `enableSimulatedHuman=true` 时，对合成项目的契约选项提交 `ai_simulator` 决定，不代表真实人工批准。

> **验证边界**　Windows 同机双目录的复验记录见[当前计划](../exec-plans/active/001-prototype.md)。[初交报告](../reviews/p1-virtual-integration-validation.md)对应返修前版本。真实异机网络与 Linux B 尚未实测。

---

## 1. 前置要求与版本检查

| 项目 | 电脑 A（发起端） | 电脑 B（协调器 + Worker） | 说明 |
| --- | --- | --- | --- |
| 操作系统 | Windows（已测） | Windows（已测） / Linux（待真机复测） | 仅需 Node.js 与 Git，无全局 npm 依赖 |
| Node.js | `>= 18`（实测 `v24.22.1`） | `>= 18`（实测 `v24.22.1`） | 纯 ESM，零外部依赖 |
| Git | `>= 2.28`（实测 `2.56.0.windows.2`） | `>= 2.28`（实测 `2.56.0.windows.2`） | 需支持 `git init --initial-branch=main` 与 `git bundle` |
| 原生 Agent CLI（仅 `real` 模式） | Codex CLI `0.180.0`（走 `app-server --stdio`） | Claude Code `2.1.356` 或 Codex `0.180.0` | `mock` / 离线验证不需要登录或模型凭据 |
| 安全通道 | 可访问 B 的受控私网或 SSH 隧道 | 默认仅监听回环 `127.0.0.1` | 详见第 2 节 |

> [!WARNING]
> **Windows 已实测环境注意事项**：
> 1. **UTF-8 BOM 陷阱**：Windows PowerShell 5.1 的 `Set-Content -Encoding utf8` 会写入 UTF-8 BOM，导致 `coordinator-cli.mjs` 解析 JSON 报错。请用 Node.js 或 `[System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding $false))` 写入无 BOM UTF-8 配置。
> 2. **CLI 双版本冲突与全局 hook**：若本机同时存在 `D:\develop\NodeJS\claude.cmd`（`1.0.98`）与 `C:\nvm4w\nodejs\claude.cmd`（`2.1.356`），请在配置中显式指定 `claudeCommandPath`；若 `~/.claude/settings.json` 含 `rtk` PreToolUse hook，可能改写 Bash 命令触发权限白名单拦截（实测 `permissionDenialsCount: 4`），`preflight.mjs` 会主动告警。
> 3. **Codex 全局默认策略**：若 `~/.codex/config.toml` 默认含 `approval_policy="never"` / `sandbox_mode="danger-full-access"`，原型适配器已显式覆盖收紧；不要直接绕过适配器参数。
> 4. **分离进程与 Job Object**：在部分自动化执行宿主下，跨 shell 的 detached 进程可能被宿主 Job Object 回收；真机或人工终端下请独立开终端运行服务，或使用 `--resume-dir` 由持久化 `stateFile` 恢复。

---

## 2. 安全通道要求（默认禁止裸露外网）

- `coordinator-cli.mjs` **默认仅监听回环地址**（`127.0.0.1` / `localhost` / `::1`）。
- 真实双机联调优先使用已有 SSH 端口转发或受控私网（Tailscale / WireGuard）：
  ```powershell
  # 在电脑 A 建立 SSH 本地端口转发（B 无需对公网或局域网裸露端口）
  ssh -N -L 127.0.0.1:18480:127.0.0.1:18480 <user>@<host-b>
  ```
- 若经私网直连非回环地址，协调器必须显式传 `--allow-non-loopback`（或配置 `allowNonLoopback: true`）并填写 `transportSecurity`；`preflight.mjs` 会直接阻断未确认的明文外网 HTTP。
- **凭据约束**：所有示例配置均通过 `tokenEnv` 引用环境变量名，禁止在配置文件、命令参数或共享日志中硬编码明文 token。
- **模拟人工决定约束**：协调器默认 `enableSimulatedHuman: false`；仅第三单隔离实验可显式开启。模拟决定**不能**授予工具权限、批准交付、合并分支或扩大授权。

---

## 3. 原型源码分发（无需主仓首提交）

当前主仓尚无首提交时，直接用 `pack-bundle.mjs` 从工作树按**严格 22 文件白名单**打包脱敏源码（自动剥离 `prototypes/native-agent/` 前缀，禁止包含 `.git/`、`.local/`、`docs/research/`、`tests/integration/`、`review.json`、`*.log`、`.env` 或明文凭据）。

### 3.1 打包、列表与校验命令

```powershell
# 查看 22 文件白名单清单
node ./prototypes/native-agent/pack-bundle.mjs --list

# 在项目根的独立 PowerShell 7 终端运行。先执行第 8.1 节，再查看以下校验值。
$bundleArchive
$pkg.archiveSha256
node ./prototypes/native-agent/pack-bundle.mjs --verify-dir $hostB --json
```

第 8.1 节会建立唯一的已忽略目录并校验两份解包结果。正式联调只分发归档，保留一份干净解包目录供 A 使用。通过可信通道单独核对归档摘要，接收端可用 `(Get-FileHash -LiteralPath $bundleArchive -Algorithm SHA256).Hash`。不要把第 8 节的临时端口和一次性身份用于双机。

### 3.2 最小白名单文件清单（22 个文件）

| 分类 | 文件（解包后相对路径） |
| --- | --- |
| 角色与基准入口（7） | `coordinator-cli.mjs`、`worker-cli.mjs`、`fleet-cli.mjs`、`mcp-server.mjs`、`preflight.mjs`、`pack-bundle.mjs`、`init-fixture-origin.mjs` |
| 第一轮公开用例（1） | `fixtures/cases.json`（仅 8 条公开用例，严禁包含第二轮 `review.json`） |
| 核心库（10） | `lib/protocol.mjs`、`lib/coordinator.mjs`、`lib/git-transport.mjs`、`lib/worker-core.mjs`、`lib/workspace.mjs`、`lib/fixture.mjs`、`lib/adapters.mjs`、`lib/codex-adapter.mjs`、`lib/claude-adapter.mjs`、`lib/opencode-adapter.mjs` |
| 示例配置（4） | `configs/coordinator.example.json`、`configs/worker-b.example.json`、`configs/initiator-a.example.json`、`configs/operator-sim.example.json` |

> 解包后各角色脚本与合成基准创建命令 `init-fixture-origin.mjs` 均可直接从目标目录运行（例如 `node ./init-fixture-origin.mjs`、`node ./fleet-cli.mjs`），**不依赖主仓任何隐藏相对路径**。

---

## 4. 四个角色与独立示例配置

示例配置位于 `prototypes/native-agent/configs/`（解包后位于 `./configs/`），全部使用 `tokenEnv` 引用环境变量名：

| 角色 | 运行位置 | 示例配置 | 环境变量 `tokenEnv` | 关键配置字段 |
| --- | --- | --- | --- | --- |
| 协调器 | 电脑 B | `configs/coordinator.example.json` | `FLEET_INITIATOR_TOKEN`、`FLEET_WORKER_B_TOKEN`、`FLEET_OPERATOR_SIM_TOKEN` | `host` (`127.0.0.1`)、`port` (`18480`)、`allowNonLoopback` (`false`)、`transportSecurity`、`stateFile`、`bundleDir`、`maxBundleBytes` (`10485760`)、`enableSimulatedHuman` (`false`)、`nodes`、`tokens` |
| 执行节点（Worker B） | 电脑 B | `configs/worker-b.example.json` | `FLEET_WORKER_B_TOKEN` | `workerId`、`nodeId` (`node-b-win`)、`projectId`、`coordinatorUrl`、`runDir`、`pollIntervalMs` (`500`)、`executor` (`mock` \| `claude` \| `codex`)、`allowedModels`、`maxAttempts` (`3`)、`timeoutMs` (`180000`)、`protectedBranches`、`projectMappings`、`claudeCommandPath`、`codexPath` |
| 发起端（Initiator A） | 电脑 A | `configs/initiator-a.example.json` | `FLEET_INITIATOR_TOKEN` | `actorId`、`projectId`、`coordinatorUrl`、`runDir`、`repoDir`、`allowedCleanupRoot`（默认不持有任何审批或模拟决定权限） |
| 测试操作者（Operator Sim） | 隔离实验端 | `configs/operator-sim.example.json` | `FLEET_OPERATOR_SIM_TOKEN` | `actorId`、`actorType` (`ai_simulator`)、`projectId`、`coordinatorUrl`、`defaultMode` (`ai_simulator`)、`allowSimulatedDecision` (`false`) |

**Windows / Linux 路径对照示例**：

- Windows：`stateFile: "./state/coordinator-state.json"` 或 `"E:/fleet-run/coord/coordinator-state.json"`；`projectMappings["fixture/pagination"]: "./origin/fixture-pagination.git"`；`claudeCommandPath: "C:\\nvm4w\\nodejs\\claude.cmd"`。
- Linux：`stateFile: "/var/lib/agent-fleet/coordinator-state.json"`；`runDir: "/var/lib/agent-fleet/worker-b"`；`projectMappings["fixture/pagination"]: "/srv/git/fixture-pagination.git"`。

---

## 5. 环境预检（`preflight.mjs`）

启动各角色前先运行预检。任一阻断项失败会返回退出码 `1` 并列出原因；`tokenEnv` 只检查是否已设置，**绝不打印变量值**。

```powershell
# 精确用法
node ./preflight.mjs --role coordinator|worker|initiator|operator [--config <path>] [--url <url>] [--token-env <NAME>] [--repo-id <id>] [--base-commit <sha>] [--skip-health] [--json]

# 电脑 B（协调器尚未启动时可加 --skip-health）
node ./preflight.mjs --role coordinator --config ./coordinator.json --skip-health --json
node ./preflight.mjs --role worker --config ./worker-b.json --repo-id fixture/pagination --base-commit <40-char-S> --json

# 电脑 A（隧道或协调器就绪后）
node ./preflight.mjs --role initiator --config ./initiator-a.json --json
```

检查内容包括：Node `>= 18`、Git `>= 2.28`、配置明文凭据警告、`claude`/`codex`/`opencode` 探测（含旧版 PATH 冲突与 `rtk` hook 警告）、非回环安全通道策略、`tokenEnv` 存在性、协调器 `/health` 连通性、项目映射/基准提交可取性、运行目录非符号链接且可写。

---

## 6. 最短启动步骤（电脑 B 与电脑 A）

1. 两端各准备独立空目录。按第 3 节生成分发包，通过已有可信通道传递，先与发送端核对归档 SHA-256，再解包。接收端没有主仓时，在空目录用 `tar -xzf <已核对的归档绝对路径>` 解包，再运行 `node ./pack-bundle.mjs --verify-dir . --json`。归档方式需要两端有 `tar`。校验失败立即停止。
2. 按第 8.2 节在 B 包目录执行生成命令。A 通过安全通道接收 `base-s.bundle` 到 `./incoming/`，独立核对 B 给出的 `$S` 和 `$baseSha` 后在 A 包目录执行克隆命令。跨机时跳过同机复制和切换目录的语句。不要传 B 的状态或工作目录。
3. 从各自的 `configs/` 复制示例到包根目录，去掉文件名中的 `.example`。首轮保留默认回环地址、端口 18480、mock 和关闭模拟决定的设置。以下尖括号为占位符，令牌通过受控方式注入各自终端。协调器持有三项独立随机值，Worker 仅持有 B 的值，A 仅持有发起端的值。没有可信通道时停止。

### 6.1 电脑 B（先起协调器，再起 Worker）

```powershell
# 终端 1：设置环境变量（示例为 PowerShell，Linux 用 export）并启动协调器
$env:FLEET_INITIATOR_TOKEN = "<strong-random-token-a>"
$env:FLEET_WORKER_B_TOKEN = "<strong-random-token-b>"
$env:FLEET_OPERATOR_SIM_TOKEN = "<strong-random-token-sim>"
node ./preflight.mjs --role coordinator --config ./coordinator.json --skip-health --json
if ($LASTEXITCODE) { throw '协调器预检失败' }
node ./coordinator-cli.mjs --config ./coordinator.json --json
# 就绪会输出单行 JSON: {"ok":true,"event":"coordinator.ready","url":"http://127.0.0.1:18480",...}

# 终端 2：启动独立 Worker B（长驻轮询；加 --once 只跑一轮）
$env:FLEET_WORKER_B_TOKEN = "<strong-random-token-b>"
# 新终端先把 $S 设为上一步生成的 40 位基准提交
node ./preflight.mjs --role worker --config ./worker-b.json --repo-id fixture/pagination --base-commit $S --json
if ($LASTEXITCODE) { throw '执行端预检失败' }
node ./worker-cli.mjs --config ./worker-b.json --json
```

`coordinator-cli.mjs` 可选参数：`--port <n>`、`--host <addr>`、`--allow-non-loopback`、`--enable-simulated-human`、`--json`。  
`worker-cli.mjs` 可选参数：`--once`、`--url <url>`、`--poll-interval-ms <ms>`、`--mock-fault <name>`、`--json`。

### 6.2 电脑 A（发起端最短流程）

```powershell
# 1. （跨机时）先建立 SSH 本地端口转发隧道
# ssh -N -L 127.0.0.1:18480:127.0.0.1:18480 <user>@<host-b>

# 2. 设置发起端凭据并预检
$env:FLEET_INITIATOR_TOKEN = "<strong-random-token-a>"
node ./preflight.mjs --role initiator --config ./initiator-a.json --base-commit $S --json
if ($LASTEXITCODE) { throw '发起端预检失败' }

# 3. 查节点
node ./fleet-cli.mjs nodes --config ./initiator-a.json --json

# 4. 派工（节点 B 离线时可传 --offline-policy queue 入队等待）
node ./fleet-cli.mjs delegate --config ./initiator-a.json `
  --request-id req-v1-001 --task-id task-pagination-v1 `
  --node node-b-win --repo-id fixture/pagination `
  --base-commit $S --branch codex/task-pagination-v1 `
  --offline-policy queue --objective "Implement parseLimit v1 contract" --json

# 5. （可随时退出 A 后再重开）按原任务号查结果并拉取认证 Git bundle
$delivery = node ./fleet-cli.mjs result --config ./initiator-a.json --task-id task-pagination-v1 --json | ConvertFrom-Json
if ($delivery.state -ne 'completed') { throw "尚无有效交付，按原任务号查询并核对状态 $($delivery.state)" }
$H1 = $delivery.result.commitSha
node ./fleet-cli.mjs fetch-delivery --config ./initiator-a.json `
  --bundle-id $delivery.result.bundleId --repo ./initiator-a-run/repo `
  --expected-commit $H1 --target-ref refs/remotes/fleet/h1 --json
if ($LASTEXITCODE) { throw '交付校验失败' }
node ./fleet-cli.mjs observe-review --config ./initiator-a.json --repo ./initiator-a-run/repo --commit $H1 --json
# 确认 commitSha 等于 H1，publicTest.exitCode 为 0，passedCount 和 discoveredCount 均为 8
```

### 6.3 独立测试操作者（可选，仅隔离实验）

协调器必须显式带 `--enable-simulated-human` 启动，且操作者使用 `actorType: "ai_simulator"` 对应 token：

```powershell
$env:FLEET_OPERATOR_SIM_TOKEN = "<strong-random-token-sim>"
node ./fleet-cli.mjs decisions --config ./operator-sim.json --status pending_human --json
node ./fleet-cli.mjs decide --config ./operator-sim.json `
  --decision-id <dec-id> --task-id <task-id> --attempt-id <attempt-id> `
  --impl-commit <40-char-H1> --expected-version 2 `
  --policy trim_empty_fallback_20 --mode ai_simulator `
  --request-id req-dec-001 --rationale "兼容空串与纯空格回退 20" --json
```

---

## 7. 常用运维与联调命令

### 7.1 项目根目录离线验证命令（零模型、零网络）

```powershell
# 基线 3 命令
node ./prototypes/native-agent/self-check.mjs
node ./prototypes/native-agent/test-protocol.mjs
node ./prototypes/native-agent/demo-collab.mjs --mode mock --json

# 第三单完整虚拟双机联调（默认脚本回放 trim_empty_fallback_20）
node ./prototypes/native-agent/virtual-integration.mjs --mode mock --json
# 策略对照（strict_reject / empty_fallback_20 / trim_empty_fallback_20）
node ./prototypes/native-agent/virtual-integration.mjs --mode mock --policy strict_reject --json
# 暂停等待真实 AI 模拟人工介入（不输出令牌；用独立测试操作者入口恢复服务、提交决定，再 --resume-dir 继续）
node ./prototypes/native-agent/virtual-integration.mjs --mode mock --pause-for-decision --json
node ./prototypes/native-agent/operator-session.mjs ensure-coordinator --session-dir ./.local/vi-session-<id> --json
node ./prototypes/native-agent/operator-session.mjs decisions --session-dir ./.local/vi-session-<id> --ensure-coordinator --json
node ./prototypes/native-agent/operator-session.mjs decide --session-dir ./.local/vi-session-<id> --policy empty_fallback_20 --rationale "仅空串回退 20，纯空格拒绝" --ensure-coordinator --json
node ./prototypes/native-agent/virtual-integration.mjs --resume-dir ./.local/vi-session-<id> --json

# 7 类故障注入 + 决定并发冲突测试（恢复目标 < 30s）
node ./prototypes/native-agent/test-faults.mjs --json

# 第三单 R1 返修专项回归测试（覆盖 R1.1–R1.4 全部行为回归）
node ./prototypes/native-agent/test-r1-regressions.mjs --json
```

> `virtual-integration.mjs` 完整参数：`[--mode mock|real] [--policy strict_reject|empty_fallback_20|trim_empty_fallback_20] [--pause-for-decision] [--resume-dir <dir>] [--keep] [--json]`（`--pause-for-decision` 与 `--resume-dir` 互斥）。  
> `test-faults.mjs` 完整参数：`[--json] [--keep]`。

### 7.2 `fleet-cli.mjs` 全部子命令速查

通用可选参数：`[--config <path>] [--url <url>] [--token-env <NAME>] [--http-timeout-ms <ms>] [--json]`。非 2xx 返回非零退出码并输出错误码。

| 子命令 | 主要参数 |
| --- | --- |
| `nodes` | 无额外必填参数 |
| `delegate` | `--request-id --node --repo-id --base-commit --objective`；可选 `--task-id --parent-task-id --root-task-id --offline-policy reject\|queue --contract-version --vendor --model --branch --test-bundle-id --test-commit --decision-id --expected-files --timeout-ms --max-attempts --allowed-models --mock-fault` |
| `task` | `--task-id` |
| `result` | `--task-id` |
| `message` | `--task-id --message-id --to --body`；可选 `--contract-version --commit-sha --reply-to --kind --request-id` |
| `fetch-delivery` | `--bundle-id --repo`；可选 `--expected-commit --expected-sha256 --target-ref --worktree --out` |
| `observe-review` | `--repo`；可选 `--commit --review-cases --skip-public --out`（未决前输出 `judged: false`，不判 pass/fail） |
| `request-decision` | `--task-id --summary`；可选 `--attempt-id --impl-commit --observations-file --options-file --decision-id --request-id` |
| `decisions` | 可选 `--task-id --status` |
| `decide` | `--decision-id --policy --rationale --request-id`；可选 `--task-id --attempt-id --impl-commit --expected-version --mode ai_simulator\|script_replay` |
| `publish-test-v2` | `--task-id --repo --policy --review-cases`；可选 `--attempt-id --project-id --base-commit --branch --out --keep-worktree` |
| `verify-v2` | `--repo --impl-commit --test-commit`；可选 `--compare-commit --worktree --keep-worktree --test-files` |
| `cancel` | `--task-id --attempt-id`；可选 `--stop-confirmed --reason --request-id` |
| `cleanup` | `--target`；可选 `--allowed-root`（越界返回 `ERR_CLEANUP_DENIED`） |

### 7.3 停止、恢复与安全清理

- **停止服务**：向 `coordinator-cli.mjs` / `worker-cli.mjs` 发送 `SIGINT` / `SIGTERM`（终端 Ctrl+C）。Worker 会停止轮询并清理托管子进程树。
- **协调器重启恢复**：使用**原 `stateFile`** 重新启动 `coordinator-cli.mjs`；原 `waiting_human` 与已决 `humanDecisions` 保持原状不重放，原 `starting`/`running`/`waiting_approval` 且未确认停止的任务转为 `needs_reconciliation`。
- **Worker 重启对账**：Worker 启动前自动检查 `runDir/worker-journal.json`；若有未完成记录则上报 `/v1/worker/attempts/:attemptId/reconcile` 冻结为 `needs_reconciliation`，若有 `pendingDelivery` 则同号重放 `/deliver`（不重复启动执行器）。
- **安全清理**：先确认所有服务已停止、无未交付工作，再通过 `fleet-cli.mjs cleanup --target <本次目录> --allowed-root <允许根目录> --json` 清理；无法确认停写时保留现场并人工核对。

---

## 8. 同机双目录演练步骤（可直接复制，零主仓相对路径依赖）

在接入第二台电脑前，可在项目根打包并在两个完全独立的目录中完成一轮端到端演练。**A 与 B 各自持有同一基准提交 `S` 的独立来源（B 用本地 bare 源，A 从校验后的 `base-s.bundle` 独立 clone），第一轮绝不泄露任何第二轮 `review.json` 材料，解包后全程不引用主仓任何相对路径。**

在项目根目录开一个独立的 PowerShell 7 终端，按顺序执行。命令只设置当前进程的临时目录和一次性凭据。若任一步失败，先停止此次协调器，保留现场排查，再按第 7.3 节处理。完成后关闭实验终端。

### 8.1 打包并分别解包校验到独立目录 A 与 B

```powershell
$ErrorActionPreference = 'Stop'
$runId = [guid]::NewGuid().ToString('N').Substring(0,12)
$project = (Get-Location).Path
$localRoot = Join-Path $project '.local'
$dryRoot = Join-Path $localRoot "dryrun-$runId"
$hostA = Join-Path $dryRoot 'host-a'
$hostB = Join-Path $dryRoot 'host-b'
$bundleArchive = Join-Path $dryRoot 'fleet-bundle.tar.gz'
$coordProc = $null
$verified = $false
git check-ignore -- ".local/dryrun-$runId/host-a"
if ($LASTEXITCODE -ne 0) { throw '未命中忽略规则' }
if (!(Test-Path -LiteralPath $localRoot)) { New-Item -ItemType Directory -Path $localRoot | Out-Null }
if ((Get-Item -Force -LiteralPath $localRoot).LinkType) { throw '拒绝链接目录' }
New-Item -ItemType Directory -Path $dryRoot | Out-Null
$env:TEMP = $env:TMP = $env:TMPDIR = $dryRoot
$pack = './prototypes/native-agent/pack-bundle.mjs'
$pkg = node $pack --out $bundleArchive --json | ConvertFrom-Json
if ($LASTEXITCODE -or !$pkg.ok -or $pkg.fileCount -ne 22) { throw '打包失败' }
foreach ($dest in $hostA,$hostB) {
  $unpack = node $pack --unpack $dest --from $bundleArchive --verify --json | ConvertFrom-Json
  if ($LASTEXITCODE -or !$unpack.verified -or $unpack.fileCount -ne 22) { throw '分发包校验失败' }
}
```

### 8.2 用分发包准备同一基准 S 的独立来源

```powershell
Push-Location $hostB
try {
  $originInfo = node ./init-fixture-origin.mjs --out-origin ./origin/fixture-pagination.git --out-bundle ./origin/base-s.bundle --json | ConvertFrom-Json
  if ($LASTEXITCODE -or !$originInfo.ok) { throw '创建基准失败' }
  $S = $originInfo.baselineCommit
  $baseSha = $originInfo.bundleSha256
} finally { Pop-Location }

# 仅同机演练用这两行模拟基准分发。跨机时在 A 准备 incoming 并按第 6 节接收基准和校验值。
New-Item -ItemType Directory -Path "$hostA/incoming" | Out-Null
Copy-Item -LiteralPath "$hostB/origin/base-s.bundle" -Destination "$hostA/incoming/base-s.bundle"
Push-Location $hostA
try {
  $cloneInfo = node ./init-fixture-origin.mjs --clone-from ./incoming/base-s.bundle --expected-sha256 $baseSha --expected-commit $S --dest ./initiator-a-run/repo --json | ConvertFrom-Json
  if ($LASTEXITCODE -or !$cloneInfo.ok -or $cloneInfo.baselineCommit -ne $S) { throw 'A 基准不一致' }
} finally { Pop-Location }
```

### 8.3 隔离配置、协调器预检与就绪核对

```powershell
$tokenA = [guid]::NewGuid().ToString('N')
$tokenB = [guid]::NewGuid().ToString('N')
$env:FLEET_INITIATOR_TOKEN = $tokenA
$env:FLEET_WORKER_B_TOKEN = $tokenB
$env:FLEET_OPERATOR_SIM_TOKEN = [guid]::NewGuid().ToString('N')
$readyFile = Join-Path $dryRoot 'ready.jsonl'
Push-Location $hostB
try {
  $config = Get-Content ./configs/coordinator.example.json -Raw | ConvertFrom-Json
  $config.port = 0
  $config | ConvertTo-Json -Depth 12 | Set-Content ./coordinator.json -Encoding utf8NoBOM
  node ./preflight.mjs --role coordinator --config ./coordinator.json --skip-health --json
  if ($LASTEXITCODE) { throw '协调器预检失败' }
  $coordProc = Start-Process -FilePath node -ArgumentList './coordinator-cli.mjs','--config','./coordinator.json','--json' -WorkingDirectory $hostB -PassThru -WindowStyle Hidden -RedirectStandardOutput $readyFile -RedirectStandardError "$dryRoot/coord.err"
  $limit = [datetime]::UtcNow.AddSeconds(10)
  do {
    if ($coordProc.HasExited -or [datetime]::UtcNow -gt $limit) { throw '协调器未就绪' }
    Start-Sleep -Milliseconds 100
    $line = Get-Content -LiteralPath $readyFile -TotalCount 1
  } until ($line -match '}$')
  $ready = $line | ConvertFrom-Json
  if ($ready.event -ne 'coordinator.ready' -or $ready.pid -ne $coordProc.Id -or $ready.url -ne "http://127.0.0.1:$($ready.port)") { throw '协调器实例异常' }
  $health = Invoke-RestMethod "$($ready.url)/health" -TimeoutSec 3 -NoProxy
  if (!$health.ok -or !$ready.instanceId -or $health.instanceId -ne $ready.instanceId) { throw '健康检查失败' }
} finally {
  Pop-Location
  $env:FLEET_OPERATOR_SIM_TOKEN = $env:FLEET_WORKER_B_TOKEN = $env:FLEET_INITIATOR_TOKEN = $null
}
foreach ($pair in @(@($hostA,'initiator-a'),@($hostB,'worker-b'))) {
  $dir,$role = $pair
  $config = Get-Content "$dir/configs/$role.example.json" -Raw | ConvertFrom-Json
  $config.coordinatorUrl = $ready.url
  $config | ConvertTo-Json -Depth 12 | Set-Content "$dir/$role.json" -Encoding utf8NoBOM
}
```

### 8.4 A 离线排队、B 接单、A 独立复测

```powershell
Push-Location $hostA
try {
  $env:FLEET_INITIATOR_TOKEN = $tokenA
  node ./preflight.mjs --role initiator --config ./initiator-a.json --base-commit $S --json
  if ($LASTEXITCODE) { throw 'A 预检失败' }
  $queued = node ./fleet-cli.mjs delegate --config ./initiator-a.json --request-id "req-dry-$runId" --task-id "task-dry-$runId" --node node-b-win --repo-id fixture/pagination --base-commit $S --branch "codex/dryrun-$runId" --offline-policy queue --objective "Implement parseLimit v1 public contract only" --json | ConvertFrom-Json
  if ($LASTEXITCODE -or $queued.task.state -ne 'queued') { throw '离线排队失败' }
} finally { $env:FLEET_INITIATOR_TOKEN = $null; Pop-Location }

Push-Location $hostB
try {
  $env:FLEET_WORKER_B_TOKEN = $tokenB
  node ./preflight.mjs --role worker --config ./worker-b.json --repo-id fixture/pagination --base-commit $S --json
  if ($LASTEXITCODE) { throw 'B 预检失败' }
  $workerRes = node ./worker-cli.mjs --config ./worker-b.json --once --json | Select-Object -Last 1 | ConvertFrom-Json
  if ($LASTEXITCODE -or !$workerRes.ok) { throw '执行失败' }
  $evidence = Get-Content ./worker-b-run/worker-evidence.jsonl | ForEach-Object { $_ | ConvertFrom-Json }
  $startCount = @($evidence | Where-Object { $_.phase -eq 'executor_started' }).Count
  if ($startCount -ne 1) { throw '执行次数异常' }
} finally { $env:FLEET_WORKER_B_TOKEN = $null; Pop-Location }

Push-Location $hostA
try {
  $env:FLEET_INITIATOR_TOKEN = $tokenA
  $delRes = node ./fleet-cli.mjs result --config ./initiator-a.json --task-id "task-dry-$runId" --json | ConvertFrom-Json
  if ($LASTEXITCODE -or $delRes.state -ne 'completed') { throw '交付未完成' }
  $H1 = $delRes.result.commitSha
  $bundleId = $delRes.result.bundleId
  $fetch = node ./fleet-cli.mjs fetch-delivery --config ./initiator-a.json --bundle-id $bundleId --repo ./initiator-a-run/repo --expected-commit $H1 --target-ref "refs/fleet/deliveries/task-dry-$runId" --json | ConvertFrom-Json
  if ($LASTEXITCODE -or !$H1 -or $fetch.commitSha -ne $H1) { throw '交付提交校验失败' }
  $obs = node ./fleet-cli.mjs observe-review --config ./initiator-a.json --repo ./initiator-a-run/repo --commit $H1 --json | ConvertFrom-Json
  if ($LASTEXITCODE -or $obs.commitSha -ne $H1 -or $obs.publicTest.exitCode -ne 0 -or $obs.publicTest.discoveredCount -ne 8 -or $obs.publicTest.passedCount -ne 8) { throw '独立复验失败' }
  $verified = $true
  "task-dry-$runId S=$S H1=$H1 starts=$startCount PASS 8/8"
} finally { $env:FLEET_INITIATOR_TOKEN = $null; Pop-Location }
```

### 8.5 停止服务与安全清理

```powershell
if ($coordProc -and !$coordProc.HasExited) { Stop-Process -InputObject $coordProc }
if ($coordProc -and !$coordProc.WaitForExit(5000)) { throw '协调器未退出，保留现场' }
if (!$verified -or $runId -notmatch '^[0-9a-f]{12}$' -or $dryRoot -ne (Join-Path $localRoot "dryrun-$runId") -or $localRoot -ne (Join-Path (Get-Location).Path '.local')) { throw '未验收或目录不匹配，保留现场' }
# cleanup 会检查链接边界并先解除本次目录内的 Git worktree
node ./prototypes/native-agent/fleet-cli.mjs cleanup --target $dryRoot --allowed-root $localRoot --json
if ($LASTEXITCODE -or (Test-Path -LiteralPath $dryRoot)) { throw '清理不完整' }
```

---

## 9. 常见故障排查

| 现象 / 错误码 | 可能原因 | 排查与处置 |
| --- | --- | --- |
| `ERR_COORDINATOR_UNREACHABLE` | 协调器未启动、端口不匹配或 SSH 隧道中断 | 核对 B 上协调器状态和 `/health`；本地工具仍可独立运行 |
| `needs_reconciliation` | Worker 异常退出、协调器重启时尚有运行中任务、或取消未确认停写 | **禁止盲目重派**；先核查 `worker-journal.json`、`worker-evidence.jsonl`、子进程与工作树提交 |
| `409 ERR_IDEMPOTENCY_CONFLICT` | 同 `requestId` 但请求参数不一致 | 新请求更换 `requestId`，重发原请求须保持参数完全一致 |
| `409 ERR_ACTIVE_WRITER_EXISTS` | 仍有活跃写入者或停写未确认 | 等待原执行器交付或确认停写后再处理，禁止双写 |
| `409 ERR_ATTEMPT_ALREADY_CLAIMED` / `409 ERR_STALE_ATTEMPT` | 两个 Worker 竞争同一尝试，或旧尝试迟到回报 | 属正常防双写保护；核对当前活跃 `attemptId` |
| `ERR_BUNDLE_SHA_MISMATCH` / `ERR_BUNDLE_VERIFY_FAILED` / `ERR_COMMIT_MISMATCH` / `ERR_BUNDLE_NOT_FOUND` | Git bundle 损坏、摘要篡改或提交不匹配 | 拒绝本次证据，重新上传或核对 `bundleId` |
| `403 ERR_SIMULATED_HUMAN_DISABLED` / `ERR_FORBIDDEN_ACTOR` / `ERR_AGENT_APPROVAL_FORBIDDEN` | 默认关闭模拟决定、身份不匹配或尝试越权审批字段 | 仅隔离实验显式启用 `--enable-simulated-human` 并使用 `ai_simulator` token |
| `409 ERR_VERSION_CONFLICT` / `ERR_DECISION_ALREADY_RESOLVED` | 乐观锁版本过期或决定已被并发解决 | 重新 `decisions` 查询最新状态与 `version` |
| `403 ERR_TOKEN_REVOKED` | token 已被管理员撤销 | 签发新身份并核查撤销原因，旧授权不可复用 |
| `ERR_MODEL_NOT_ALLOWED` / `ERR_PROTECTED_BRANCH` / `ERR_BASE_COMMIT_MISSING` / `ERR_TEST_CASES_MISSING` | 模型不匹配、尝试直写 `main`/`master`、基准提交不存在或用例缺失 | Worker 在写入前已拒绝；修正请求参数后重新发起 |
| `ERR_CLEANUP_DENIED` | 清理目标越出允许根目录或存在非法边界 | 核对 `--target` 与 `--allowed-root` 绝对路径及符号链接 |
| `coordinator-cli.mjs` JSON 解析失败 | PowerShell 5.1 `Set-Content -Encoding utf8` 写入了 UTF-8 BOM | 改用 Node.js 或 `New-Object System.Text.UTF8Encoding $false` 重写配置 |
| Claude 报 `permissionDenialsCount` 或版本不对 | PATH 命中旧版 `1.0.98` 或全局 `rtk` hook 改写 Bash | 跑 `preflight.mjs` 确认命中路径，必要时显式设置 `claudeCommandPath` |
| Codex `exec` 模式下 MCP 被取消 | `codex exec` 无交互式 MCP 审批通道 | 使用 `codex app-server --stdio` 精确审批，禁用绕过参数 |
| `preflight.mjs` 退出码 `1` | 工具版本不足、明文外网 HTTP、缺 `tokenEnv`、路径不存在 | 按输出 `checks[]` 中失败项逐条修复后复跑 |
