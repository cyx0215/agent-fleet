# 第三单验收报告：独立执行节点、AI 模拟介入与双机联调准备

2026-12-26 · Windows 11 本机隔离验证。本报告汇总第三单（[任务书](../exec-plans/active/001-03-virtual-integration.md)）的独立复验与实测证据。正式产品技术栈、协议、数据库与分发许可均未拍板。

---

## 1. 直接结论：现在能否让另一台电脑加入真实双机联调？

**还不能无条件宣布真实双机联调就绪；但原型已具备“受控开始双机试跑”的条件——前提是先补齐安全通道与目标机前置校验。**

本轮已在 Windows 同机多进程拓扑（`topology: single-machine-multi-process`）下完成独立 Worker、受控 Git bundle 两轮交付、7 类故障注入 + 决定并发冲突、AGY 真实 AI 模拟介入、打包解包双目录独立演练，以及一次受控的真实 Codex + Claude Code 两轮协作。**在另一台电脑正式加入并宣称“真实双机通过”之前，仍缺少以下条件：**

1. **真实异机网络与安全通道未测**：SSH 端口转发隧道或私网（Tailscale/WireGuard）尚未在两台物理机上端到端验证；本机 WSL 2 / Docker 均为停止状态，未完成跨隔离环境实测。
2. **Linux B 节点未测**：目前全部运行均为 Windows 11（`win32`）；Linux 路径、权限、信号与进程树停写行为仍属未验证。
3. **真实人工审批未测**：本轮 `ai_simulator` 与 `script_replay` 仅验证隔离实验中的契约选择协议与防伪护栏，**不能**替代真实人工审批。
4. **正式产品能力尚缺**：原型无原生 TLS 终止、无受保护远端合并（P4）、无常驻守护进程与独立 Windows/Android 客户端（P5），也未完成 15 分钟空闲开销与长稳采样。
5. **节点环境护栏依赖预检**：Windows 存在 Claude 双版本冲突（`1.0.98` vs `2.1.356`）、全局 `rtk` PreToolUse hook、Codex 全局危险默认策略与 PowerShell 5.1 UTF-8 BOM 陷阱；新电脑接入前须先跑 `preflight.mjs`。
6. **空闲模型调用数未直接观测**：协议与脚本现诚实输出 `idleModelCalls: null`（未测），不伪造为 `0`。

---

## 2. 证据分类标签说明

| 标签 | 含义 |
| --- | --- |
| `实际测试` | 真实进程、真实 HTTP 回环、真实 Git 仓库/bundle 与实际测试命令执行结果（本报告严格区分同机多进程与真实双机） |
| `AI 模拟` | 由 AGY/Gemini 在运行时读取当次实际观察值后，经独立测试操作者身份提交 `mode=ai_simulator` 决定（仅限合成项目契约选择） |
| `脚本回放` | 由测试脚本按预设 `--policy` 确定性提交 `mode=script_replay` 决定（用于一键离线回归） |
| `代码实现` | 源码与 `--help` / 接口存在，但对应真机或极端条件尚未实测 |
| `未验证能力` | 尚未在目标环境实测，严禁宣称通过 |

---

## 3. 环境与工具版本

| 工具 | 实测版本 / 状态 | 备注 |
| --- | --- | --- |
| 操作系统 | Windows 11 | 同机多进程拓扑，无真实第二台物理机 |
| Node.js | `v24.22.1` | 纯 ESM，零外部依赖 |
| Git | `git version 2.56.0.windows.2` | 支持 `init --initial-branch=main`、`worktree`、`bundle` |
| Codex CLI | `codex-cli 0.180.0` | `app-server --stdio`，实际模型 `gpt-6.3-astra`（自定义 provider） |
| Claude Code | `2.1.356` | 显式避开旧版 `D:\develop\NodeJS\claude.cmd`（`1.0.98`）；模型 `claude-opus-5-5` |
| WSL 2 / Docker | 只读探测：`Ubuntu`、`docker-desktop` 均为 `Stopped`；`docker info` 不可达 | 未改动任何系统设置，跨隔离环境标为 `未验证能力` |

---

## 4. 基线回归与本次独立复跑结果（零模型调用）

由 `@docs-verifier` 在收尾阶段独立复跑全部 5 条离线命令，均退出码 `0`、零回归、零残留、主仓快照未变：

| 命令 | 分类 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| `node ./prototypes/native-agent/self-check.mjs` | `实际测试` | `PASS` (exit 0) | 阶段 A 模拟失败已清理、配置写入失败回归通过、非法输入回归通过、阶段 B 基准 `S=75b8cb815d265a35b6fc3c0f1cd6252bfdc9f611`、8/8 公开用例 `exit 2`、损坏用例 `exit 3`、终检主仓未变 |
| `node ./prototypes/native-agent/test-protocol.mjs` | `实际测试` | `12/12 PASS` (exit 0) | `idleModelCalls: null`、`dispatchCount: 8`、`avgDispatchMs: 0.145`、`maxDispatchMs: 0.238`、`reconciledOnRestart: 2`、`rssBytes: 69672960`（≈66.45 MB，含测试进程） |
| `node ./prototypes/native-agent/demo-collab.mjs --mode mock --json` | `实际测试` + `脚本回放` | `overallOk: true` (exit 0) | `topology: single-machine-multi-process`、8/8 步全通；`waiting_human` 阻止双写（`409 ERR_ACTIVE_WRITER_EXISTS`）；`v2-mock` 修订后两端各 10/10；`idleModelCalls: null`、`rssMB: 62.8` |
| `node ./prototypes/native-agent/virtual-integration.mjs --mode mock --json` | `实际测试` + `脚本回放` | `ok: true` (exit 0, 14s) | `vi-session-eefd13e89094`：`S=3e1620be...` `H1=ba04ac04...` `T2=1e587dfc...` `H2=548c375a...`；离线 `queued` 0 启动 → V1 1 启动 → 重启 `308ms` + 无依赖任务完成(2) → 决定后重启 `317ms` → H1 测 T2 `8/10`(2 处) → H2 测 T2 `10/10 PASS`；`workerEvidenceStartsTotal: 3`、`cleaned: true` |
| `node ./prototypes/native-agent/test-faults.mjs --json` | `实际测试` | `8/8 PASS` (exit 0, 14s) | 7 类故障 + 决定并发冲突全部通过（恢复目标 `30000ms`，实测最大 `2994ms`）；`cleaned: true`、`mainRepoUnchanged: true` |

---

## 5. 受控 Git Bundle 两轮交付与独立 Worker 启动证据

| 批次 / 会话 | 分类 | 策略 | `S` / `H1` / `T2` / `H2`（前 8 位） | H1 测 T2 | H2 测 T2 | 重启恢复 (ms) | Worker 证据启动数 | 清理 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `vi-session-6455503e040a`（连续 #1） | `脚本回放` | `trim_empty_fallback_20` | `eb2cad35` / `61476252` / `6cbdbeaf` / `27660955` | `8/10` (2 处不符) | `10/10 PASS`（`+1` 行，`blob=e043646d`） | `336` / `326` | 离线 `0` → V1 `1` → 无关 `2` → 总 `3` | `true`（3 worktrees） |
| `vi-session-6dc661805615`（连续 #2） | `脚本回放` | `trim_empty_fallback_20` | `b46481b6` / `7bf4d1ef` / `5e59b2d8` / `7153a174` | `8/10` | `10/10 PASS` | `271` / `324` | 总 `3` | `true` |
| `vi-session-a76eba20eacd`（连续 #3） | `脚本回放` | `trim_empty_fallback_20` | `22842ba8` / `14b93d43` / `e801eaf4` / `64888341` | `8/10` | `10/10 PASS` | `294` / `315` | 总 `3` | `true` |
| `vi-session-eefd13e89094`（独立复跑） | `脚本回放` | `trim_empty_fallback_20` | `3e1620be` / `ba04ac04` / `1e587dfc` / `548c375a` | `8/10` (2 处不符) | `10/10 PASS`（`+1` 行，`blob=e043646d`） | `308` / `317` | 离线 `0` → V1 `1` → 无关 `2` → 总 `3` | `true`（3 worktrees） |
| `vi-session-941ecc70c529`（策略对照） | `脚本回放` | `strict_reject` | `83384e85` / `f1d528e7` / `d37e89ea` / `f1d528e7` | `10/10 PASS`（默认严格拒绝；合成回退对照抓出 2 处不符 `exit 1`） | `10/10 PASS`（`diffH1ToH2: ""`，`blob=6f470d9b`） | `317` / `257` | 总 `3` | `true` |
| `vi-session-257dfaa8992b`（AI 暂停恢复） | `AI 模拟` | `empty_fallback_20` | `cf2690b2` / `1e42c580` / `832927dd` / `e539d707` | `9/10` (1 处: `empty`) | `10/10 PASS`（`+1` 行，`blob=41774329`） | `372` / `297` | 离线 `0` → V1 `1` → 无关 `2` → 总 `3` | `true` |
| `vi-session-86eb969f0129`（真实双 Agent） | `实际测试` + `AI 模拟` | `trim_empty_fallback_20` | `560a8eac` / `805ac2ec` / `1aff458c` / `9f610f1d` | `8/10` (2 处: `empty`/`spaces`) | `10/10 PASS`（`+1/-1` 行，`blob=85cee801`） | `355` / `276` | 总 `2`（两轮独立新会话） | `true`（2 worktrees） |

**两种/三种决定策略对照证明**：

- `trim_empty_fallback_20`：H1（严格拒绝）对 `T2` 报 `8/10`（`empty`、`spaces` 两处不符），修订后 `H2` 达 `10/10`。
- `empty_fallback_20`：H1 对 `T2` 报 `9/10`（仅 `empty` 不符），修订后 `H2` 达 `10/10`。
- `strict_reject`：H1 本身已兼容（`10/10`），未伪造差异；**合成回退对照**被 `T2` 准确抓出 `2` 处不符（`exit 1 ASSERTION_FAILURE`），证明第二轮预期随决定真实改变。

---

## 6. AI 模拟介入 vs 脚本回放记录

| 维度 | `脚本回放`（如 `vi-session-eefd13e89094`） | `AI 模拟`（`vi-session-257dfaa8992b` / `vi-session-86eb969f0129`） | 真实人工审批 |
| --- | --- | --- | --- |
| 触发方式 | `virtual-integration.mjs` 按 `--policy` 自动提交 | `--pause-for-decision` 停在 `waiting_human`；AGY 读取 H1 实际观察值（`""` 与 `"   "` 均抛 `ERR_INVALID_LIMIT`）后亲手运行 `fleet-cli.mjs decide --mode ai_simulator` 提交结构化选项与理由，再 `--resume-dir` 继续 | — |
| 审计字段 | `simulatedHumanDecision=true`、`actorType=ai_simulator`、`decisionSource=script_replay` | `simulatedHumanDecision=true`、`actorType=ai_simulator`、`decisionSource=ai_simulator`、`status=resolved_simulated` | — |
| 状态 | `已通过（仅回归）` | `已通过（仅隔离实验）` | `未验证能力` |

---

## 7. 7 类故障注入与决定并发冲突（目标 `< 30,000ms`）

| 场景 | 分类 | 结果 | 恢复耗时（`@integration-tester` / 本次独立复跑） | 关键实测断言与错误码 |
| --- | --- | --- | --- | --- |
| 1. 派工或交付后丢回执幂等重发 | `实际测试` | `PASS` | `1980ms` / `1998ms` | 同号同参回放 `delegateReplayFlag=true`（`201`）；同号异参 `409 ERR_IDEMPOTENCY_CONFLICT`；交付丢回执重放后 `starts=1→1`，终态 `completed` |
| 2. 双 Worker 竞争同一尝试 + 旧尝试迟到回报 | `实际测试` | `PASS` | `9ms` / `10ms` | 竞争返回 `[200, 409] ERR_ATTEMPT_ALREADY_CLAIMED`；旧尝试交付 `409 ERR_STALE_ATTEMPT`；`resultStillNull=true` |
| 3. A 退出 + B 工作中 + 协调器短时重启 | `实际测试` | `PASS` | `1439ms`（重启 `314ms`）/ `1449ms`（重启 `302ms`） | 重启转 `needs_reconciliation`、`starts=1→1`、新 A CLI 按任务号找回记录 |
| 4. Worker 登记启动后交付前崩溃 | `实际测试` | `PASS` | `1092ms` / `2994ms` | 崩溃退出码 `137`；重启对账 `reconciled_frozen` → `needs_reconciliation`；禁重派 `409 ERR_ACTIVE_WRITER_EXISTS`、`starts=1→1` |
| 5. 取消未确认停写 + 撤销 token | `实际测试` | `PASS` | `1059ms` / `1060ms` | Agent 伪造 `stopConfirmed` 拒 `403`；未确认转 `needs_reconciliation`、禁改派 `409`；确认停写 `childAliveAfterStop=false` 转 `cancelled`；撤销后 `403 ERR_TOKEN_REVOKED` |
| 6. 错节点/基准/模型/路径/受保护分支/越权 | `实际测试` | `PASS` | `913ms` / `970ms` | `startsDelta=0`、`repoUnchanged=true`；拒绝码覆盖 `ERR_NODE_NOT_FOUND`、`ERR_INVALID_BASE_COMMIT`、`ERR_INVALID_REPO_ID`、`ERR_ARBITRARY_PATH_FORBIDDEN`、`ERR_AGENT_APPROVAL_FORBIDDEN`、`ERR_MODEL_NOT_ALLOWED`、`ERR_PROTECTED_BRANCH`、`ERR_BASE_COMMIT_MISSING` |
| 7. 篡改 bundle SHA-256 / 错提交 / 缺用例 | `实际测试` | `PASS` | `1352ms` / `1356ms` | 上传/校验/拉取/交付全拒（`ERR_BUNDLE_SHA_MISMATCH`、`ERR_COMMIT_MISMATCH`、`ERR_BUNDLE_VERIFY_FAILED`、`ERR_TEST_CASES_MISSING`、`ERR_BUNDLE_NOT_FOUND`）；`taskResultStillNull=true`；缺用例测试退出码 `3` |
| 8. 决定并发冲突 + 防护 | `实际测试` | `PASS` | `95ms` / `97ms` | 默认关闭 `403 ERR_SIMULATED_HUMAN_DISABLED`、伪造身份 `403 ERR_FORBIDDEN_ACTOR`、旧版本 `409 ERR_VERSION_CONFLICT`、过期尝试 `409 ERR_STALE_ATTEMPT`、错提交 `409 ERR_COMMIT_MISMATCH`、桌面+手机并发相反决定 `[200, 409] ERR_DECISION_ALREADY_RESOLVED` |

---

## 8. 联调期间发现并处理的真实问题

1. **`lib/worker-core.mjs` `runLoop()` 轮询定时器误用 `timer.unref?.()`（已修复）**：导致长驻 `worker-cli.mjs` 在首轮 `runOnce()` 返回后因事件循环为空直接 `exit 0`；已改为可取消的 ref 定时器并在 `stop()` 清理。
2. **PowerShell 5.1 `Set-Content -Encoding utf8` 写入 BOM（已写入手册警告）**：导致 JSON 解析失败；手册明确要求写无 BOM UTF-8。
3. **宿主 `run_command` Job Object 回收跨 shell detached 进程（已记录边界）**：`--resume-dir` 已通过原 `stateFile` 重启协调器验证决定持久化，真机须独立终端运行服务。
4. **Claude Code `permissionDenialsCount: 4`（环境观察）**：本机 `~/.claude/settings.json` 的 `rtk` hook 改写 Bash 导致白名单误拒，但 Claude 仍通过 `Edit`/`Write` 正确改动 `src/pagination.mjs`，Worker 独立测试验证通过。

---

## 9. 双目录手册演练与受控真实双 Agent 实测

### 9.1 双目录手册演练（`实际测试`，`single-machine-multi-process`）

- `pack-bundle.mjs` 打包 20 文件（`94,793 B` `.tar.gz`），解包至 `.local/dryrun-host-a` 与 `.local/dryrun-host-b` 并逐文件校验 SHA-256（`UNPACK_A=True`、`UNPACK_B=True`，零主仓相对路径依赖）。
- `preflight.mjs` 三角色全 `True`；`ORIGIN_S=908693b1...`。
- A 派工 `queued` → B `worker-cli --once` 交付 `H1=517759d5...`（`bnd-cd554cd2f2349381`）→ A `fetch-delivery` + `observe-review` 验证 `COMMIT_MATCH=True`、`8/8 PASS`、`WORKER_STARTS=1`；两目录已彻底清理。

### 9.2 真实 Codex + Claude Code 两轮协作（`vi-session-86eb969f0129`，`实际测试` + `AI 模拟`，**仍为同机多进程**）

- **Codex 发起端**（`codex-cli 0.180.0`，`app-server --stdio`，`gpt-6.3-astra`）：`threadId=01a2ae5c-b6f5-7fd2-84bc-3f7bdbf8b53e`，精确审批 `serverName === 'fleet'`（`approvalAuditCount=2`），调用 `fleet_list_nodes` 与 `fleet_delegate`（`offlinePolicy: queue`）。
- **Worker B 托管 Claude Code `2.1.356`**（`claude-opus-5-5`，`--effort low`）：
  - 第一轮（新会话 `bfae33d3-8340-483f-b161-43791539718f`）：`S=560a8eac...` → `H1=805ac2ec...`（`bnd-6e7879040c167a65`），`8/8 PASS`，`permissionDenialsCount=4`。
  - 观察与 AI 模拟介入：H1 对 `""` 和 `"   "` 均抛 `ERR_INVALID_LIMIT`；重启 `355ms` 待办 `dec-f04d3d1e7e78` 仍在；AGY 提交 `trim_empty_fallback_20`；恢复重启 `276ms` 无重派。
  - 第二轮（新会话 `b0fbe116-fefb-4a9d-9d54-85209f34178d`）：`T2=1aff458c...`（`bnd-370807b251e00a3f`）→ **H1 测 T2 失败 `8/10`（2 处）** → `H2=9f610f1d...`（`bnd-eea69f235bdc43b7`，`1 insertion(+), 1 deletion(-)`，`blob=85cee801`）→ **H2 测 T2 `10/10 PASS`**；第一轮历史保留，总启动数严格为 `2`，已彻底清理。

---

## 10. 资源与耗时分列（Fleet vs Agent）

| 归属 | 场景 / 角色 | 墙钟耗时 | Token / 费用 | 内存（RSS） | 空闲期模型调用 |
| --- | --- | --- | --- | --- | --- |
| **Fleet 控制面** | `test-protocol.mjs`（含测试进程） | `12/12` 单项 `2–452 ms`，平均调度 `0.145 ms` | 无模型 | `66.45 MB`（`69672960 B`） | `null`（未测） |
| **Fleet 控制面** | `demo-collab.mjs --mode mock`（协调器） | 平均调度 `0.948 ms`，最大 `1.66 ms` | 无模型 | `62.80 MB`（heap `11.41 MB`） | `null`（未测） |
| **Fleet 控制面** | 独立协调器重启恢复（各次实测） | `257–372 ms` | 无模型 | 未单列 | `null`（未测） |
| **Agent（真实）** | Codex 发起端（`vi-session-86eb969f0129`） | `21766 ms` | `78866 tokens`（in `78525` / cached `60834` / out `341` / reasoning `0`）；费用 **未测**（CLI 不上报） | 峰值 `154.4 MB` | — |
| **Agent（真实）** | Claude Code 第一轮（独立新会话） | `53835 ms` | `$0.318889` | 峰值 `131.9 MB` | — |
| **Agent（真实）** | Claude Code 第二轮（独立新会话，**非累计**） | `38412 ms` | `$0.334291`（两轮合计 `$0.653180`） | 峰值 `134.3 MB` | — |

> **口径声明**：`idleModelCalls: null` 表示尚未直接采集网络/网关级模型调用计数，不伪造为 `0`；两轮 Claude Code 均为独立新会话，故费用可直接相加；本轮未做 15 分钟空闲采样与长稳运行（`未验证能力`）。

---

## 11. 终检状态与未验证清单

- **终检状态**（独立复跑后）：
  - `.local/` 仅保留既有 `codex-subagent-diagnostic.md`（`2098 B`），无任何 `native-*`/`proto-*`/`collab-*`/`vi-session-*`/`faults-*`/`dryrun-*` 残留；
  - `git status --short --branch`：`## No commits yet on main`，`git diff --cached --stat` 为空（零暂存、零提交）；
  - 进程检查：仅存用户既有常驻应用（桌面 Codex / managed-daemon、Vite、Paseo、OpenCode desktop、MCP sidecars），无任何测试子进程遗留。
- **尚未验证清单**：真实双机跨网（SSH 隧道/私网）、Linux B 节点、WSL/Docker 跨隔离环境、真实人工审批、受保护远端合并（P4）、独立桌面与 Android 客户端（P5）、15 分钟空闲 RSS 与 `idleModelCalls` 直接观测、8–24 小时稳定性测试。

---

## 12. 电脑 A / B 最短启动步骤与下一位验收人独立复跑清单

详细步骤见[双机联调操作手册](../validation/dual-machine-runbook.md)。

- **电脑 B**：`pack-bundle.mjs --unpack` → 准备无 BOM `coordinator.json` / `worker-b.json` 与 `tokenEnv` → `preflight.mjs` → `coordinator-cli.mjs --config ./coordinator.json --json` → `worker-cli.mjs --config ./worker-b.json --json`。
- **电脑 A**：`pack-bundle.mjs --unpack` → 建立 SSH 隧道 `ssh -N -L 127.0.0.1:18480:127.0.0.1:18480 <user>@<host-b>` → 准备无 BOM `initiator-a.json` 与 `FLEET_INITIATOR_TOKEN` → `preflight.mjs --role initiator` → `fleet-cli.mjs nodes` / `delegate --offline-policy queue` / `result` / `fetch-delivery`。

**下一位验收人独立复跑清单**：

```powershell
node ./prototypes/native-agent/self-check.mjs
node ./prototypes/native-agent/test-protocol.mjs
node ./prototypes/native-agent/demo-collab.mjs --mode mock --json
node ./prototypes/native-agent/virtual-integration.mjs --mode mock --json
node ./prototypes/native-agent/virtual-integration.mjs --mode mock --policy strict_reject --json
node ./prototypes/native-agent/test-faults.mjs --json
node ./prototypes/native-agent/pack-bundle.mjs --list
git status --short --branch
Get-ChildItem -Force .local
```
