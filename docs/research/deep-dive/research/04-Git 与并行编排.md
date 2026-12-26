# Git 并行工程编排工具公开资料调研报告

**范围与方法**：截至 2026-12-21，仅检索公开网页、仓库和文档；未访问本机文件、环境或凭据，未安装、运行或实测任何产品。以下“官方称/文档显示/README 自述”均为公开材料，不代表独立实测；验收用例中的“预期”亦非已发生结果。

## 一、结论与取舍建议

**没有任何单一项目同时满足全部要求。** 截至核查日，未发现任何已核查项目原生支持“PC A 的 Codex/Claude Code/OpenCode 与 PC B 的 agent 直接互发消息并委派”。现有能力主要是人工远程操作、SSH/MCP/CLI 调用、账号 relay 或共享 Git 远端，需要额外集成。

- **Windows 主力 + 私网多 PC 的首选主控：Emdash Classic。** 原生 Windows/Linux，Apache-2.0，通过 SSH 直连自有主机，远端执行仓库、worktree 和 agent，最贴合“常驻本地电脑、不租服务器”。缺口是无 Android 证据、外部已有 worktree/会话导入不明确、非原生 agent 互调。
- **Android 同等调度是硬要求时：没有已验证的同栈方案。** Nimbalyst 有 Android 包 README（QR 配对、加密同步、回传权限/回答），但仍偏 companion，并依赖独立同步服务；parallel-code 的拓扑最符合“Android 直连电脑”，但桌面仅 macOS/Linux，不能服务 Windows 主力；agent-orchestrator 有 Windows 桌面与 Android/iOS，但 Remote hosts 依赖自有 Linux VM、同一账号和 Cloudflare tunnel，且明确为实验性；Paradev 的 Android/Remote Access 属 Pro/Relay，且 Windows 尚不可用；Conductor 无 Windows/Linux/Android。
- **建议**：先以 **Emdash 单栈**做 Windows/Linux 主控 POC；需要 CLI hook、缓存或统一 worktree 运维时再加 worktrunk；只有必须让 PC A 的 agent 自动驱动 PC B 的 agent 时，才在 Linux 节点暴露 **Codemux MCP** 作为桥梁（Elastic 2.0，改码或分发前须审许可）。若 Android 优先于跨 PC 互操作，先 POC **Nimbalyst**，同时验证同步服务能否自托管及权限是否对等；若“不依赖外部云/账号”是硬线，当前无已验证方案，只能在 Linux-only parallel-code 或实验性 AO 之间放宽条件。
- **不建议作为新底座**：Vibe Kanban（公司停运、远程服务移除，仅社区维护）、Crystal（已弃用）、Conductor（平台不符）。Paradev 仅在非 Windows 主力或 Windows 支持落地后可作备选。

## 二、逐项目核查

1. **Vibe Kanban** — [仓库](https://github.com/BloopAI/vibe-kanban)，[v0.1.48.1796459290](https://github.com/BloopAI/vibe-kanban/releases/tag/v0.1.48.1796459290)（2026-12-05），Apache-2.0。原生 Rust 桌面 + 本地/远程 Web；源码树有 `crates/worktree-manager`、`crates/remote`、`crates/relay-tunnel`、`packages/local-web`、`packages/remote-web`；[创建工作区文档](https://github.com/BloopAI/vibe-kanban/blob/main/docs/workspaces/creating-workspaces.mdx)称每个 workspace 创建独立 worktree、分支并启动会话。[停运公告](https://www.vibekanban.com/blog/shutdown)（2026-04-10）称公司停运、项目转为社区开源维护，远程服务保留 30 天后移除、转本地优先；仓库仍发版并保留 remote/relay 目录，但属于过渡资产，远程支持须按目标版本核验。**判断**：单机多 agent 可参考，跨机历史能力不是现行承诺，不适合作为新基础设施；Apache-2.0 代码可审阅复用。

2. **Paradev（原 Superset）** — [仓库](https://github.com/ParadevAI/Paradev)，[desktop-v2.0.21](https://github.com/ParadevAI/Paradev/releases/tag/desktop-v2.0.21) / cli-v2.0.21（2026-12-18），MIT（`LICENSE.md`）。原生桌面 + CLI；[工作区文档](https://docs.paradev.com/workspaces)称每任务独立 worktree、分支、终端，可从新分支、已有分支或 PR 创建，并支持 Import 已有 worktree；[Remote Access](https://docs.paradev.com/remote-access)称可经 Paradev Relay 或 SSH 配置主机，[MCP Server](https://docs.paradev.com/mcp-server)另有集成文档。**门槛/平台**：Cloud 工作区付费；Android/iOS 与 Remote Access 属 Pro；官方文档称 Windows 尚未提供，发布资产也只有 macOS/Linux。**边界**：默认单机；跨机是 Pro/Relay 的远程控制；MCP 能否代理跨主机 agent 未证实。适合非 Windows 主力团队，不是本场景首选。

3. **Conductor** — [官网](https://www.conductor.build/)，[changelog](https://www.conductor.build/changelog) 0.107.0（2026-12-18）；未检索到公开源码仓库及许可证，按闭源商业产品评估，许可证未知。原生 macOS + iOS；[多会话文档](https://www.conductor.build/docs/guides/parallel-agents/run-multiple-claude-code-sessions)与[远程控制文档](https://www.conductor.build/docs/reference/remote-control)显示 Windows/Linux “not available yet”，无 Android。Remote Control 需 Mac 开机联网、同一账号、经端到端加密 relay，属较新/实验性能力；云工作区、协作、API 为付费项，当前公开价目未确认；[2026-11-04 changelog](https://www.conductor.build/changelog/0.93.0-conductor-is-joining-meta)宣布加入 Meta，长期稳定性有额外风险。**边界**：单 Mac 并行 agent，跨机只是人远程控制 Mac，非 agent 互调；目标平台直接排除。

4. **Emdash Classic** — [generalaction/emdash](https://github.com/generalaction/emdash)，[v1.2.21](https://github.com/generalaction/emdash/releases/tag/v1.2.21)（2026-12-21），Apache-2.0。原生桌面，发布包含 Windows `.exe`、macOS、Linux；已核目录有 `apps/emdash-desktop`、`apps/workspace-server`、`packages/core`、`packages/wire`、`packages/plugins`。[任务文档](https://emdash.com/docs/tasks)称默认每任务建 worktree，也可选已有 workspace，worktree 在运行项目的机器上创建；[SSH 连接文档](https://emdash.com/docs/remote-development/ssh-connections)称可用 SSH 配置别名或手动地址，支持密码、密钥、Agent、ProxyJump，目标机需可写 home、Git、工具链并运行 Workspace Server；[远程项目文档](https://emdash.com/docs/remote-development/remote-projects)称仓库、worktree、agent、工具都在目标机运行。**会话/跨机**：官方称本地 SQLite；保存的对话与运行进程生命周期不同，持久终端/TUI 需 [tmux](https://emdash.com/docs/tmux-sessions)；v1.2.21 发布说明提到 automation worktree reuse 及 workspace server/protocol 更新。**缺口**：无 Android 证据；外部已有 worktree/任意会话导入边界不清；A 机 agent 自动调用 B 机 agent 无证据。它解决的是人远程操作远处 agent，最贴近 Windows/Linux 主控要求。

5. **Codemux** — [Zeus-Deus/codemux](https://github.com/Zeus-Deus/codemux)，[v0.29.0](https://github.com/Zeus-Deus/codemux/releases/tag/v0.29.0)（2026-12-10），Elastic License 2.0（源码可得但非 OSI 开源）。桌面 + Web；代码树有 `src-tauri`、`sidecar`、`src`；发布资产含 Linux `.deb`/AppImage/rpm 及 Windows x64 安装包，但文档以 Linux/X11/Wayland 为主，Windows 正式支持级别未知。[工作区文档](https://docs.codemux.org/workspaces)称可由已有分支、PR 或外部 worktree 创建，能导入全部外部 worktree。[outside-agents 文档](https://github.com/Zeus-Deus/codemux/blob/main/docs/outside-agents.md)称外部 Claude Code/Codex 等可通过 MCP 创建 worktree、启动/发消息/等待/审批线程、归档恢复 workspace；支持本机 stdio、SSH 执行 `codemux mcp`、HTTPS+OAuth/token，另有 owner passphrase。网页远程可经 HTTPS 反代或加密 relay “From anywhere”，明文回环 HTTP 需显式开关。**判断**：本次最接近“PC A 的 agent 驱动 PC B”的公开方案，但需要外部 agent 具备 MCP 客户端配置；不是原生任意 agent-to-agent。Elastic 2.0 对二次开发/对外分发有限制，复用代码前须法务审阅。

6. **Crystal** — [stravu/crystal](https://github.com/stravu/crystal)，[v0.3.5](https://github.com/stravu/crystal/releases/tag/v0.3.5)（2026-02-26），MIT。仓库根 README 明确宣告弃用并指向 Nimbalyst；本次仅核 README 与 release，不再追踪模块。其单机、跨机、Android 现状均不再作为候选评估；仅保留 MIT 代码的参考价值，不应部署为新基础设施。

7. **Claude Squad** — [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad)，[v1.0.20](https://github.com/smtg-ai/claude-squad/releases/tag/v1.0.20)（2026-08-20），AGPL-3.0。原生终端 TUI；已核目录有 `session/`、`daemon/`、`web/`。以 tmux + git worktree 管理多个 agent，支持 claude/codex/aider/gemini 与 profiles；`r` 可恢复暂停会话，v1.0.20 修复“从已有分支启动会话”的 base commit。发布含 Windows/Linux/macOS 二进制，但 tmux 在原生 Windows 的运行路径未核实；`web/README.md` 仅为 Next.js 脚手架，不能证明有生产级远程 Web。**边界**：单机轻量终端编排；跨机、外部 worktree/会话导入、Android 均无证据。AGPL 适合个人单机，改码后提供网络服务有源码义务，不适合作为跨 PC 底座。

8. **worktrunk** — [max-sixty/worktrunk](https://github.com/max-sixty/worktrunk)，[v0.85.1](https://github.com/max-sixty/worktrunk/releases/tag/v0.85.1)（2026-12-13），MIT OR Apache-2.0。原生 Rust CLI，非 GUI；发布含 Windows zip，Windows 可经 `winget install max-sixty.

`worktrunk.worktrunk` 安装。README 列出的能力包括 `wt switch`、`-c -x claude`、`list`、`remove`、hooks、PR checkout 与构建缓存共享；无跨机通信、移动端或会话导入，是各机 worktree 运维基础层，不是跨机主控。

9. **agent-orchestrator** — [OrchestratorInc/agent-orchestrator](https://github.com/OrchestratorInc/agent-orchestrator)，最新 release feed 顶部为 [v0.16.3-nightly.202612201751](https://github.com/OrchestratorInc/agent-orchestrator/releases/tag/v0.16.3-nightly.202612201751)（2026-12-20），稳定版号本次未复核；Apache-2.0。原生桌面（Windows/macOS/Linux）+ iOS/Android；已核目录 `packages/`、`backend/`、`contracts/`，核心文档 [`docs/architecture.md`](https://github.com/OrchestratorInc/agent-orchestrator/blob/main/docs/architecture.md)、[`docs/self-hosted-remote.md`](https://github.com/OrchestratorInc/agent-orchestrator/blob/main/docs/self-hosted-remote.md)。README 称每任务独立 agent/分支/worktree，主 orchestrator 拆分任务给 worker，看板按 agent/PR/CI/review 分泳道，并有移动端 QR 配对线索。**实验/依赖**：Remote hosts 需自有 Linux VM、同一账号、Cloudflare tunnel（无入站端口），官方标 experimental；`--lan` 为明文 HTTP，仅限可信 LAN/VPN。**缺口**：Android 是否具备同等权限、外部 worktree/会话导入、跨 PC agent 直连均未证实；可作实验候选，不宜按成熟基础设施采用。

10. **Nimbalyst** — [nimbalyst/nimbalyst](https://github.com/nimbalyst/nimbalyst)，[v0.87.1](https://github.com/nimbalyst/nimbalyst/releases/tag/v0.87.1)（2026-12-21），MIT。原生桌面含 Windows/Linux/macOS + iOS；仓库有 `packages/electron`、`packages/runtime`、`packages/ios`、`packages/android`、`packages/collab-protocol`、`packages/extension-sdk`、`packages/extensions`。[worktree 文档](https://docs.nimbalyst.com/developer-features/worktrees)称开启 Developer Mode 后每会话独立 worktree，支持 diff 与合并；[Android 包 README](https://github.com/nimbalyst/nimbalyst/blob/main/packages/android/README.md)自述已实现 QR 配对、Google/邮箱登录、AES-GCM/PBKDF2 端到端加密 WebSocket 同步、浏览项目/会话、在桌面新建会话、在 WebView 回复权限/提问。**边界/缺口**：同步服务器 `wss://sync.nimbalyst.com` 是独立项目，仓库只有 wire protocol；自托管未证实，未核到 SSH 流程；Android 偏 companion，是否上架、纯局域网可用性、是否具备同等 worktree/合并权限均未知。若接受同步服务，是 Windows+Android 最值得先验证的候选。

11. **parallel-code** — [johannesjo/parallel-code](https://github.com/johannesjo/parallel-code)，[v6.0.1](https://github.com/johannesjo/parallel-code/releases/tag/v6.0.1)（2026-12-07），README 声明 MIT。Electron 桌面（发布资产仅 macOS/Linux）+ 手机 Web/Android；目录含 `src`、`electron`，文档有 [`docs/features.md`](https://github.com/johannesjo/parallel-code/blob/main/docs/features.md)、[`docs/phone.md`](https://github.com/johannesjo/parallel-code/blob/main/docs/phone.md)、[`docs/agent-coordination-plan.md`](https://github.com/johannesjo/parallel-code/blob/main/docs/agent-coordination-plan.md)、`docs/agent-handoff-plan.md`。每任务独立分支/worktree，可导入已有 worktree，也可无 worktree 直接运行；手机经同 Wi‑Fi 或 Tailscale 直连电脑，不依赖自建服务器。协调设计文档（2026-11-06 更新）自述 A/B 已实现并验证、C 已实现、D–E 仍为计划，属项目自述而非独立实测。**缺口**：无 Windows 桌面、跨 PC agent 直连无证据；外出经 Tailscale 仍可能依赖第三方控制面/中继。拓扑最贴近“Android 直连私网 PC”，但须以 Linux/macOS 为主力。

12. **coder/xum（原 Mux）** — [coder/xum](https://github.com/coder/xum)，[v0.32.5](https://github.com/coder/xum/releases/tag/v0.32.5)（2026-11-22），AGPL-3.0；与 Codemux 是不同项目。浏览器或桌面；文档含 `docs/runtime/{local,ssh,docker,devcontainer,worktree}.mdx`、`docs/workspaces/{fork,side-chats,artifacts}.mdx`、`docs/agents/{best-of-n,plan-mode}.mdx`，显示其以自有 agent 为核心，支持隔离 workspace、SSH/Coder/Docker/Dev Container 运行时、worktree、分叉会话与多候选尝试。**边界**：SSH runtime 可把自有 agent 放到远端，但不是编排外部 Codex/Claude Code/OpenCode 的已证能力；外部 worktree/会话导入、Windows 可用性、跨机 agent 互调未知。仅适合观察。

13. **multi-agents** — [BichengWang/multi-agents](https://github.com/BichengWang/multi-agents)，[v0.1.0](https://github.com/BichengWang/multi-agents/releases/tag/v0.1.0)（2026-10-20），MIT。Python/uv 本地“团队 runner”，使用 worktree，非桌面/移动客户端；本次仅核仓库 README 与 release，模块文档和跨机能力未知。版本很早，仅适合作为最小原型参考。

## 三、跨机边界对比

| 项目 | 形态 | 跨机机制与边界 | 移动端 |
|---|---|---|---|
| Vibe Kanban | 桌面+本地/远程 Web | 历史 cloud/relay；停运后远程服务移除，现状待验证 | 无证据 |
| Paradev | 桌面+CLI | Relay 或 SSH；Remote Access/云为付费 | iOS/Android Pro |
| Conductor | macOS 桌面 | 同账号加密 relay，较新/实验性；仅远程控 Mac | iOS |
| Emdash | 桌面 | SSH/SFTP 自有 Linux 主机，目标机运行 agent/workspace server | 未证实 |
| Codemux | 桌面+Web | HTTPS 反代/加密 relay；MCP over SSH/HTTPS 可供外部 agent 调用 | 无专门 App 证据 |
| Crystal | 桌面 | 已弃用，不再核 | 未知 |
| Claude Squad | TUI | 未见跨机能力 | 无 |
| worktrunk | CLI | 无，仅本机 worktree | 无 |
| agent-orchestrator | 桌面+手机 | 局域 QR 配对；远程主机经账号+Cloudflare，实验性 | iOS/Android |
| Nimbalyst | 桌面+移动 | 账号+独立同步服务，非 SSH 直连 | Android 包自述 + iOS |
| parallel-code | 桌面(macOS/Linux)+手机 | 同 Wi‑Fi/Tailscale 直连被控电脑，无自建服务器 | Android/Web |
| coder/xum | 浏览器/桌面 | SSH runtime 放置自有 agent，非外部 agent 编排 | 未证实 |
| multi-agents | CLI | 无 | 无 |

跨机能力应分三层看：**人工远程操作**（Emdash、Paradev、Conductor、AO、parallel-code、Nimbalyst）、**程序化远程调用**（Codemux MCP）、**平台内多 agent 编排**（AO、parallel-code 等）。第三层不等于跨 PC；第二层最接近“PC A 的 agent 驱动 PC B”，但仍须 A 侧 agent 支持 MCP、经 SSH/HTTPS 调 B 侧 Codemux，并配置权限与审计。没有任何项目原生提供跨厂商 agent 对等协议；共享 Git 远端 + CI 只是协作替代，不是直接消息委派。

## 四、Worktree 与会话复用

| 能力 | 有明确公开证据的项目 | 边界 |
|---|---|---|
| 导入外部已有 worktree | Paradev（Import/Import all）、Codemux（一键导入）、parallel-code | 对脏 worktree、未提交修改保真度未证实 |
| 从已有分支/PR 起步 | Paradev、Codemux、Emdash（文档称准备所选分支、PR 或 worktree） | Emdash 外部 worktree 导入与“选已有 workspace”是否等价，未明确 |
| 恢复自有会话 | Claude Squad（`r` 恢复暂停会话）、Nimbalyst（搜索/恢复会话及 Android 同步）、Emdash（保存会话与进程分开，tmux 保进程）、Codemux（归档/恢复 workspace）、Vibe Kanban（workspace 多会话） | 多数只恢复自有会话，不保证恢复原进程或未提交状态 |
| 管理已有 worktree | worktrunk（`list`/`switch`/`remove`/hooks、PR checkout、构建缓存） | 仅本机 CLI，不是导入会话或远程 UI |
| 任意第三方会话/转录导入 | 未核到一手证据 | 统一标未知，不应按“可导入 Codex/Claude 历史会话”采购 |

## 五、可证伪验收用例

以下均为**待执行测试**，不是实测结果。

1. **Windows 原生基线**：干净 Windows PC，禁用 WSL；安装候选，打开仓库，并行建 2 个任务/独立分支/agent，重启后检查会话与改动。通过=无需 WSL、无管理员常驻服务且任务可恢复；否则不达标。
2. **旧 worktree 保真导入**：预置带未提交修改的 worktree 与已有分支；导入并运行任务，核对原 branch HEAD、未提交文件、路径未被改写，任务只在自身分支提交、main 不动。通过=零丢失且可回滚；重点测 Emdash 的“已有 workspace/所选 worktree”边界。
3. **跨 PC agent 委派**：PC B（Linux）部署 Codemux，PC A 的 Codex/Claude Code/OpenCode 作为 MCP client，经 SSH/Tailscale 调 `codemux mcp`；要求 A 发起后 B 建 worktree、启动 agent、回传 thread ID 和结果，A 可继续追问。通过=端到端自动完成、无公网端口、鉴权/owner passphrase 生效、有审计；若必须人工点选或复制粘贴，不算 agent 互调。
4. **Android 外出调度**：手机关 Wi‑Fi 用蜂窝网，配对后启动任务、回复权限、查看 diff、触发人工合并；再在“不接账号/第三方 relay/自有云”条件下复测。通过=全部动作完成且无外部依赖。预期：Nimbalyst 依赖同步服务；AO 远程实验且依赖账号/Cloudflare；Paradev 需 Pro/Relay 且无 Windows；parallel-code 仅当被控机为 Linux/macOS 且 Tailscale 可用；严格条件下暂无项目通过。
5. **断网/休眠/重启恢复**：agent 运行中断网 5 分钟、休眠或重启 PC，恢复后线程可继续、历史可读、无重复 worker 和孤儿 worktree；记录进程是否存活。通过=无任务丢失且可人工恢复；Emdash 需验证 tmux/Workspace Server，TUI 类需单独验证。
6. **人工合并闸门与资源**：远端仓库设分支保护；agent 完成并跑测试后，确认不自动 push/merge，必须人工批准；2–3 台 PC、每台 3 个并发任务运行 8 小时，记录崩溃、内存增长与 UI 延迟。通过=8 小时内无崩溃、无孤儿进程、常驻内存相对基线增长不超过 10%、所有合并均经人工；阈值可按团队基线调整。

## 六、未知项清单

- 原生 agent-to-agent：未发现公开文档证据，但不能排除未公开或实验实现。
- Android 同等权限：Nimbalyst、AO、parallel-code 均未证明可完成与桌面完全相同的配置、worktree 管理、审批与合并；应用商店上架状态、设备兼容性亦未核。
- 自托管与外部依赖：Nimbalyst 同步服务可否自托管；AO 远程是否强制账号/Cloudflare；Paradev Relay、Codemux relay、parallel-code 的 Tailscale 路径可否完全私网化。
- 平台成熟度：Codemux 的 Windows 正式支持级别；Claude Squad 在原生 Windows 的 tmux 路径；coder/xum 的 Windows 构建与外部 agent 编排；Paradev Windows 上线时间。
- 版本/许可：AO 稳定版号；Conductor 许可证与现行价格；Codemux Elastic 2.0、Claude Squad/xum AGPL-3.0 对内部修改、分发或对外服务的具体义务；各托管服务条款。
- 会话与数据：任意外部会话/转录导入、脏 worktree 导入语义、自动 push/merge 的默认行为、移动端数据最小化与审计留存。
- 性能稳定性：无独立基准，未实测长时并发、资源占用、故障恢复；Vibe Kanban 停用远程服务后的最终移除范围和社区路线图亦未定。