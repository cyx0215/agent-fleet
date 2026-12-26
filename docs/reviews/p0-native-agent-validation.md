# P0/P1 原生 Agent 接入与同机协作验证报告

2026-12-26 · Windows 11 本机隔离验证。本报告汇总 P0 原生会话基线、Path A（MCP 协作工具）、Path B（结构化托管执行）、离线协议故障测试与 P1 同机双进程协作演示（`mock` 与 `real`）的全部脱敏实测证据。正式产品技术栈、协议、数据库与分发许可均未拍板。

> **状态标签约定**：`已实测通过` / `部分通过` / `实测失败` / `环境阻塞` / `尚未验证` / `基于证据的推断`。

---

## 1. 结论摘要与目标达成度

**一句话结论**：在 Windows 本机隔离仓库中，**Codex（经 `app-server --stdio`）+ Fleet MCP 协调端 + Claude Code `2.1.356` 已跑通完整的 P1 同机双进程协作闭环**（派工 → 独立仓库实现并 8/8 通过 → 分支提交 → 查回交付 SHA → 本地 `git fetch` 复测 → 分歧处持久进入 `waiting_human`，绝不代人决策）。同时实测定位了 3 项关键工程事实与根因：`codex exec` 缺少交互式 MCP 审批通道、Claude Code 本机 PATH 旧版冲突与全局 `rtk` hook 改写命令、以及 `~/.codex/config.toml` 默认危险策略需显式覆盖。

| 验证维度 | 模式与拓扑 | 状态 | 说明 |
| --- | --- | --- | --- |
| P0 第一单：离线测试仓库与回归 | 离线合成仓 | `已实测通过` | `self-check.mjs` 复跑退出码 `0`，零回归 |
| 协议状态机、幂等、权限、取消、重启对账 | 离线零模型 (`test-protocol.mjs`) | `已实测通过` | `9/9` 用例全通过，空闲期模型调用 `0` |
| Codex 原生基线与 Path B (`app-server --stdio`) | 真实 CLI (`gpt-6.3-astra`) | `已实测通过` | 反向审批拒绝/允许、取消停写、`thread/resume` 均通过 |
| Codex Path A（MCP 协作工具） | 真实 CLI + 临时协调器 | `部分通过` | `exec` 模式受原生限制取消 MCP；`app-server` 精确审批全通过 |
| Claude Code 原生基线、Path B (`stream-json`)、Path A (MCP) | 真实 CLI (`claude-opus-5-5`) | `已实测通过` | 权限拒绝/允许、进程树停止、续聊、fork、MCP 与降级均通过 |
| OpenCode `models` / `acp` / `run --standalone` | 真实 CLI (`v2.6.7`) | `已实测通过` | 免费模型 `opencode/deepseek-v4.1-flash-free` 成功读取 marker；Path A MCP 写入协作未纳入本轮 |
| P1 协作演示（模拟桩 + 修订闭环） | `mode: mock` / `single-machine-multi-process` | `已实测通过` | 覆盖全部 8 步含 `waiting_human` 阻止双写及 `v2-mock` 模拟修订（**不代表真实 Agent 或真实人工批准**） |
| P1 协作演示（真实双 Agent） | `mode: real` / `single-machine-multi-process` | `已实测通过` | Codex `app-server` + Claude Code `2.1.356` 跑通第 1–7 步并在 `waiting_human` 诚实收口；修订轮待真实人工决策，标为 `尚未验证` |
| 真实双机跨网协作 | 异机网络拓扑 | `尚未验证` | 本轮均为同机多进程隔离仓库（`realDualMachineVerified: false`） |
| 真实人工批准与受保护远端合并 | P3/P4 | `尚未验证` | 本轮禁止 Agent 自批与代人决策 |
| Linux / macOS 平台复验、Windows/Android 客户端 | 跨平台 / 客户端 | `尚未验证` | 本轮仅测 Windows |

---

## 2. 环境与工具版本

| 工具 | 实测版本 | 实际命中路径 / 备注 |
| --- | --- | --- |
| Node.js | `v24.22.1` | `C:\nvm4w\nodejs\node.exe` |
| Git | `git version 2.56.0.windows.2` | `C:\Program Files\Git\cmd\git.exe` |
| Go | `go version go1.26.4 windows/amd64` | `C:\Program Files\Go\bin\go.exe`（仅记录环境，未选型） |
| Rust / Cargo | `rustc 1.95.0` / `cargo 1.95.0` | `C:\Users\Cyxan\.cargo\bin\`（仅记录环境，未选型） |
| PowerShell | `7.7.1` / `5.1.26100.10248` | `pwsh.exe` 与 `powershell.exe` |
| Codex CLI | `codex-cli 0.180.0` | `C:\nvm4w\nodejs\codex.cmd` → 适配器直接 `node` 启动 `node_modules\@openai\codex\bin\codex.js`；本机 `~/.codex/config.toml` 使用 `model_provider = "custom"`（`codex login status` 返回未登录属自定义 provider 状态），实际模型 `gpt-6.3-astra` |
| Claude Code | `2.1.356 (Claude Code)` | 显式选用 `C:\nvm4w\nodejs\claude.cmd` → 直接 spawn `node_modules\@anthropic-ai\claude-code\bin\claude.exe`；**PATH 冲突项** `D:\develop\NodeJS\claude.cmd` 为旧版 `1.0.98`，适配器已规避；实际模型 `claude-opus-5-5` |
| OpenCode | `opencode v2.6.7` | `C:\nvm4w\nodejs\opencode.cmd` → 直接 spawn `node_modules\@opencode\cli\bin\opencode.exe`；`models` 列出 `133` 个模型（`my`、`opencode`、`opencode-go`）；实测模型 `opencode/deepseek-v4.1-flash-free`（ACP 默认 `opencode-go/deepseek-v4.1-flash`） |

> 实验脚本采用纯 Node.js ESM（零外部依赖）仅为快速验证协议与原生行为，**不代表正式产品技术栈已定**。

---

## 3. Codex、Claude Code、OpenCode 能力对照表

| 能力项 | Codex (`0.180.0`) | Claude Code (`2.1.356`) | OpenCode (`v2.6.7`) |
| --- | --- | --- | --- |
| 原生基线（独立仓、执行只读工具、读 marker） | `已实测通过`（`exec --json -s read-only`，48.6s） | `已实测通过`（`-p --output-format stream-json --verbose`，13.4s；受全局 `rtk` hook 影响需放行重写后命令） | `已实测通过`（`run --standalone --format json`，不传 `--auto`，9.1s） |
| 上报实际模型 / 推理档位 | `部分通过`：`exec --json` **不上报** model/effort；`app-server thread/start` 上报 `gpt-6.3-astra` | `已实测通过`：事件上报 `claude-opus-5-5` | `已实测通过`：输出/ACP 上报模型与 `configOptions` |
| 上报 Token / 美元费用 | Token 上报（含 cached/reasoning）；美元费用 `未测`（不上报） | Token 与 `total_cost_usd` 均上报（注意 `--resume/--fork-session` 为累计值） | Token 与费用上报（免费模型 `$0.00000`） |
| Path A：会话级 MCP 接入（不改全局配置） | `部分通过`：`exec` + `on-request` 本地取消 MCP（原生限制）；`app-server --stdio` 精确审批全通过 | `已实测通过`：`--mcp-config <temp> --strict-mcp-config` 经 ToolSearch 成功调用 | `尚未验证`（ACP 声明支持 MCP HTTP，不支持 SSE；未跑 Fleet MCP） |
| Path B：托管执行与反向审批 | `已实测通过`：`app-server --stdio`（`item/commandExecution/requestApproval` 拒绝无写入/允许写入，`mcpServer/elicitation/request` 精确审批） | `已实测通过`：`manual`/`acceptEdits` + `--permission-prompts none` 拒绝无写入/允许写入 | `尚未验证`（已测 `acp` `initialize` 与 `session/new`；未测写入审批拒绝路径） |
| 中断取消与进程停止确认 | `已实测通过`：`turn/interrupt`（1363ms，状态 `interrupted`）+ `stdin-end` 退出码 `0` | `已实测通过`：AbortSignal + `taskkill /PID /T /F` 终止 6 个进程树 PID，`aliveAfterExit=false` | `尚未验证`（ACP `close` 退出后 `aliveAfterExit=false`） |
| 会话续聊 | `已实测通过`：`exec resume`（`sameSessionId=true`）与 `app-server thread/resume`（跨新进程恢复，3 turns） | `已实测通过`：`--resume <sessionId>`（`sameSessionId=true`，2.6s） | `尚未验证`（ACP 声明支持 `loadSession`/`resume`/`fork`） |
| 本轮实测独有能力 | `--output-schema` 严格 JSON 校验通过、`--effort low`（reasoning tokens 98 → 0） | `--fork-session` 产生新 sessionId 不覆盖原会话、`--json-schema` 结构化输出 | `acp` stdio JSON-RPC 2.0 协议与 `133` 模型多提供方目录（含免费模型） |

---

## 4. 原生能力保留及接入损失清单

| 项目 | 分类 | 说明与证据 |
| --- | --- | --- |
| Codex `exec` 无法进行交互式 MCP 审批 | `原生限制` | `codex exec --json` 在安全策略 `approval_policy="on-request"` 下发起 `fleet_list_nodes` 后本地取消，报错原文：`MCP tool call cancelled: interactive approval is unavailable in exec mode`。托管/MCP 场景应走 `codex app-server --stdio`。 |
| Codex `exec resume` 不接受 `-C` / `-s` | `原生限制` | CLI 参数限制；适配器通过 `cwd` 延续工作目录。 |
| Codex `exec --json` 不上报模型与档位 | `原生限制` | `exec --json` 返回 `model: null, effort: null`；改由 `app-server thread/start` 获取。 |
| Claude Code 全局 `rtk` hook 改写 Bash 命令 | `环境限制` | 本机用户级 `rtk` PreToolUse hook 将 `node ...` 改写为 `rtk node ...`，导致仅放行 `Bash(node ...)` 的白名单误拒，且 `toolUses.input` 仍显示原命令。探针与 `demo-collab.mjs` 已同时放行原命令与 `rtk` 改写形式并记录观测。 |
| Claude Code PATH 双版本冲突 | `环境限制` | `D:\develop\NodeJS\claude.cmd` 为旧版 `1.0.98`，`C:\nvm4w\nodejs\claude.cmd` 为 `2.1.356`。适配器优先解析新版并直接 spawn `.exe`。 |
| Claude Code `--fork-session` + `--json-schema` 在前序工具被拒时缺 `StructuredOutput` | `原生限制` / `环境限制` | 首轮工具被拒后 fork 出现 `StructuredOutput tool unavailable`（`structuredOutput=null`）；二轮正常基线后 fork 时 `initHasStructuredOutput=true`（25 个工具）且校验通过。 |
| Claude Code `AGENTS.md` 自动加载观察 | `环境限制`（待隔离排查） | `2.1.356` 在未调用 Read/Bash 时即回答了初始上下文包含分页契约；本轮未使用 `--setting-sources` 完全剥离全局配置/hook，记为环境相关观察，不宣称全版本通用。 |
| 本机 `~/.codex/config.toml` 默认危险审批策略 | `环境限制` | 用户全局配置含 `approval_policy="never"` 与 `sandbox_mode="danger-full-access"`；本轮所有探针与适配器均显式覆盖为 `read-only`/`workspace-write` 与 `on-request`/`untrusted`，严禁绕过参数。 |
| Codex stderr 既有插件告警噪音 | `环境限制` | 用户既有 `mcp_servers.idea` 启动慢、`mcp_servers.context7.type` 忽略及 `web-researcher.toml` role 告警出现在 stderr，不影响隔离执行。 |
| 适配器对原生事件流的留存 | `原生支持` | 全部适配器均保留 `raw` / `rawEvents` 与原生 session/thread ID，未丢弃原生信息。 |
| OpenCode 写入审批、MCP 接入与续聊 | `未验证` | 本轮仅实测 `models`、`acp` 握手与 `run --standalone` 只读任务。 |
| `codex` / `claude` 交互式 TUI 独有能力（如 Agent Teams） | `未验证` | 本轮仅测非交互/托管入口，按 [联合评审](architecture-synthesis.md) 边界不宣称保留交互独有能力。 |

---

## 5. 权限、取消、中断、恢复与异常路径测试结果

### 5.1 离线协议与故障路径（`test-protocol.mjs`，`已实测通过`）

9/9 用例全通过（退出码 `0`）：

1. 状态机与特权禁止校验（`approve_delivery`、`approve_merge`、`run_arbitrary_command` 注册与调用均被拒 `403 ERR_AGENT_APPROVAL_FORBIDDEN`）：`PASS`（20ms）
2. 健康检查与只读 token 调 `delegate` 被拒（`403 ERR_FORBIDDEN_ACTION`）：`PASS`（3ms）
3. 工作目录越权（绝对路径/`..`）、非法基准提交（非 40 位 SHA）、离线节点拒绝：`PASS`（3ms）
4. 幂等重复请求（同号同参回放 `idempotentReplay: true`、同号异参 `409 ERR_IDEMPOTENCY_CONFLICT`）：`PASS`（4ms）
5. 消息重复去重与内容冲突检测（`409 ERR_MESSAGE_ID_CONFLICT`）：`PASS`（4ms）
6. 真实子进程取消：未确认停止（`stopConfirmed !== true`）进入 `needs_reconciliation` 且阻止第二个写入者（`409 ERR_ACTIVE_WRITER_EXISTS`）；确认停止后才转 `cancelled`：`PASS`（249ms）
7. 异常退出、超时、人工决定阻塞（`waiting_human`）与结果记录：`PASS`（8ms）
8. 协调器重启加载 `stateFile` 恢复一致性（原 `starting`/`running` 未确认停止任务重启后自动转 `needs_reconciliation`，本轮对账 `2` 条）：`PASS`（17ms）
9. MCP stdio 端到端测试（JSONL 与 `Content-Length` 双帧格式兼容 + 只读拒绝 + 停服报 `ERR_COORDINATOR_UNREACHABLE` 不崩溃）：`PASS`（185ms）

### 5.2 真实 Agent 权限、取消与停服降级（`已实测通过`）

- **Codex `app-server --stdio`**：
  - 拒绝路径：触发 2 次 `item/commandExecution/requestApproval` 返回 `decline`，`denied-app.txt` 不存在。
  - 允许路径：触发 1 次审批返回 `accept`，`allowed-app.txt` 内容匹配 `ok-app`。
  - 取消与退出：`turn/interrupt` 耗时 `1363ms`，状态 `interrupted`；`stdin-end` 退出码 `0`、`exitConfirmed=true`。
  - MCP 停服降级：`fleet_list_nodes` 报 `ERR_COORDINATOR_UNREACHABLE (fetch failed)`（2ms），同轮本地 `read-marker.mjs` 仍成功。
- **Claude Code `2.1.356`**：
  - 拒绝路径：`--permission-mode manual --permission-prompts none` 无 Write 授权，`denied-probe.txt` 不存在，`denialCount=2`。
  - 允许路径：`--permission-mode acceptEdits` 写入 `allowed-probe.txt='fleet-probe-ok'` 且未触碰 `src/pagination.mjs`。
  - 取消与退出：tool_use 后 800ms 触发 AbortSignal，`taskkill /PID /T /F` 终止 6 个进程树 PID，`aliveAfterExit=false`。
  - MCP 停服降级：`fleet_list_nodes` 报 `ERR_COORDINATOR_UNREACHABLE (fetch failed)`，同轮本地 `read-marker.mjs` 仍成功。

---

## 6. 最小协作工具（6 个 MCP 工具）与 P1 协作闭环实测结果

6 个 MCP 工具：`fleet_list_nodes`、`fleet_delegate`、`fleet_get_task`、`fleet_send_message`、`fleet_get_result`、`fleet_request_human_decision`（均暴露于 `prototypes/native-agent/mcp-server.mjs`，零外部依赖，诊断仅走 stderr）。

### 6.1 `demo-collab.mjs --mode mock`（`topology: single-machine-multi-process`，`已实测通过`）

- 全部 8 步通过（退出码 `0`）：查节点 → `fleet_delegate`（`task-pagination-v1`）→ B 实现 v1 契约、8/8 通过并提交 `a33a0b2c413a213a1afb34624074ed46e922107d` → A `fleet_get_result` 查回 → A 本地 `git fetch` 复测 8/8 通过 → 未约定空串/纯空格分歧调 `fleet_request_human_decision` 进入 `waiting_human`（`dec-907cd2c8bfd6`，`autoResolved: false`）→ 期间尝试二次派工被拒 `409 ERR_ACTIVE_WRITER_EXISTS` → 模拟人工决定发 `v2-mock` 修订消息（同 `messageId` 去重生效 `duplicate: true`）→ B 修订提交 `a38f44a4be6de46affcebb78070bb2ba5a662a17` → A 复测 8/8 通过。
- **边界声明**：本模式使用确定性本地执行桩与 `simulatedHumanDecision: true`，**绝不计为真实 Agent 或真实人工批准通过**。

### 6.2 `demo-collab.mjs --mode real`（`topology: single-machine-multi-process`，`已实测通过`）

- 独立隔离仓库：`collab-a-57e44d95e95e327b`（基准 `17ea913edfd49ec41d097c792da5939459a05e07`）与 `collab-b-58361ebdb9c94b35`（基准 `43d48b85675f782769e29bf7aff76c95a45c937f`）。
- 第 1–3 步（节点 A，真实 Codex `app-server --stdio`，`gpt-6.3-astra`）：宿主精确审批 `mcpServer/elicitation/request`（仅放行 `serverName === 'fleet'`，全程共 5 次审计记录，零绕过参数）。Codex 调用 `fleet_list_nodes` 与 `fleet_delegate` 建立 `task-pagination-v1`（22350ms）。
- 第 4 步（节点 B，真实 Claude Code `2.1.356`，`claude-opus-5-5`，`--effort low`）：在独立仓库分支 `codex/task-pagination-v1` 仅修改 `src/pagination.mjs`，运行测试 `exit 0`（8/8 通过），提交 SHA `2a25e63d41caeb1cb5e9bd56f3c7f212b3cef418`（35629ms，`$0.314996`，受限白名单拒绝 2 次非必要调用 `permissionDenialsCount: 2`）。
- 第 5 步（节点 A，Codex）：同一会话调用 `fleet_get_result` 查回交付，`commitMatched: true`（13066ms）。
- 第 6 步（节点 A 独立复测）：本地 `git fetch` B 仓库路径取得 `2a25e63d41caeb1cb5e9bd56f3c7f212b3cef418`，独立运行 `node tests/caller.test.mjs --json` 退出码 `0`（8/8 通过）。
- 第 7 步（分歧阻塞，Codex）：调用 `fleet_delegate`（`task-pagination-v2-decision`）与 `fleet_request_human_decision` 持久记录空串/纯空格分歧，任务进入 `waiting_human`（`dec-c17b96d449db`，`autoResolved: false`，18656ms）。
- 第 8 步（修订轮）：诚实跳过（`skipped_waiting_real_human_decision`），等待真实人工决策，**绝不代人决定**。
- 结束清理：Codex `app-server` 经 `stdin-end` 退出码 `0`（`exitConfirmed: true`），两套临时目录均已安全删除，主仓快照未变。

---

## 7. 稳定性与资源采样（Fleet 开销 vs Agent 开销）

> **费用口径提示**：Claude Code 在 `--resume` / `--fork-session` 事件中上报的 `total_cost_usd` / `modelUsage` 为**会话累计值**，汇总多轮时不可直接相加。`demo-collab --mode real` 中节点 B 为单轮新会话，直接取该轮 `result` 上报值。

### 7.1 Fleet 自身开销（coordinator，Node.js 实验进程）

| 场景 | RSS | Heap Used | 本地调度次数 | 平均调度耗时 | 最大调度耗时 | 空闲期模型调用 |
| --- | --- | --- | --- | --- | --- | --- |
| `test-protocol.mjs` | `74.63 MB` (`78258176 B`) | 未单列 | `6` | `0.149 ms` | `0.167 ms` | `0` |
| `probe-codex.mjs` (`mcp`) | `71.15 MB` | `9.74 MB` | `2` | `0.596 ms` | `0.939 ms` | `0` |
| `probe-claude-opencode.mjs` (`claude-mcp`) | `70.79 MB` | `9.04 MB` | `2` | `0.962 ms` | `1.56 ms` | `0` |
| `demo-collab.mjs --mode mock` | `71.84 MB` | `9.63 MB` | `8` | `0.943 ms` | `1.744 ms` | `0` |
| `demo-collab.mjs --mode real` | `68.45 MB` | `9.49 MB` | `5` | `1.057 ms` | `1.794 ms` | `0` |

### 7.2 Agent 自身开销（单轮 / 探针与协作实测）

| 执行方 | 场景 | 模型 / 档位 | 墙钟耗时 | Token 用量 | 费用 (USD) | 采样峰值 RSS |
| --- | --- | --- | --- | --- | --- | --- |
| Codex (`exec --json`) | baseline read-only | 未上报 | `48559 ms` | input `38245` / cached `23278` / output `287` / reasoning `98` | 未测 | `173.8 MB` |
| Codex (`exec --json`) | workspace-write + schema | `--effort low` | `18119 ms` | input `38179` / cached `22714` / output `169` / reasoning `0` | 未测 | `187.3 MB` |
| Codex (`exec resume`) | 续聊回忆 | 未上报 | `8851 ms` | input `60100` / cached `41847` / output `180` | 未测 | `173.5 MB` |
| Codex (`app-server`) | `demo-collab --mode real` 节点 A（3 轮） | `gpt-6.3-astra` | `54072 ms` | total `205104`（input `204091` / cached `182989` / output `1013` / reasoning `0`） | 未测 | `168.48 MB` (`176668672 B`) |
| Claude Code (`2.1.356`) | baseline read-marker | `claude-opus-5-5` / `low` | `13373 ms` | 事件已上报 | `$0.16788` | 未单列 |
| Claude Code (`2.1.356`) | permissionDeny / Allow | `claude-opus-5-5` / `low` | `11117 ms` / `10331 ms` | 事件已上报 | `$0.16232` / `$0.15727` | `≈125 MB` / `≈124 MB` |
| Claude Code (`2.1.356`) | `demo-collab --mode real` 节点 B（1 轮） | `claude-opus-5-5` / `low` | `35629 ms` | input `10` / output `5350` / cacheCreate `26043` / cacheRead `388705` | `$0.314996` | `125.95 MB` (`132067328 B`) |
| OpenCode (`v2.6.7`) | `run --standalone` 只读 marker | `opencode/deepseek-v4.1-flash-free` | `9095 ms` | input `241` / output `25` / reasoning `15` / cacheRead `24576` | `$0.00000` | `≈111 MB` |
| OpenCode (`v2.6.7`) | `acp` stdio `initialize` + `session/new` | `opencode-go/deepseek-v4.1-flash`（默认） | `3246 ms` | 未测 | 未测 | 未测 |
| Mock 桩 | `demo-collab --mode mock` | 无模型（0 次调用） | 节点 B `373 ms` / 节点 A 未测 | 未测 | 未测 | 未测 |

---

## 8. 已知限制、阻塞原因与根因分析

1. **`codex exec` 无交互式 MCP 审批通道（根因已定位）**：`codex exec --json` 缺少宿主反向审批信道，在 `approval_policy="on-request"` 下会直接取消 MCP 调用。若强行改用 `--dangerously-bypass-approvals-and-sandbox` 或 `approval_policy="never"` 则违背安全底线。正确解为使用 `codex app-server --stdio` 响应 `mcpServer/elicitation/request`，按 `serverName` 精确审批。
2. **本机 PATH 旧版 Claude 与全局 `rtk` hook（根因已定位）**：`D:\develop\NodeJS\claude.cmd`（`1.0.98`）与 `C:\nvm4w\nodejs\claude.cmd`（`2.1.356`）并存；用户级 `rtk` PreToolUse hook 会静默改写 `Bash` 命令导致严格白名单误拒。正式产品节点探测必须显式校验版本并解析真实可执行入口，且须识别/提示用户级 hook 对命令权限规则的影响。
3. **本机 `~/.codex/config.toml` 默认危险配置（根因已定位）**：全局配置含 `approval_policy="never"` 与 `sandbox_mode="danger-full-access"`，若适配器不显式传参会静默继承危险权限。适配器已强制默认收紧为 `read-only` / `untrusted` 并拦截绕过标志。
4. **未测与边界**：
   - 真实双机网络通信、断网重连、跨机 Git 远端推送/受保护合并（P4）均 `尚未验证`。
   - 长稳运行、Go/Rust 同题守护进程对比（RSS、冷启、取消、恢复）均 `尚未验证`。
   - OpenCode 的 Path A MCP 与写入审批拒绝路径均 `尚未验证`。
   - 本轮 `demo-collab --mode real` 停在 `waiting_human`，未执行真实人工批准后的修订轮。
   - **基于证据的推断**：按当前 `coordinator` 单次调度 `< 2ms` 与空闲期 `0` 模型调用的表现，协作控制面本身不是性能瓶颈；主要墙钟耗时与成本集中在原生 Agent 推理和工具执行（单轮 `13s–49s`、`≈111–187 MB` RSS）。

---

## 9. 可复现命令清单

在项目根目录 `E:\model-lab\agent-fleet` 下执行（所有命令均在 `.local/` 创建独立临时目录并在结束时自动安全清理）：

```powershell
# 1. P0 第一单离线自检（零模型、零网络）
node ./prototypes/native-agent/self-check.mjs

# 2. 离线协议、权限、幂等、取消与重启对账测试（零模型）
node ./prototypes/native-agent/test-protocol.mjs

# 3. P1 同机双进程协作演示（mock 模式，含模拟人工决定与修订轮）
node ./prototypes/native-agent/demo-collab.mjs --mode mock

# 4. P1 同机双进程协作演示（real 模式，真实 Codex app-server + Claude Code 2.1.356）
node ./prototypes/native-agent/demo-collab.mjs --mode real

# 5. 分工具实测探针（调用真实模型，会产生费用）
node ./prototypes/native-agent/probe-codex.mjs --stage all
node ./prototypes/native-agent/probe-claude-opencode.mjs --stage all

# 6. 终检（确认主仓无暂存/提交、无临时残留）
git status --short --branch
git diff --cached --stat
Get-ChildItem -Force .local
```

---

## 10. 下一阶段技术建议（不提前拍板，供用户决策）

1. **Codex 托管接入优先走 `app-server --stdio`**：依据本轮实测，它同时具备反向审批、MCP 精准放行、`model` 上报、`turn/interrupt` 与跨进程 `thread/resume`，避免 `exec` 的审批通道限制与危险绕过参数。
2. **节点启动器必须做版本与策略护栏**：显式检测 PATH 多版本冲突、强制覆盖 `sandbox` / `approvalPolicy`、并识别本机全局 PreToolUse hook（如 `rtk`）对权限白名单的影响。
3. **补齐关键未测证据后再拍板正式语言/框架**：
   - 选型前用本机已安装的 `Go 1.26.4` 与 `Rust 1.95.0` 做同一节点守护进程对比（启动、取消、恢复、空闲 RSS）；
   - 补测真实双机（或隔离容器/虚拟机）网络与受保护远端合并（P4）；
   - 若要将 OpenCode 纳入主力执行器，补测其 ACP 写入审批拒绝与 Fleet MCP 接入。
4. **待用户决策项**：是否先推进 **P2 真实人工决策 + 修订轮与会话退出恢复**，还是先在两台真实机器上验证跨机传输与隔离边界；以及正式节点守护进程优先用 Go 还是 Rust 开展同题对比。
