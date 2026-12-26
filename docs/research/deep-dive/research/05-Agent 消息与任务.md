# 2–3 台个人电脑上的异构 Agent：自建通信与持久任务方案调研

**检索时间**：截至 **2026-12-21**，只依据公开仓库、README、文档与发布页；未安装、未运行、未实测。文中把“协议已发布”“代码已实现”“生产可运维”分开判断；“跨机”指跨 Windows 与 Linux 主机。

## 结论

对 2–3 台个人电脑，没有任何一个项目能同时把跨机消息、持久任务和调度治理都做好，并且开箱即用。**最省钱的做法不是自建分布式系统**：用一台常开主力机作为中心；需要界面、预算和审批时用 [Paperclip](https://github.com/paperclipai/paperclip)；只需要可靠任务账本时用 [Beads](https://github.com/gastownhall/beads) 加私有 Git remote；同一台机器上多个 Agent 协作时加 [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust)；只有在必须让不同框架的远程 Agent 互相委派时，才用 A2A 做一个薄网关。[Gas Town](https://github.com/gastownhall/gastown) 已退役；[Ruflo](https://github.com/ruvnet/ruflo) 是多机实验选项；[Gas City](https://github.com/gastownhall/gascity) 对 2–3 台机器偏重。

分层是选型关键：**通信/委派**（A2A、MCP Agent Mail、ACP 适配）、**任务账本**（Beads）、**控制面/调度**（Paperclip、Gas City、Ruflo），不能把它们当成互相替代品。

**自建是否更省，要分三条路看。** 第一，自己写 cron、tmux 加 JSON 文件：起步快，却没有崩溃恢复、幂等、权限和审计；Agent 执行到一半掉线就可能重复扣费或重复提交，机器一多，排查成本反而最高。第二，用 Beads 或 DBOS 做持久底座，自己写唤醒器和 Agent 适配器：基础设施成本低，但协议适配、重试、鉴权和升级都要长期维护，只在核心需求是可靠任务队列时明显更省。第三，直接自托管 Paperclip：安装重一些，也要接受 Node 和 Postgres 技术栈，但 UI、预算、审批、心跳和恢复已经现成，对还需要人工接管的场景更省。这里的“买”指自托管开源软件，不是租云服务器。

## 对比总表

| 层 | 项目（检索时版本；许可证） | 形态与跨机 | 最适合 | 主要缺口 |
|---|---|---|---|---|
| 消息 | [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) v0.3.41；MIT+Rider | 本地 MCP 服务；单机设计 | 同机收件箱、文件租约、审计 | 无联邦；租约仅建议性；默认无鉴权 |
| 协议 | [A2A](https://github.com/a2aproject/A2A) v1.0.1；Apache-2.0 | 跨机线协议 | 跨框架远程任务委派 | 默认任务存储不持久；须自备网关、鉴权、去重 |
| 协议 | [ACP](https://github.com/agentclientprotocol/agent-client-protocol) v1，v2 预览；Apache-2.0 | 编辑器与本地 Agent 之间，stdio | 统一接入本地编码 Agent | 不是跨机 Agent 协议；无账本和调度 |
| 账本 | [Beads](https://github.com/gastownhall/beads) v1.4.0；MIT | CLI/MCP 加 Dolt；经 Git remote 异步同步 | 持久任务、依赖、原子领取 | 非实时；并发写依赖 server 模式；迁移单向 |
| 前代控制面 | [Gas Town](https://github.com/gastownhall/gastown) v1.0；MIT | 单机 Town/Rig | 设计参考或 Gas City pack | 已退役，不建议新部署 |
| 控制面 | [Gas City](https://github.com/gastownhall/gascity) v1.5.3；MIT | 单控制器，本地、SSH、K8s 运行时 | 多 Agent 自动化、集中治理 | 依赖多；远程基础设施命令受限；非联邦 |
| 控制面 | [Paperclip](https://github.com/paperclipai/paperclip) v2026.1214.0；MIT | 自托管 Node、Web、Postgres | 人机共管、心跳、预算、审批 | 偏重；多机 runner、HA 未知；停止有滞后 |
| 控制面 | [Ruflo](https://github.com/ruvnet/ruflo) 3.88.0；MIT | MCP、CLI、插件加拉取式联邦 | 多机 Agent 协作试验 | 最终一致；claim 只是消息；信任引导复杂 |

## 逐项证据与取舍

### 1. MCP Agent Mail（Rust 重写版）

旧 Python 项目由 [Rust 版](https://github.com/Dicklesworthstone/mcp_agent_mail_rust)接替，官网为 [mcpagentmail.com](https://mcpagentmail.com/)，以 MIT + OpenAI/Anthropic Rider 发布。README 明确写着“**Single-machine coordination… Not a distributed system**”；文件租约只是建议性约束，可用 `--no-verify` 绕过。[`SECURITY.md`](https://github.com/Dicklesworthstone/mcp_agent_mail_rust/blob/main/SECURITY.md) 把默认部署定义为单用户或可信本地环境。直接证据是 [`crates/mcp-agent-mail-server/tests/startup_compat.rs`](https://github.com/Dicklesworthstone/mcp_agent_mail_rust/blob/main/crates/mcp-agent-mail-server/tests/startup_compat.rs)：默认 `HTTP_HOST=127.0.0.1`、路径 `/mcp/`、默认无 bearer token 或 JWT。另有 47 个 MCP 工具、25 个资源、SQLite 索引加 Git 归档、24 小时幂等窗口、三态回执与事件游标，适合同机 Codex、Claude Code、OpenCode 共享收件箱和文件租约。它适合“同一台机器、同一仓库、多个 Agent 并发改代码，且想保留可检索邮件与租约审计”的场景；不适合跨机强一致文件锁或互不信任的多租户。跨机时只能把单个实例暴露给 Tailnet 并加上 token 或 JWT；它没有跨实例联邦，不能当作多机共识或任务账本。

### 2. A2A（Agent2Agent Protocol）

[规范仓库](https://github.com/a2aproject/A2A)采用 Apache-2.0 许可证；[v1.0.1 发布页](https://github.com/a2aproject/A2A/releases/tag/v1.0.1)的日期为 2026-05-28（规范版本线为 1.0）。规范以 [`specification/a2a.proto`](https://github.com/a2aproject/A2A/blob/v1.0.1/specification/a2a.proto) 为规范数据模型，提供 JSON-RPC 2.0、gRPC、HTTP+JSON 绑定；Agent Card 位于 `/.well-known/agent-card.json`，任务有状态机、SSE 流和 push webhook。但它统一的是交互方式，不负责持久化：push 被定义为 at-least-once，客户端幂等只是 SHOULD；Python SDK 默认的 [`InMemoryTaskStore`](https://github.com/a2aproject/a2a-python/blob/main/src/a2a/server/tasks/inmemory_task_store.py) 是进程内实现。它适合做跨主机、跨厂商的委派接口，生产环境要补持久 TaskStore、鉴权、配额、超时和接收端去重。一个常见误区是把 Agent Card 的服务发现当成调度已经完成：卡片只说明能力与端点，重试、取消、订阅和持久化仍由网关实现。对 2–3 台 PC，只需在 Tailscale 后放一个薄网关，不能把 A2A 当数据库或调度器。

### 3. ACP（Agent Client Protocol）

[ACP](https://github.com/agentclientprotocol/agent-client-protocol) 由 Zed 主导，稳定协议为 v1，[v2 Preview 公告](https://agentclientprotocol.com/announcements/acp-v2-preview)日期为 2026-11-20，采用 Apache-2.0。它用 JSON-RPC 2.0 连接编辑器和本地编码 Agent，当前标准传输是 stdio（由客户端拉起子进程）；v2 预览加入后台工作、子 Agent、重放/重试、prompt 生命周期与 `messageId`，但[远程 HTTP/WebSocket 传输](https://agentclientprotocol.com/protocol/v2/transports)仍是 RFD。因此它不是跨机 Agent 通信方案，而是把 Claude Code、Codex、OpenCode 等接入统一桌面或 Web 控制台的适配层，不提供持久账本、发现或调度。它与 MCP 的关系可以这样记：MCP 偏向让 Agent 调工具、读资源，ACP 偏向让客户端驱动 Agent 会话；两者可以同时用，但都不等于多 Agent 任务账本。另需避免歧义：IBM/BeeAI 的 **Agent Communication Protocol** 已于 2025-08-25 [并入 A2A](https://github.com/orgs/i-am-bee/discussions/5)，不应再作为独立项目选型。

### 4. Beads

仓库已由 steveyegge/beads 迁至 [gastownhall/beads](https://github.com/gastownhall/beads)。检索时稳定版为 **v1.4.0**（2026-12-10；另有 v1.4.1-rc.3），采用 MIT 许可证。核心是 Dolt 后端的任务与依赖账本：`bd ready` 查可执行任务，`bd update <id> --claim` 原子认领，`bd serve` 支持多写者 server 模式；[MCP Server 文档](https://beads.gascity.com/integrations/mcp-server.md)里的 `beads-mcp` 面向无 shell 的客户端，要求运行环境 PATH 中有 `bd`。跨机靠 `bd dolt push/pull` 经 Git remote 的 `refs/dolt/data` 同步（[`sync-concepts`](https://beads.gascity.com/core-concepts/sync-concepts.md)），本质上是异步同步，不是实时消息总线。最小工作协议就是“查 ready、认领、完成”，Agent 只需读写同一账本，具体编写与重试仍由外层控制。它适合让 2–3 台机器共享“待办、依赖、已认领、已完成”的事实源。缺口在于：并发交给 Dolt 合并与 server 模式，不是低延迟协调；[1.4.0 迁移是单向的](https://beads.gascity.com/getting-started/upgrading.md)，升级前须停 Agent、`bd serve` 与其他写者并备份。

### 5. Gas Town

全名 Gas Town，[仓库](https://github.com/gastownhall/gastown)采用 MIT 许可证。[官网](https://yegge.ai/gastown)称它于 2026 年以 v1.0 发布、现已退役，[仓库 README](https://github.com/gastownhall/gastown)引导用户使用 Gas City 的 Gastown pack。Mayor、Deacon、Witness、Refinery、Polecat 等角色，以及 Town/Rig、worktree Hooks 与 Convoys 的设计，可见 [`docs/design/architecture.md`](https://github.com/gastownhall/gastown/blob/main/docs/design/architecture.md) 和 [`docs/overview.md`](https://github.com/gastownhall/gastown/blob/main/docs/overview.md)。它只值得作为概念史和迁移参考；多机能力和后续维护情况未知，不应作为新部署候选。

### 6. Gas City

[Gas City](https://github.com/gastownhall/gascity) 是 Gas Town 的继任控制面；[CHANGELOG](https://github.com/gastownhall/gascity/blob/main/CHANGELOG.md) 显示检索时版本为 v1.5.3（2026-12-16），采用 MIT 许可证。它把运行时放在 [`internal/runtime/`](https://github.com/gastownhall/gascity/tree/main/internal/runtime)（tmux、subprocess、exec、ACP、K8s、hybrid、herdr），把账本访问抽象在 [`internal/beads/`](https://github.com/gastownhall/gascity/tree/main/internal/beads)（BdStore、FileStore、MemStore）。[配置文档](https://docs.gascity.com/guides/configuring-an-agent)明确 `[session] provider` 可以是 `tmux`（默认）、`subprocess`、`k8s`、`ssh:user@host`、`exec:`，因此支持“一个控制器加远程执行机”。但这不是多控制器联邦：[`split-storage-classes`](https://docs.gascity.com/runbooks/split-storage-classes) 说明，在远程运行时下，mail、nudges、session lookups 等基础设施类命令会被拒绝，直到 worker-site transport 出现。它的定位比 Paperclip 更偏自治运行时与 pack 化角色，而不是通用 Web 项目管理；它适合愿意维护 tmux、jq、git、dolt、bd、flock 的重度多 Agent 工厂，但放在 2–3 台个人电脑上偏重。

### 7. Paperclip

[Paperclip](https://github.com/paperclipai/paperclip) 是 MIT 许可的自托管 Node/Web 控制面，检索时版本为 v2026.1214.0（2026-12-14），要求 Node.js 24.11+、pnpm，可使用嵌入式或外部 Postgres。核心是“有限心跳运行加数据库状态”：[`durable-continuation-scheduler.md`](https://github.com/paperclipai/paperclip/blob/master/doc/architecture/durable-continuation-scheduler.md)写明它不保持 Agent 进程常驻，任务延续由数据库状态表示，并在启动时及默认每 30 秒调度恢复；[`heartbeat/queue.ts`](https://github.com/paperclipai/paperclip/blob/master/server/src/services/heartbeat/queue.ts)处理 wakeup 入队、合并和恢复，[`wake-queue/adapters/postgres.ts`](https://github.com/paperclipai/paperclip/blob/master/server/src/modules/wake-queue/adapters/postgres.ts)用 Postgres 锁做准入。管理概念（[core concepts](https://github.com/paperclipai/paperclip/blob/master/docs/start/core-concepts.md)）包括公司、Agent 适配器、Issue 原子 checkout（冲突返回 409）、Routine、预算和审批。同一台机器上的 Agent 之间，主要通过共享 Issue、评论、上下级关系与 wakeup 交接协作；是否存在跨主机的点对点消息总线路由，公开资料尚未证实（未知）。目前可证实的跨机方式是单实例经 LAN/Tailnet 供其他机器以浏览器访问；多机 runner、HA 或联邦功能也未在公开文档中证实。缺口是比 Beads 重、依赖 Postgres，预算硬停可能因用量上报或在途工作而滞后，Agent Chat 仍属实验性。

### 8. Ruflo

[Ruflo](https://github.com/ruvnet/ruflo)（原 claude-flow）是 MIT 许可的 TypeScript 项目，npm `ruflo` 检索时版本为 3.88.0，要求 Node ≥20；[`docs/STATUS.md`](https://github.com/ruvnet/ruflo/blob/main/docs/STATUS.md) 称 MCP 服务器暴露 323 个工具，另有 CLI 与 32 个插件。它不只是 swarm 编排：[v3.40.0（2026-09-09）](https://github.com/ruvnet/ruflo/releases/tag/v3.40.0)已加入跨主机 federation 与 claims。直接证据是 [`cross-host-federation/SKILL.md`](https://github.com/ruvnet/ruflo/blob/main/plugins/ruflo-bbs-federation/skills/cross-host-federation/SKILL.md)：agentbbs 用 HTTP 拉取，固定 Ed25519 公钥，每 15–30 秒执行 `federation_bbs_sync`，并明确说明 work claim 只是消息，需要与运行时的 `claims_*` 镜像；[`federation.md`](https://github.com/ruvnet/ruflo/blob/main/plugins/ruflo-federation/commands/federation.md)有 peer、trust、预算和 `maxHops` 命令，[`docs/federation/README.md`](https://github.com/ruvnet/ruflo/blob/main/docs/federation/README.md)描述五级信任与熔断。它适合愿意做密钥固定、接受最终一致性的多机 Agent 试验；覆盖 swarm、memory、hooks 等功能，远超本需求，学习和升级成本高。缺口是没有全局原子 claim，离线并发只能靠消息层做确定性归并；远程跨网建议使用 Tailscale；本地回环 MCP 在没有 token 时仍可能未鉴权，须查看 [CHANGELOG](https://github.com/ruvnet/ruflo/blob/main/CHANGELOG.md) 中的安全项。

### 补充：DBOS Transact 与历史项目

[DBOS Transact](https://github.com/dbos-inc/dbos-transact-ts)（MIT 许可证；支持 Python、TypeScript、Go、Java、Rust）把工作流与步骤检查点写入 Postgres，部分 SDK 在开发期可用 SQLite，不需要独立的编排服务器；[架构文档](https://docs.dbos.dev/architecture)与[持久执行说明](https://www.dbos.dev/durable-execution)指出，数据库事务可以做到 exactly-once effects，外部 API 副作用仍是 at-least-once，因此需要幂等键。它适合作为“自研薄调度器”的底座，但不提供 Agent 适配器、UI 或审批。IBM/BeeAI 的旧 ACP 已并入 A2A，只具有历史意义。

## 按需求快速判定

- **想让同一台机器上的 Claude Code、Codex、OpenCode 不互相踩文件，并留下可查记录**：选 MCP Agent Mail；它不解决跨机问题。
- **想让两台机器上的 Agent 异步接单，任务状态可查，断线也不丢**：选 Beads 做账本；它不负责替你启动 Agent。
- **想让其他电脑上的人看进度、改优先级、设预算、审批，并让 Agent 自动重新被唤醒**：选 Paperclip；但要接受它是中心化服务。
- **想让外部或异构 Agent 按标准互相发现并委派**：在中心机上加 A2A 网关；Agent Card 是目录，持久化、去重和权限仍需自建。
- **想自动生成并运行需要重试的长流程，且愿意写代码**：用 DBOS Transact 做持久执行底座。
- **想让多台机器上的 Agent 形成对称集群**：Ruflo 目前最接近，但只应按最终一致试验来评估；Gas City 是单控制器扩展远程 worker，不是对称集群。

**推荐拓扑（2–3 台 PC）**：A 为主力机，运行 Paperclip、本机 Agent Mail，可选 Beads；B、C 默认只通过浏览器访问 A。网络使用 Tailscale 或 WireGuard，A 上的服务只监听 Tailnet 地址并开启认证。跨机“从 A 自动启动 B 上的 Agent 并受预算约束”需要多机 runner 能力：Paperclip 尚未证实，Gas City 有 SSH、K8s 运行时但受前文所述命令限制；在验证前，B、C 上的 Agent 应由本机计划任务或人工启动，再把任务写回 Beads 或 A 上的 Paperclip。若部署 A2A 网关，应放在 A 上，把收到的任务落成 Paperclip Issue 或 Bead，并记录外部任务 ID 映射以便去重。

**三个容易误判的点**：第一，协议规范不等于运行时，A2A 与 ACP 都需要宿主实现；第二，Git 同步不等于锁，Beads 的离线并发要由 server 模式或单写者约束；第三，界面能打开不等于多机就绪，Paperclip 与 Agent Mail 的远程访问都要单独验证认证、备份和恢复。

## 可执行取舍

- **A. 最少自建（推荐）**：常开的主力 PC 运行一个 Paperclip 实例，其他 PC 只使用浏览器和现有 Agent CLI；同机多个 Agent 需要收件箱与文件租约时，再安装 MCP Agent Mail；跨机委派全部走 Paperclip 的 Issue 与心跳，不再另写调度器。代价是要接受 Node、Postgres 与项目快速迭代。
- **B. 只要账本、不要 UI**：Beads（Dolt，优先 server 模式）加私有 bare Git remote 或内网 Git 同步，每台机器各自运行单机 Agent Mail。确实需要跨框架“委派协议”时，在主力机上放一个 A2A 薄网关并接持久 TaskStore；确实需要可恢复长任务时，再用 DBOS。这条路线在平台层面最省，但适配代码要由你维护。
- **C. 不推荐**：为 2–3 台机器上 Ruflo federation 或 Gas City 全域——前者能用但一致性弱、信任配置多，后者依赖与远程命令缺口大；Gas Town 直接排除；也不要把 MCP Agent Mail 改造成多机联邦，作者已明确它不是分布式系统。

如果今天开工：先选出常开的主力机并固定内网或 Tailnet 地址；再运行 Paperclip 单实例，用一个真实多步任务做重启演练；同机 Agent 冲突明显时再加 Agent Mail，非回环访问必须加 token；最后按需引入 A2A 网关或 Beads，不要一开始就上 Dolt、K8s 或联邦。

**Windows 为主力机的现实约束**：Gas City 文档要求 tmux、jq、git、dolt、bd、flock，其中 tmux 与 flock 基本意味着需要 WSL/Linux 环境，因此不能把它当作原生 Windows 方案；MCP Agent Mail 的官方安装与 Docker 示例以 Linux 为主，Windows 原生支持尚未核实；Paperclip 基于 Node.js，但嵌入式 Postgres 在 Windows 上的行为尚未核实；Beads、A2A、ACP、DBOS 的运行时能否在 Windows 上安装并常驻，也应先做快速验证。较稳妥的部署是：Windows 主力机负责浏览器、编辑器和本机 Agent；把需要 tmux、Postgres、Dolt 的控制面放进 WSL2 或一台常开的 Linux 小主机，网络仍走 Tailnet。这不改变“不租云服务器”的前提，但会增加本机运维与跨系统排障成本，选型时必须计入。

## 可证伪验收

1. **崩溃恢复**：向 Paperclip 提交一个可执行多步任务，运行中杀掉 Node 进程再启动；检查运行记录是否从 queued/running 恢复，以及是否重复执行已经记录过副作用的步骤。未通过就不满足“杀进程后恢复”。
2. **双机争抢**：两台 PC 同步同一 Beads 库后，同时执行 `bd update <id> --claim`；应恰好一方成功、另一方报冲突，而不是两边都执行。失败说明需要单写者或中心锁。
3. **重复投递**：让 A2A 网关把同一任务的完成通知重复 POST 两次（或由代理重试）；客户端应只生成一个结果或一行记录。失败说明缺少幂等键。
4. **认证边界**：把 Agent Mail 绑定到 LAN 或 Tailnet 但不设 token/JWT，从另一台没有凭证的机器调用写工具；按官方威胁模型，即使网络可达也必须判为失败。
5. **联邦一致性**：两个 Ruflo 节点离线时，分别针对同一资源发布 `ClaimIssued`，各自先产生副作用再同步；同步后虽然只能有一个 owner，但如果第二个副作用已经发生，就证明 claims 不能替代原子锁。
6. **远程运行时**：Gas City 设置 `[session] provider="ssh:user@host"` 后，从控制器调用 nudge 或 mail；若被拒绝，就符合文档中“远程会话拒绝基础设施类命令”的限制。

## 未知与边界

未做代码审计、性能实测或部署人力实测；Paperclip 的多机 runner 与联邦、Gas City 的跨主机基础设施面、Ruflo 对等锁的独立审计、Gas Town 的最新 tag 都未核实；许可证只核对了各项目的根许可证，未审计依赖与商标。**证据分级**：代码、许可证与发布页属于高可信证据；README 的功能清单和官网营销数字（例如工具数、准确率）未独立验证；第三方转载只作线索，不作结论。