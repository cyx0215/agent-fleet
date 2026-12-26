# Agent Fleet 独立架构设计与深度评审报告

- **评审日期**：2026-12-21
- **评审对象**：`E:\model-lab\agent-fleet`（产品设想、两轮调研资料、`docs/design.md`、`docs/evidence.md`、`docs/pilot.md`）
- **评审方法**：先完整通读需求、10 份专题调研、125 个开源项目证据索引、本地测试记录及独立外部查证，在未阅读现有设计文档前形成独立架构方案，再阅读 `docs/design.md` 与 `docs/evidence.md` 开展逐项对比与反向评审。
- **证据分级图例**（全文严格区分，不虚构任何未实测数据）：
  - `[已验证事实]`：本机可复现执行结果、本地采集数据或已核对仓库 LICENSE/源码原文。
  - `[官方文档声明]`：项目官方文档、Release Notes、OpenAPI/Protocol 规范中的公开说明（未经本机实测）。
  - `[源码存在但未实测]`：在固定版本/提交源码中确认存在实现路径，但未在本机真实环境跑通。
  - `[工程推断]`：基于分布式系统、操作系统与客户端工程规律作出的架构推理。
  - `[尚待验证的假设]`：对真实效率、兼容性、功耗或性能的假设，需由实机实验证伪。

---

## 1. 核心结论与执行摘要

### 1.1 一句话核心判断

Agent Fleet **值得长期自研，但绝不能做成“又一个包壳第三方宿主的通用 Agent 聊天器”**。在 2026 年底已有 125+ 开源 Agent 管理器与远控工具的背景下，真正具备长期生产价值和差异化的定位是：

> **面向 2–3 台个人电脑与 1 部手机的、低侵入原生的“常驻模块席位 + 契约驱动跨机协作 + 算力卸载”分布式研发协同底座。**

### 1.2 六大关键架构决策

1. **否定“重型第三方宿主套壳路线”（与现行方案的最大分歧）**：`docs/design.md` 首推“复用无界面第三方宿主（Paseo/Trizano/Ghostex）+ 自研独立双端”的模块组合路线。本文认为该路线会陷入**“夹心层双权威陷阱”**——自研双端本就是全项目最重的工作量，却还要为高速演进的 0.x 外部宿主写脆弱的桥接、兜底非原子跨机窗口与承担 AGPL/协议变更风险。**正确路径是：用现成产品（Trizano/Ghostex/Longarm）做 1–2 周零代码业务价值验证；一旦进入自研独立应用，后端直接自研极简单一 Go 二进制 `fleetd`（Hub+Worker 合体、SQLite WAL、空闲目标 20–40 MiB），直连官方原生 Agent 协议**。
2. **双层职责与算力解耦模型**：用**“常驻模块席位（Module Seat）”**承接长期代码所有权与上下文连续性（配合里程碑会话轮转），用**“短生命周期交付 Worktree + 无状态算力卸载作业（Compute Offload）”**动态调度闲置电脑 CPU/内存/GPU，破解“上下文粘性 vs 闲置算力利用”的根本矛盾。
3. **原生保真优先于“最低公分母统一”**：不对 Codex、Claude Code、OpenCode 强行降维到单一 ACP 或通用聊天协议。后端对三家分别直连其一手原生控制面（Codex `app-server` stdio / Claude Code 双向 `stream-json` + Hooks / OpenCode HTTP+SSE），长尾工具用 ACP 兜底；跨机协作通过**本机动态注入的薄 MCP Server（`fleet-collab-mcp`）**实现，**100% 零侵入保留**原生 Skills、Plugins、MCP、Hooks、`AGENTS.md`/`CLAUDE.md`、原登录态与原生子智能体。
4. **结构化有界协作替代裸聊天**：跨机 Agent 协作基于“结构化契约工单 + 有界线程（默认上限 3 轮、显式权限图、不可变 Git Commit 锚点）+ 人类同频道一等参与”，从协议层根除死循环互聊与 Token 失控。
5. **诚实面对移动与私网物理约束**：采用**单权威中心 Hub（SQLite WAL）+ 自治执行 Worker（Shim 保活）+ 瘦端事件游标补拉**；私网优先复用 Tailscale/WireGuard；Android 锁屏通知与私网数据面彻底解耦，提供“无载荷盲唤醒通道（Blind Wakeup）”可选插件解决 Android Doze 休眠难题；无公网 Git 托管时由 Hub 内置轻量 Git Smart HTTP Bare Repo 兜底跨机提交与原子合并。
6. **务实技术栈**：后端（Hub + Worker + 嵌入式 MCP + CLI）首选 **Go + SQLite（WAL）**（Rust 为强备选）；最终独立双端推荐 **Windows（Tauri 2 + React/TS）+ Android（Kotlin + Jetpack Compose）**，共享由 OpenAPI/JSON Schema 生成的强类型薄契约（极速 MVP 备选 Tauri 2 共享 Web UI 或 Flutter）。

### 1.3 “20% 工程量撬动 80% 价值”的极简捷径

如果希望在**不写任何移动/桌面 App、不造完整控制面**的前提下，用极小工程量在 2 周内拿到 70%–80% 的真实多机研发收益，最优精简方案是：
- **核心编排与原生保留**：各电脑直接跑原生 Codex / Claude Code / OpenCode；
- **跨机协作层**：仅开发一个极轻的 **`fleet-hub`（单 Go 二进制 + SQLite，约 2000–3000 行代码）+ `fleet-collab-mcp`**，让 2–3 台电脑上正在运行的原生 Agent 通过 MCP 互相发现模块席位、发结构化契约单、同步 Git SHA、并通过 Webhook/本地监听唤醒对端；
- **算力卸载层**：直接组合开源 MIT 项目 **Longarm（`lubobill1990/longarm`）** 将编译、测试与 E2E 卸载到闲置机；
- **手机端过渡**：在自研独立 Android App 就绪前，用 `fleet-hub` 自带的极简自适应移动端 Web/PWA 审批页（跑在 Tailscale 私网 + ntfy 盲唤醒）完成审批、看 Diff、插话与合并。待该最小闭环连续在真实日常开发跑满 2–4 周证明提效后，再投入研发独立桌面与 Android 原生应用。

---

## 2. 对产品定位的独立判断

### 2.1 Agent Fleet 真正值得开发的核心价值是什么？

市面上 90% 的开源工具在解决同一个浅层问题：“怎么在手机或统一窗口里给单个电脑上的多个终端套壳聊天”。这个赛道已高度内卷（Paseo、T3 Code、Ghostex、Trizano、Kettu、Happier、Orca、Lody 等）。

Agent Fleet 真正值得长期投入的核心价值只有三个：
1. **工程态跨机协作（Engineering-Grade Cross-Machine Collaboration）**：把多台电脑上的异构 Agent 从“孤立聊天窗口”变成“按模块长期负责、通过契约与 Git 提交协同、人类随时拍板的小型工程团队”。
2. **原生能力零折损（Zero-Degradation Native Harness）**：不为了“统一管理”阉割 Codex、Claude Code、OpenCode 各自最强、迭代最快的原生特性，而是作为外围工程指挥层增强它们。
3. **主力机保护与闲置算力安全榨取**：让主力机保持丝滑、草稿绝对安全，同时把高耗时的构建、测试矩阵、独立只读审查和并行模块开发无感卸载到 1–2 台闲置 Windows/Linux 设备上。

### 2.2 多机协作能否形成区别于现有产品的竞争优势？

**可以，但前提是切入“团队工程语义”，而不是停留在“多机列表 + 发条消息”。** `[工程推断]`

现有产品对多机的理解停留在三类初级形态：
- **多主机聚合视图**（Orca、Kettu、Happier）：只是把多台机器的聊天列表拼在一个界面里，Agent 之间依然靠人手工复制粘贴；
- **无状态远程委派**（T3 Code `delegate_task`、Trizano `orch`）：偏“父任务发一条一次性子任务，等一句话回报”，缺乏模块长期所有权、接口契约版本化、多方群组讨论与状态机约束；
- **裸消息信箱**（Kampung MCP、AI Maestro AMP）：只传自由文本，缺少 Git 基准提交校验、审批门禁、失败恢复对账与 Token 防死循环机制。

如果 Agent Fleet 把 **“模块常驻席位 + 契约化有界线程 + 不可变 SHA 交付 + 人类一等接入 + 重型算力卸载”** 打通，在真实日常多端/前后端联调开发中具有极强粘性。

### 2.3 如何避免成为“又一个功能相似的 Agent 管理器”？

坚守 **“四不做”** 原则：
1. **不做自研通用 Agent 循环 / 模型网关**：绝不自己重写 tool-use loop 或抽象统一 LLM SDK，永远做原生工具的“外骨骼”。
2. **不做重型虚拟办公室 / 角色人格 / 复杂拖拽画布**：不学 Gas Town / Paseo Flow 堆砌重型工作流画布和拟人化人设，保持真实软件工程的简洁直觉。
3. **不做全能 IDE 或复杂冲突编辑器**：手机与桌面端只负责指挥、协作、审阅关键 Diff 与受控合并，复杂编码与三方冲突交回本地 IDE 或发给 Agent 处理。
4. **不做企业级多租户云平台**：坚持为“1 位开发者 + 2–5 台自有设备 + 1 部手机”做极致轻量化，不引入 K8s、Postgres、Redis、消息队列等重型运维负担。

### 2.4 当前产品设想中的伪需求、矛盾与误区

| 编号 | 设想中的潜在误区/矛盾 | 批判性分析 | 建议修正方向 |
|---|---|---|---|
| **M1** | **双端“完全同等能力”演变成“双端 UI 功能对等”** | 业务权限同权（手机能建单、审批、续聊、触发合并）是刚需；但在 6 寸屏做并排大 Diff、复杂终端分屏、手动解 Git 冲突是伪需求，研发成本翻倍且体验差。`[工程推断]` | 明确为**“业务权力 100% 同权，交互形态按端剪裁”**；移动端聚焦通知、审批、讨论、逐文件 Diff 与一键受控合并。 |
| **M2** | **“零公网服务器”与“Android 锁屏即时低功耗审批”物理冲突** | Android Doze 机制、OEM 杀后台、单一 `VpnService` 槽位及 Android 15 前台服务 6 小时限制（专题 08/09 `[官方文档声明]`）决定了纯内网长连接在熄屏后必然休眠断链或剧烈耗电。 | 将**控制面数据（纯私网直连）**与**盲唤醒通知（仅发无敏感内容事件 ID，可选自建/免费 ntfy 或 FCM）**解耦，允许用户按隐私偏好二选一。 |
| **M3** | **把“多台电脑并行跑 Agent”等同于“必然成倍提速”** | 若多机共享同一云账号，仍受同一 RPM/TPM 额度限制；强耦合单模块并行改动会引发合并冲突与人类审查拥堵（审查带宽成为新瓶颈）。`[工程推断]` | 明确多机真正提速场景：**跨端/跨模块解耦并行、异构系统环境（Win+Linux+Android）、重型构建/E2E 卸载、独立异构模型审查**。 |
| **M4** | **把“导入已有会话”混同为“无损热接管正在运行的原生进程”** | Paseo `#8295`/`#12805` 证明双写同一原生会话会导致每轮失败 `[官方文档声明]`；多数 CLI 独占 stdio 与本地状态文件。 | 严格分级承诺：**L1 只读浏览、L2 离线原生续聊（主承诺）、L3 仅对原生 CS 架构（如 OpenCode serve）提供受控活接管**。 |
| **M5** | **用“单会话无限长期持续”承载模块连续性** | 连续跑 5–10 个功能后必然触及上下文腐化（Context Rot）与暴力压缩，反致代码质量劣化。`[工程推断]` | 采用**“模块常驻档案（Repo 级契约/ADR/Module Brief）+ 里程碑会话轮转（Epoch Rollover）”**，上下文连续性靠结构化摘要与代码锚点继承，而非无限拉长单一会话。 |

### 2.5 最可能真正提高个人开发者生产效率的 4 项能力

1. **主力机零卡顿卸载**：在主力机专注写 UI/架构时，一键把 Gradle/Cargo/Docker 构建、全量测试与 E2E 扔给闲置 Linux/Windows 机器执行并回传精准失败摘要。
2. **异步闭环交付（离开电脑不中断研发）**：下班/通勤前在 PC 派发 2 个清晰模块任务，路上在 Android 手机处理 2–3 次权限审批与架构澄清、审阅紧凑 Diff、批准通过测试的 PR 合并。
3. **跨模块自动联调（消灭复制粘贴）**：后端 Agent 改完接口并推提交后，自动携带 OpenAPI/Schema Diff 与 Commit SHA 通知前端/Android Agent 续跑并触发联动回归测试。
4. **异构交叉审查（第二意见）**：Codex 写完的代码，自动由另一台机器上的 Claude Code 基于精确 Diff 只读审查潜在边界 bug 与安全风险，把人类审查时间压缩 50% 以上。`[尚待验证的假设]`

---

## 3. 现有方案的反向评审（针对 `docs/design.md` 与 `docs/evidence.md`）

总体评价：现有 Codex 团队产出的调研与提案**纪律极高、不轻信宣传、分布式正确性直觉非常出色**，远超一般 AI 架构文档水准。但站在长期独立产品架构师视角，仍存在若干战略级偏差与工程盲区。

### 3.1 哪些判断正确，值得完全保留？

1. **分布式正确性底线极其准确**：单权威 SQLite 写入进程、主力机默认零自动接单、禁止隐式上传草稿、单写入者原则、失联标“状态未知”绝不盲目改派、同号同参幂等/同号异参拒绝（借鉴 Harness Remote `[源码存在但未实测]`）、审批绑定源/目标/候选提交且版本变化即作废（`tools/check-git-approval.ps1` `[已验证事实]`）。
2. **源码级证伪思维**：精准核查出 Trizano `orch.go` 的三步非原子窗口、Ghostex `remote_relay.rs` 的内存有时限等待表、Takt `gitship.go` 使用 `git add -A` 误夹带未跟踪草稿的风险，以及 Paseo `0.22.1` 插件生命周期不转发边界 `[源码存在但未实测]`。
3. **拒绝拟人化包袱与总控黑箱**：明确“按项目分工、模块上下文与构建卸载分离、不要虚拟员工人设和必经总控 AI”。

### 3.2 哪些判断证据不足？

1. **“首选模块组合（复用第三方无界面宿主 + 自研独立双端）”缺乏长期维护成本证据**：`docs/design.md` 假定 Paseo/Trizano/Ghostex 的公开外部接口能低成本支撑“首次写入前强制校验、跨重启待审批重建、唯一写入者控制”。但实际上 `docs/evidence.md` 自己已发现三者在这些关键点均存在结构性缺口——**证据本身指向“不宜以它们为底层黑盒引擎”，结论却依然推荐优先走模块组合，存在“证据与决策脱节”**。
2. **“首选 Rust 共享代码”的依据薄弱**：`docs/design.md` 仅以“便于共用平台进程管理和桌面工具链”为由倾向 Rust，未评估 Tauri 桌面壳与独立后台服务本就进程分离、实际共享代码极少的事实，也未对比 Go 在单二进制跨平台编排、子进程/SSE/SQLite 维护效率上的优势（事实上本次调研中架构最贴近的 Trizano、Takt、Woodpecker、Tailscale 均为 Go）。
3. **轻率排除原生 Kotlin Android**：`docs/evidence.md` 以一句“专题 02 对 Kotlin 原生的偏好并非本项目要求”就将焦点缩回 Tauri 2 + React，缺少对 Tauri 2 Android WebView 在大 Diff 滚动、软键盘、后台通知唤醒及电量消耗方面的真实证据支撑。

### 3.3 哪些地方存在过度设计？

1. **强要求本地“独立集成目录合成候选 Z”并阻断托管端 Squash/Rebase 合并**（`docs/design.md` 第 62–63 行）：个人 2–3 台电脑日常开发 90% 是单功能 PR 直接合入 `main`。强制每单引入独立集成工作树并排斥 GitHub/GitLab 常见的 Squash Merge，把企业级 Merge Train 复杂度搬进个人工作流，得不偿失。多任务联合集成应作为按需触发的普通集成任务，而非每次合并的必经前置环节。
2. **个人 Windows 机上的“独立执行账户/系统隔离”设想**（`docs/design.md` 第 59 行）：在个人 Windows 11 上新建低权限本地账号运行 Codex/Claude Code，会直接切断用户 OAuth 登录、SSH Agent、Git Credential Manager、工具链与 SDK 缓存，导致极高配置摩擦。个人机应以“专用执行克隆根目录 + 路径白名单 + 原生工具沙箱 + 分支写入隔离”作为现实边界。
3. **试点阶段过早拉满重型压测矩阵**（`docs/pilot.md`）：尚未验证最小闭环可行性，就规划 30 次故障注入 + 200 次响应压测 + 10 轮裸跑交替 + 24 小时稳定性 + 5 组效率对照，容易造成“测试仪式过重、产品迟迟无法开工”。应拆分为 **3 天生死探针** 与 **Beta 发布前回归门槛**。

### 3.4 哪些地方低估了工程复杂度？

1. **“第三方宿主 + 自研双端”的双状态机同步复杂度**：一旦第三方宿主（如 Paseo 或 Trizano）重启、升级协议或自身断线，Fleet 控制面与宿主内部 SQLite 会产生难以对账的“半游离状态”，排障链路拉长一倍。
2. **Tauri 2 Android 端的生产级打磨难度**：WebView 渲染 5000 行 Diff、高频流式 Markdown 刷新不卡顿、输入法遮挡、Android 14/15 后台通知直达审批页、OEM 省电杀进程后的无感状态重建，远比桌面端复杂得多。
3. **跨机器常驻会话的上下文腐化管理**：仅靠“同一模块回到原会话”无法长期运转，缺少会话压缩边界、结构化记忆沉淀与会话轮转（Epoch Rollover）机制。
4. **Windows 原生进程树终止与路径/编码边界**：`tests.csv` 中 Trizano 仅仅因为 `.exe` 后缀和正反斜杠就导致 3 个 E2E 用例失败 `[已验证事实]`；Windows 下清理 Agent 派生的 grandchild 构建进程必须依赖 Windows Job Object（如 Takt 的做法），普通 `kill` 会遗留大量僵尸进程。

### 3.5 哪些关键问题被遗漏？

1. **跨机 Agent 协作的具体低侵入注入协议**：`design.md` 写了协作原则，但没回答“原生 Claude Code / Codex / OpenCode 在不魔改循环的前提下，靠什么具体工具/钩子主动发起跨机求助与被唤醒”。
2. **Android 熄屏 Doze 状态下的通知到达通道**：只写“通知只定位”，回避了无公网服务器时通知如何穿透移动网络与 Android Doze 唤醒手机。
3. **无公网 Git 托管（纯本地/私有未托管仓库）时的多机交付方案**：只写“无远端先用丢弃裸仓验证”，未提供正式生产可用的零运维内网裸仓中转设计。
4. **全局模型订阅额度/并发预算治理**：多机共用同一个 ChatGPT/Claude 订阅或 API Key 时的 429 退避、优先级配额与费用熔断机制缺失具体方案。
5. **会话隐私与敏感信息脱敏审计**：跨机消息与产物附件传递时，如何防止 Agent 无意把 `.env`/API Key 粘进协作消息发往另一台电脑或手机推送。

### 3.6 哪些安全或稳定性风险可能在实际生产中暴露？

1. **第三方宿主升级断崖**：Paseo、T3 Code、Ghostex 均为高频迭代的早期项目（一天发数版），依赖其内部接口或插件 API 极易在某次升级后大面积失效。
2. **AGPL-3.0 传染与合规边界模糊**：Trizano、Kettu、HAPI、TaroBird、Takt 均为 AGPL-3.0；若未来 Agent Fleet 走独立分发、团队协作或商业化路线，在后端嵌入或深度改造它们将触发强制开源风险。
3. **Prompt Injection 通过跨机消息横向提权**：若机器 B 的 Agent 读到恶意外部依赖/网页，向机器 A 发送含诱导指令的协作消息，如果消息直接被当成高权限用户输入执行（类似 T3 Code issue `#24667` `[官方文档声明]`），将造成跨机越权写入。必须严格执行“跨机消息一律封装为不可信数据块（Untrusted Peer Envelope）+ 目标节点权限降级/需审批”。
4. **Claude Agent SDK TypeScript 专有商业条款风险**：专题 06 已核查 `@anthropic-ai/claude-agent-sdk` 的 license 指向商业条款 `[官方文档声明]`；若核心绑定 TS SDK 可能受再分发限制，而调用用户本机已安装的原生 `claude` CLI 双向 `stream-json` 协议可规避代码层专有依赖。

### 3.7 哪些组件可以完全省掉？

1. **省掉“第三方重型宿主中转层”**（Paseo/Trizano/Ghostex Daemon）：直接用 `fleetd` 原生对接官方 CLI/Server 协议。
2. **省掉“独立的本地集成目录 Merge Train”**（首版）：单任务分支测试合并即可覆盖绝大多数场景，多任务联调按普通集成任务处理。
3. **省掉“独立数据库/消息中间件/容器集群”**：不要 Postgres、Redis、RabbitMQ、NATS、Dolt、Temporal、Docker Compose 编排。单文件 SQLite WAL + Go 内存事件总线 + 持久化 Outbox 足以稳扛 2–5 台机器。
4. **省掉“独立私有 Git 平台（Gitea/Forgejo）的强制部署”**：用户无公网托管时，用 `fleetd` Hub 内置的 100 行 Git Smart HTTP Bare Repo 即可解决内网多机代码同步。
5. **省掉“常驻总控 AI（Orchestrator Agent）”**：人即总控，模块 Agent 扁平协作，需要规划助手时由人按需开启一个普通只读规划会话即可。

### 3.8 哪些开源项目被低估或高估？

- **严重被遗漏/低估的高价值项目**：
  1. **Longarm（`lubobill1990/longarm`，MIT）** `[官方文档声明]`：此前两轮调研完全遗漏！MIT 许可，专为个人闲置机池设计，Hub 与 Worker 解耦、独立 Shim 进程断线保活、支持原生 Windows/Linux Worker、提供 `fleet_*` MCP 工具、支持未提交工作树同步与会话跨机迁移。**在算力卸载和 MIT 许可友好度上明显优于 AGPL-3.0 的 Takt**！
  2. **Harness Remote（`giuliastro/harness-remote`，Apache-2.0）**：`evidence.md` 只抽取了它的幂等记账逻辑，低估了其“Native Sessions as Source of Truth + 跨 Harness 上下文显式交接（Claude ➔ Codex ➔ OpenCode）”的产品哲学价值 `[官方文档声明]`。
  3. **Lody（`LodyAI/Lody`，Apache-2.0）**：采用 ACP + Iroh 加密传输 + Kotlin/Jetpack Compose 原生 Android，对自主构建私网加密传输与原生 Android 极具架构借鉴价值 `[官方文档声明]`。
  4. **AI Maestro（`23blocks-OS/ai-maestro`，MIT）**：虽然其 Node + tmux 底座不适合原生 Windows，但它的 **AMP（Ed25519 签名消息协议）** 与 **长期常驻模块角色组织** 理念被低估 `[官方文档声明]`。
- **被高估的项目**：
  1. **Paseo 作为长期底层的嵌入价值被高估**：它是优秀的成品参考，但其 Node.js 常驻内存偏高（本机 60s 采样工作集 119.83 MiB、私有提交 315 MiB `[已验证事实]`）、插件无沙箱、Android 后台断线 issue 密集、0.x 变动剧烈，适合做对照而不适合作为自研双端的黑盒内核。
  2. **ACP 作为“唯一万能适配层”的预期在部分专题中被高估**：ACP 适合兜底长尾工具（Gemini CLI、Copilot CLI），但对 Codex（`app-server`）和 Claude Code（`stream-json` + Hooks）而言，经过 `codex-acp`/`claude-agent-acp` 多一层转译会增加上游滞后风险和原生能力折损 `[工程推断]`。

### 3.9 是否存在明显更简单、更轻量的架构？

**存在。** 将系统收敛为 **“一个单一后端二进制（`fleetd`）+ 一个嵌入式本地 MCP 桥（`fleetd mcp-bridge`）+ 两个无状态瘦客户端（Desktop + Android）”**：
- 任意电脑只安装一个 ~15–20 MB 的单文件 `fleetd`（零运行时依赖），常驻机以 `fleetd --mode=hub,worker` 启动，其余电脑以 `fleetd --mode=worker` 启动；
- 数据库仅 Hub 上的一个 `fleet.db`（SQLite WAL）；
- 原生 Agent 直接由 `fleetd` Worker 托管其一手官方协议，同时自动挂载 `fleetd mcp-bridge` 赋予其跨机协作与算力卸载工具；
- 桌面端与 Android 端不存任何权威业务状态，只消费同一套版本化 HTTP/JSON + WebSocket/SSE API。

这套架构比“第三方宿主 + 适配胶水 + 独立调度服务 + 外部消息信箱 + 独立集成器 + 自建双端”少掉至少 **3 层进程与 2 套状态存储**，内存、故障面和维护工作量全部减半以上。

### 3.10 如果由我独立主导这个项目，我会如何设计？

见下文第 4 至第 16 节的完整独立设计方案。核心思路：**先用 3 天生死探针核实三家原生协议直连与 Android 唤醒边界 → 4 周交付无 UI 的 `fleetd` 核心 + MCP 跨机协作 + 极简移动 Web 审批页直接投入日常自用 → 6–8 周交付正式独立的 Windows 桌面端（Tauri 2）与 Android 原生应用（Kotlin + Compose） → 按真实收益接入闲置机算力卸载。**

---

## 4. 推荐总体架构

### 4.1 架构拓扑深度对比

| 架构模式 | 优点 | 致命缺陷（面向 2–3 台个人电脑 + 手机） | 判定 |
|---|---|---|---|
| **纯点对点（P2P Mesh，如 AI Maestro / Ruflo）** | 无单点故障 | 2–3 台机引入最终一致性与脑裂；双执行/重复扣费难以根治；手机需同时对接多台机聚合状态，无法保证审批单原子唯一生效；离线消息路由复杂。`[工程推断]` | **不推荐** |
| **纯单机多进程（主力机托管一切 + 手机直连）** | 结构最简 | 主力机合盖休眠/关机后整个舰队瘫痪；重型构建抢占主力机资源；无法利用闲置机器。 | **不满足核心诉求** |
| **重型分布式微服务（Postgres + Redis + Queue + Docker）** | 吞吐高、易水平扩展 | 面向 2–3 台个人电脑纯属过度工程，运维、内存、Windows 兼容性灾难。 | **坚决排除** |
| **混合联邦（多 Hub 互联，如 Paseo / TaroBird）** | 各机自治 | 历史分散不统一；权限交集与一跳限制复杂；手机操作需区分当前归属 Hub；跨 Hub 协调者故障转移困难（专题 03 `[官方文档声明]`）。 | **次选，偏复杂** |
| **单权威轻中心 Hub + 自治 Worker + 瘦端（本方案首选）** | 单 SQLite ACID 事务根除并发/幂等/审批竞态；单二进制零依赖；Worker 持 Shim 自治抗 Hub 重启；Android 单入口统一视角；内存极低。 | Hub 所在常驻机长时间彻底断电时不可派新单（但运行中任务不丢，手机可读只读缓存，且可手动冷切备份 `fleet.db` 到备用机）。 | **最优解（推荐）** |

**关于“是否需要常驻中心”与“是否需要专门的总控 AI”：**
- **需要一个极轻量的逻辑常驻中心（Hub）**：优先部署在用户现有的 1 台常开闲置 Linux/Windows 机器上（如小主机/NAS/旧笔记本，无需租公网服务器）；若只有 2 台电脑，闲置机兼任 Hub + Worker；极端情况只有 1 台主力机开机时，主力机也可临时作为本地 Hub。
- **不需要专门的常驻“总控 AI”**：总控 AI 会引入黑箱决策、额外 Token 成本和信息失真。系统默认采用**人主控 + 模块 Agent 平级契约协作**；若用户想让某个 AI 辅助拆解大型需求，随时开启一个带只读/提议权限的普通规划会话即可。

### 4.2 推荐总体架构图

```mermaid
flowchart TB
    subgraph Clients["独立瘦客户端层（无业务权威，同一身份同权控制）"]
        WinApp["Windows 桌面应用\n(Tauri 2 + React/TS)\n多栏工作台 / 并排Diff / 终端"]
        AndApp["Android 原生应用\n(Kotlin + Jetpack Compose)\n审批收件箱 / 协作线程 / 逐文件Diff"]
        Wake["可选：盲唤醒通道\n(无载荷事件ID：ntfy / FCM)"]
    end

    subgraph Net["安全私网层（复用 Tailscale / WireGuard + 设备级 Ed25519/mTLS 鉴权）"]
        Tunnel["私网加密通道（无公网暴露端口）"]
    end

    subgraph HubHost["常驻主机：fleetd (Hub 模式，单二进制)"]
        API["Control API\n(HTTPS REST + WebSocket/SSE)"]
        Auth["设备台账与可撤销权限中心"]
        Coord["任务调度 / 契约协作状态机 / 审批CAS门禁"]
        Quota["全局模型并发与额度令牌桶"]
        DB[("SQLite WAL\nfleet.db\n(任务/尝试/事件/消息/审批/模块席位)")]
        BareGit["内置可选 Git Smart HTTP Bare Repo\n(无公网托管时的受保护中转仓)"]
    end

    subgraph WorkerWin["节点 A：Windows 主力机 (默认 0 自动接单槽)"]
        W_A["fleetd (Worker 模式)"]
        ShimA["进程守护 Shim + Windows Job Object"]
        MCP_A["本机动态注入 fleet-collab-mcp"]
        AgentA["原生 Agent (如 Codex app-server)\n独立专用 Execution Clone + Worktree"]
        DraftA["主力日常工作目录\n(严格物理隔离，只读保护)"]
    end

    subgraph WorkerLin["节点 B/C：Linux / Windows 闲置机"]
        W_B["fleetd (Worker 模式)"]
        ShimB["进程守护 Shim + cgroup/JobObject"]
        MCP_B["本机动态注入 fleet-collab-mcp"]
        AgentB["原生 Agent (Claude Code stream-json / OpenCode serve / ACP)\n模块常驻席位 + 独立 Worktree"]
        Offload["无状态算力卸载执行器\n(构建 / 单测 / E2E / 可选 Longarm)"]
    end

    WinApp --> Tunnel
    AndApp --> Tunnel
    Coord -.->|"仅发无内容事件ID"| Wake
    Wake -.->|"Doze 唤醒"| AndApp
    Tunnel --> API
    API --> Auth --> Coord
    Coord <--> DB
    Coord --> Quota
    Coord <--> BareGit

    W_A <-->|"主动出站持久化 WS + 心跳/对账"| Tunnel
    W_B <-->|"主动出站持久化 WS + 心跳/对账"| Tunnel

    W_A --> ShimA --> AgentA
    AgentA <-->|"stdio/local MCP"| MCP_A
    MCP_A <--> W_A
    W_A -.->|"禁止写入，仅显式只读Diff"| DraftA

    W_B --> ShimB --> AgentB
    AgentB <-->|"stdio/local MCP"| MCP_B
    MCP_B <--> W_B
    W_B --> Offload
    AgentA <-->|"Git Push/Fetch (SHA)"| BareGit
    AgentB <-->|"Git Push/Fetch (SHA)"| BareGit
```

### 4.3 数据流、控制流与一次完整任务生命周期

**控制流与数据流严格分离：**
- **控制面（Command & Event Stream）**：所有变更操作（建单、发消息、审批、停止、合并）均经客户端 → Hub HTTPS REST（携带 `client_request_id` 与对象 `version`）写入 SQLite 事务 + Outbox，随后经 WebSocket 推送给目标 Worker 与订阅客户端；客户端断线重连一律按 `after_event_seq` 补拉，实现确定性状态重建。
- **代码与大产物数据面（Immutable Artifacts）**：代码全部走 Git 协议（用户私有 Git 远端或 Hub 内置 Bare Repo），消息与事件流只传 `commit_sha`、短摘要和产物引用 URI（带 SHA-256 哈希与大小），不把大体积二进制/整仓文件塞进事件日志。
- **模型 API 流量（Node-Local）**：每个原生 Agent 直接从其所在节点出站调用对应云/本地模型服务，凭据与订阅态 100% 留在执行节点本地，**永不经过 Hub，永不跨机同步凭据**。

**一次完整多机协作任务的端到端生命周期（以“订单取消功能”为例）：**

```mermaid
sequenceDiagram
    actor User as 用户 (PC / Android)
    participant Hub as fleetd Hub (SQLite)
    participant WB as 节点 B (Backend: Claude Code)
    participant WC as 节点 C (Android: OpenCode)
    participant Rev as 节点 C (只读审查: Codex)

    User->>Hub: 1. 建单 (req_id, repo, base_sha=S, 模块=backend)
    Hub->>Hub: 幂等检查 + 落库(Task/Attempt) + 分配分支 task/42-cancel-api
    Hub->>WB: 2. 下发启动指令 (带预校验规则)
    WB->>WB: 写前检查: 解析projectId -> fetch S -> 建独立worktree -> 校验模型/权限
    WB->>WB: 注入作用域 fleet-collab-mcp, 唤醒 backend 模块常驻会话
    WB-->>Hub: 3. 上报 RUNNING + 真实 branch/model/session_id
    WB->>Hub: 4. 需执行危险命令 -> 反向发出 PermissionRequest
    Hub-->>User: 推送待审批 (Android 盲唤醒 -> 补拉详情)
    User->>Hub: 5. Android 批准该单次工具调用 (带 version)
    Hub->>WB: 下发审批结果 -> 继续执行
    WB->>WB: 完成后端实现与单测 -> push commit X 到分支
    WB->>Hub: 6. 调用 MCP fleet_ask(target=android-seat, contract_v1, sha=X)
    Hub->>Hub: 校验授权图/跳数<=1/轮次<=3 -> 落库消息并唤醒节点 C
    Hub-->>User: 实时可见跨机协作线程
    WC->>WC: fetch X 契约 -> 提出需要新增错误码字段 -> fleet_reply(PROPOSED)
    User->>Hub: 7. 手机直接进入协作线程拍板: "采纳, 加 error_code"
    Hub->>WB: 注入人类决定 -> WB 补充提交 X2 并通知 WC
    WC->>WC: 完成 Android 对接与测试 -> push commit Y
    Hub->>Rev: 8. 触发独立只读审查任务 (只读 worktree @ X2 / Y)
    Rev-->>Hub: 返回结构化审查报告 (风险清单 + 建议)
    User->>Hub: 9. Android 审阅 Diff + 测试结果 + 审查意见 -> 提交合并审批(绑定 base, X2, Y)
    Hub->>Hub: 原子校验引用未前移 -> 受保护合并入口落盘 -> 回读验证
    Hub-->>User: 10. 标记 MERGED，提示是否清理临时 worktree
```

---

## 5. 模块职责与依赖关系

对应项目既有目录骨架并做精准职责收口：

| 目录/模块 | 最终定位 | 核心职责 | 严格边界（禁止越权） |
|---|---|---|---|
| `packages/protocol` | 强类型单一契约源（OpenAPI 3.1 + JSON Schema / AsyncAPI） | 定义 Task、Attempt、ModuleSeat、CollabThread、Message、Approval、Event、CapabilityManifest、OffloadJob 及错误码；自动生成 Go、TypeScript、Kotlin 三端类型代码。 | 不含业务逻辑；严格语义化版本与能力协商字段。 |
| `services/coordinator` | `fleetd` 的 Hub 核心模块（可与 Worker 编进同一 Go 二进制） | 设备配对与令牌撤销、SQLite WAL 权威账本、幂等去重与乐观锁、跨机协作状态机与防循环配额、审批 CAS 门禁、全局模型令牌桶、可选内嵌 Bare Git 仓库、可选盲唤醒通知派发器。 | 不直接存模型 API Key；不直接运行本地构建或读写主力工作目录。 |
| `services/worker` | `fleetd` 的 Worker 核心模块（Windows / Linux 同构二进制） | 原生 Agent 探测与能力上报、进程守护 Shim（Win JobObject / Linux cgroup）、原生协议驱动（Codex / Claude / OpenCode / ACP）、动态本地 `fleet-collab-mcp` 注入、专用 Execution Clone 与 Worktree 管理、受控只读卸载打包与执行、硬件负载采集。 | 无全局决策权；未通过写前检查绝不放行写入；严禁触碰未注册路径与主力草稿目录。 |
| `apps/desktop` | Windows 独立桌面端（Tauri 2 + React/TS） | 舰队与模块席位总览、多任务建单与原值参数选择、实时结构化会话与协作线程、并排代码 Diff 审阅、受控合并触发、主力机“勿扰/零接单”一键开关、可选嵌入式终端。 | 不作为后台调度权威；关闭窗口不影响任务；不直接连远端 Agent 端口。 |
| `apps/android` | Android 独立原生应用（Kotlin + Jetpack Compose） | 与桌面 100% 同权的业务控制（建单、选机/模型/档位、追问、跨机讨论拍板、审批/拒绝、停止/安全改派、逐文件 Diff 审阅、人工合并）；前台事件游标同步 + 盲唤醒直达审批页。 | 不运行本地 Agent；不假设后台 Socket 永不断；过期审批强制从服务端刷新后决策。 |

**核心依赖方向（无循环依赖）**：
`apps/desktop` & `apps/android` ──(HTTPS/WS + `packages/protocol`)──▶ `services/coordinator` ◀──(出站持久化 WS + `packages/protocol`)── `services/worker` ──(本地 stdio/HTTP/MCP)──▶ 原生 Agent CLI / Git CLI。

---

## 6. 推荐技术栈及选型理由

### 6.1 分层独立评估与推荐选型

| 层级 | **首选推荐方案** | 选型理由（基于真实工程需求） | **强竞争备选方案** | 何时切换至备选 |
|---|---|---|---|---|
| **协调服务 + Worker + 嵌入式 MCP + CLI** | **Go**（单一静态二进制 `fleetd`，SQLite 用 `modernc.org/sqlite` 或 `ncruces/go-sqlite3` 零 CGO） | 1. 业务是典型的 I/O 并发、进程管道、WS/SSE、状态机与系统服务，Go 极其擅长；<br>2. Windows/Linux 交叉编译零依赖单文件，部署与自升级极简；<br>3. 空闲内存 15–40 MiB，远优于 Node.js（Paseo 实测工作集 120 MiB / 私有提交 315 MiB `[已验证事实]`）；<br>4. 开发维护效率显著高于 Rust；Trizano、Takt、Tailscale、Woodpecker 均为 Go 生态。 | **Rust**（Tokio + Axum + SQLx/rusqlite） | 若核心主创团队日常主力语言是 Rust，且愿投入更高编译与生命周期维护成本。 |
| **持久化存储** | **SQLite（WAL 模式）** | 2–5 台机规模下性能过剩；单文件零运维；事务 ACID 完美解决幂等与审批并发；极易备份恢复。严禁放网络共享盘。 | 无（对本规模不建议上 Postgres/Dolt） | 仅当未来演进为 50 人以上多租户团队版时才考虑迁移 Postgres。 |
| **Windows 桌面应用** | **Tauri 2 + React + TypeScript** | 复用 Windows 原生 WebView2，体积极小、内存远低于 Electron；直接享受最成熟的 Web 代码 Diff 渲染（Shiki/CodeMirror）、Markdown 流式渲染与 `xterm.js` 生态。MIT/Apache-2.0 许可友好。 | **Flutter Desktop** | 仅当团队决定用 Flutter 统一双端且不重度依赖内嵌终端与复杂并排 Diff 时。 |
| **Android 独立应用** | **Kotlin + Jetpack Compose** | 真原生 UI、极低耗电、120Hz 流畅滚动长会话与大 Diff、与 Android 14/15 通知栏快捷回复、Doze 唤醒、手势导航 100% 原生契合；由于业务逻辑全在 `fleetd`，Android 端只写 4–5 个薄页面，维护成本远低于处理跨端 WebView/Expo 坑。 | **Tauri 2 Android**（MVP 极速期）或 **Flutter 3.x** | 若个人开发人力极紧、希望先用一套代码出双端，可用 Tauri 2 Android 或 Flutter 做首版；但若实测滚动/通知/电量不达标必须切回 Kotlin Compose。 |
| **跨语言协议共享** | **OpenAPI 3.1 + JSON Schema**（配合 `oapi-codegen` / `openapi-typescript` / Kotlin OpenAPI 生成器） | JSON 可读性极佳，调试极快，天然兼容 HTTP REST、SSE、WebSocket JSON 帧与 MCP JSON-RPC，无需强上 Protobuf 工具链。 | **Protobuf + ConnectRPC** | 若需要极致二进制带宽压缩或强流式 gRPC 语义。 |
| **消息与实时通信** | **HTTPS REST（写命令/快照）+ WebSocket（双向实时流）+ 单调事件游标** | 写命令走 REST 天然契合幂等键、HTTP 状态码与重传；WS 负责低延迟流式 token、审批弹窗与心跳；断线后靠 `GET /events?after=seq` 无损补齐。 | HTTP/2 + SSE（下行）+ REST（上行） | 移动弱网穿透代理时 SSE 比 WS 更抗中间盒，客户端侧优先支持 WS 自动降级 SSE。 |
| **Git 操作** | **直接调用系统 `git` CLI**（统一封装参数、强制 LF 管道、隔离 `GIT_*` 环境变量） | 完美兼容用户本机 Git Credential Manager、SSH Agent、LFS、worktree、hooks 禁用与 `update-ref --stdin` 引用事务（`git2`/go-git 在 Windows 凭据、worktree 和新版特性上坑极多）。 | 无（不推荐用 `libgit2`/`go-git` 替代写路径） | 仅高速只读对象查询可按需辅助，写路径一律走系统 `git` CLI。 |
| **私网连接** | **优先复用用户已有 Tailscale / WireGuard** + 应用层设备 Ed25519 签名/mTLS 双向认证 | 不重造 VPN 轮子，避免抢占 Android 唯一 `VpnService` 槽位；应用层独立设备认证确保即使同局域网其他设备也无法越权。 | **可选内嵌 `tsnet`（Tailscale Go 库）或 Headscale 自建** | 若用户追求“免装外部 Tailscale 客户端的开箱即用体验”，Go 后端可评估按需编译 `tsnet`；但 Android 端仍需注意单 VPN 约束。 |
| **安装与更新** | **Windows**: MSIX / Winget / InnoSetup；**Linux**: 静态单二进制 + systemd unit；**Android**: 签名 APK（GitHub Release / 自建 F-Droid 源） | 个人开发者可零成本发布、原子替换升级；`fleetd` 支持自检版本与协议兼容性协商。 | Scoop / Homebrew | 按用户习惯补充包管理器脚本。 |

### 6.2 技术栈综合权衡说明

为什么**不推荐 TypeScript/Node.js 做常驻后台 `fleetd`**？
- 既有实测样本 `docs/research/baseline/paseo-sample.csv` 显示，仅 Paseo 两个空载 Node.js 进程就占用 **119.83 MiB 工作集与 315 MiB 私有提交** `[已验证事实]`；若三台电脑常驻再叠加多个原生 Agent（Claude Code/OpenCode 本身多为 Node/Bun 进程），后台底座自身应尽可能接近 20–40 MiB 的系统级开销。Go 编译出的单一静态二进制在这一项上拥有压倒性优势。

为什么**不推荐用 React Native / Expo 或 Capacitor 作为最终长期双端底座**？
- 专题 09 核实 Expo 官方不支持原生 Windows 桌面（Windows 只能退回 Web 或引入极重的 Visual Studio 依赖 RNW），Capacitor 桌面端只能走社区 Electron 壳 `[官方文档声明]`；二者均不符合“轻量 Windows 独立桌面 + 低功耗 Android 原生体验”的长期原则。

---

## 7. 原生 Agent 能力保留方案及对比矩阵

### 7.1 核心原则：分层直连 + 能力透传，拒绝“最低公分母压缩”

很多开源编排器为了“一套代码接入 40 家 Agent”，强行把所有工具压扁为 PTY 文本抓取或最小集 ACP，结果导致模型推理档位丢失、审批失效、Skills/Hooks/MCP 无法感知或原会话无法续聊。

Agent Fleet 采用 **“一手协议直连为主、ACP 兜底为辅、MCP 协作注入、能力原值透传”** 四原则：

1. **一手原生驱动（Tier 1 深度支持）**：
   - **Codex**：由本机 Worker 以子进程启动 **`codex app-server`**（stdio JSON-RPC 2.0），禁止对外监听非 loopback 未鉴权 WS `[官方文档声明]`。直接支持 `thread/start|resume|fork|list|read`、`turn/start|steer|interrupt`、原生服务端反向审批、Skills、MCP、原生推理档位（`reasoning_effort`）与原生沙箱策略。
   - **Claude Code**：由本机 Worker 启动原生 `claude` CLI 的**双向结构化流模式**（`--input-format stream-json --output-format stream-json --include-partial-messages` + 反向 `control_request`/`control_response` 权限协议 + 原生 Hooks `PreToolUse`/`PostToolUse`/`Notification`/`Stop`）`[官方文档声明]`。直接复用用户本机 OAuth 订阅或 API Key、完整保留 `CLAUDE.md`、Skills、Plugins、MCP、Hooks、Agent Teams 与 `--resume`/`--fork-session`，且**规避 TypeScript Agent SDK 的专有商业条款再分发风险**。
   - **OpenCode**：由本机 Worker 托管本机 loopback `opencode serve`（HTTP OpenAPI + SSE `/event` + `/session/:id/permissions/:permissionID`）`[官方文档声明]`，必要时支持 `opencode acp` 对照。完整保留多模型 provider/variant、权限规则、会话 list/resume/fork 与原生插件。
2. **标准协议兜底（Tier 2 通用扩展）**：
   - **Gemini CLI / GitHub Copilot CLI / 其他长尾工具**：通过 **ACP（v1，平滑演进 v2）** stdio JSON-RPC 驱动 `[官方文档声明]`，由 Worker 托管子进程与鉴权。
3. **能力清单自声明与原值透传（Capability Manifest）**：
   - 每个适配器启动时向 Hub 上报精确的 `CapabilityManifest`（如 `supports_steer`、`supports_cold_resume`、`supports_live_attach`、`supports_fork`、`native_controls_schema`）。
   - 不强行把 Codex 的 `reasoning_effort: high`、Claude 的 `thinking_budget` / `permission_mode`、OpenCode 的 `variant` 映射到假统一枚举；存储与透传**真实原值**，前端根据 Schema 动态渲染原生控件，不支持的功能明确置灰并注明原因（原生限制 / 接入受限 / 安全策略禁用）。

### 7.2 8 种原生接入方式全维度对比矩阵

| 接入方式 | 保留原生能力 | 损失能力 | 实时交互 | 权限审批 | 历史导入与原会话续聊 | 中断恢复 | 上游升级脆弱度 | 综合判定 |
|---|---|---|---|---|---|---|---|---|
| **1. 原生 CLI 一次性调用（`-p` / `exec`）** | 原生工具、规则、凭据 | 丢失连续流式交互、无法中途 steer | 差（批处理） | 极弱（只能预放行或全拒） | 靠 `--resume` 离线续跑 | 较好（进程结束落盘） | 低 | 仅适合只读审查与无交互批任务 |
| **2. PTY / Terminal 抓屏** | 表面 100% 保留 TUI | 丧失结构化语义（无法准确解析审批卡、工具调用、Token、Diff） | 好（类似 SSH） | 极脆弱（靠正则猜弹窗） | 依赖人工输入命令 | 需 tmux/ConPTY 保活，Windows 体验差 | 极高（TUI 改版即崩） | **仅作可选人工应急终端，绝不作主控制面** |
| **3. 官方 SDK（如 Claude Agent SDK）** | 保留循环、Hooks、MCP、resume/fork | TS SDK 含专有许可限制；可能滞后 CLI 独有特性 `[官方文档声明]` | 优秀 | 优秀（编程回调） | 支持（受原生格式约束） | 较好 | 中 | 备选；Python SDK(MIT)可参考，主推优先验证 CLI `stream-json` |
| **4. Codex `app-server`（stdio JSON-RPC）** | **极高**：线程、steer、MCP、Skills、档位、沙箱全保留 | 仅少量 ChatGPT 桌面专属 UI 特性 | 优秀 | 优秀（官方反向 RPC） | 支持 `thread/list\|resume\|fork` | 文档称可回放未决审批 `[官方文档声明]` | 中（需锁 schema 版本） | **Codex 首选主力接入方式** |
| **5. Claude Code 双向 `stream-json` + Hooks** | **极高**：100% 原生 CLI 引擎、订阅、Plugins、Skills、Hooks、MCP、`CLAUDE.md` | 需跟进 `control_request` JSON 字段演进 | 优秀（增量 delta） | 优秀（`can_use_tool` + Hooks） | 支持读取 `~/.claude/projects/` 与 `--resume` | 较好（断线可 `--resume`） | 中 | **Claude Code 首选主力接入方式** |
| **6. OpenCode HTTP/OpenAPI + SSE** | **极高**：多模型 variant、工具、规则、权限全保留 | `/api/experimental/*` 仍不稳定 `[官方文档声明]` | 优秀（SSE 流） | 优秀（REST 审批回调） | 支持 session list/resume/fork | 优秀（CS 架构天然持久） | 中 | **OpenCode 首选主力接入方式** |
| **7. ACP（含 `codex-acp` / `claude-agent-acp`）** | 统一会话、基本权限与文本流 | **多一层转译**；原生特色档位/Hooks/子智能体易折损或滞后；各家能力差异大 `[官方文档声明]` | 良好 | 良好（`request_permission`） | 取决于各 adapter 实现 | v1 弱，v2 预览增强中 | 中高（受上游+转译层双重冲击） | **Tier 2 通用兜底（Gemini/Copilot/新工具）** |
| **8. 第三方开源 Agent Daemon（Paseo/Trizano/Ghostex）** | 间接继承宿主支持的子集 | 受宿主抽象层截断；双权威冲突；升级与 AGPL 风险 | 取决于宿主 | 取决于宿主（易丢待答卡） | 各自有缺陷（如 Paseo `#8295`） | 难以对内部非原子窗口兜底 | 极高（双重上游耦合） | **仅作 Phase 0 试用对照，不作长期自研底层** |

### 7.3 官方原生客户端 / 原生 CLI / 第三方宿主实际体验差异

| 对比维度 | 官方原生桌面/App（ChatGPT/Claude/OpenCode App） | 原生 CLI（终端直接运行） | Agent Fleet（本方案：原生协议直连 + MCP 注入） | 传统第三方壳（压扁为通用聊天/ACP） |
|---|---|---|---|---|
| **独有模型档位与前沿特性** | 第一时间全量拥有 | 第一时间拥有 | **近 100% 保留**（原值透传 + 动态表单） | 经常滞后数周或被迫阉割 |
| **本地 Skills / Plugins / Hooks / MCP** | 完整支持 | 完整支持 | **100% 完整保留**（原生引擎直接加载） | 常出现配置路径隔离或 Hook 失效 |
| **原生登录与个人订阅复用** | 完整支持 | 完整支持 | **100% 复用本机登录态**（凭据不出本机） | 部分工具被迫改用 API Key 或触发 OAuth 限制 |
| **多厂商统一管理与跨机协作** | 无（各家生态割裂） | 无（纯单机单窗口） | **核心优势**：跨机模块协作、审批、Git 门禁、算力卸载 | 有多机列表，但普遍缺乏工程契约与严格门禁 |
| **私网自托管与无云中继** | 弱（Codex/Claude 远控强依赖官方云中继 `[官方文档声明]`） | 仅本机 | **完全私网直连可控** | 部分含隐性厂商中继（如 Ghostex 默认 `relay-eu`） |

---

## 8. 跨机 Agent 通信与工程协作方案

这是 Agent Fleet 区别于市面上所有普通控制器的核心竞争力。设计目标是：**让分布在不同电脑上的原生 Agent 像真实工程团队一样自然沟通，同时用确定性工程护栏彻底杜绝失控、死循环和 Token 爆炸。**

### 8.1 实体模型：模块席位（Module Seat）× 协作线程（Collab Thread）× 交付尝试（Attempt）

1. **模块席位（Module Seat）**：
   - 每个项目按代码边界登记若干席位，例如：
     - `seat:backend`（固定绑定 节点 B · Claude Code · 目录 `services/api` · 职责“后端 API 与数据库迁移”）
     - `seat:windows`（固定绑定 节点 A · Codex · 目录 `apps/desktop` · 职责“Windows 桌面端”）
     - `seat:android`（固定绑定 节点 C · OpenCode · 目录 `apps/android` · 职责“Android 端”）
     - `seat:human`（用户本人，随时可认领任意模块或参与任意线程）
   - 每个席位维护一份轻量 **Module Brief（模块常驻档案，存仓库或 Hub，≤ 2 KB）**，记录当前架构约定、最新接口版本、近期已完成的关键 SHA。
2. **独立上下文与“里程碑会话轮转（Session Epoch Rollover）”**：
   - 同一模块的连续任务默认复用该席位的当前原生会话（`session_epoch_k`），保持思维连续性；
   - 当会话上下文接近阈值（如原生上下文使用率 > 75% 或完成一个里程碑合并）时，系统提醒或自动触发轮转：让原会话生成一份结构化 **Handoff Brief（架构决策 + 未决事项 + 关键文件 + 最新 SHA）**，开启 `session_epoch_{k+1}` 并将 Brief 注入首轮，既保连续性又避免上下文腐化与 Token 费用指数暴涨。

### 8.2 低侵入协作注入机制（无需改造原生 Agent 循环）

Worker 启动任意原生 Agent 进程时，自动做两件事（均为官方原生支持的扩展点）：
1. **动态挂载本机作用域 MCP Server（`fleetd mcp-bridge --seat=... --attempt=... --token=...`）**：
   只暴露 **6 个极简、高内聚工具**（避免像某些平台暴露 70–300 个 MCP 工具污染上下文）：
   - `fleet_roster()`：查询本项目所有在线/离线模块席位、负责范围、当前分支、空闲/忙碌状态与最新契约版本；
   - `fleet_request_collab(to_seats, kind, summary, contract_ref, base_sha, expected_deliverable, max_turns=3)`：发起结构化求助、接口契约提议（RFC）、变更通知或跨模块任务委派；
   - `fleet_post_message(thread_id, intent, body, commit_sha?, artifact_refs?)`：在指定协作线程中回复或讨论（`intent` 枚举：`CLARIFY` / `PROPOSE` / `AGREE` / `DELIVER` / `BLOCKED` / `ESCALATE_TO_HUMAN`）；
   - `fleet_read_thread(thread_id, since_seq?)`：读取协作线程完整上下文与人类拍板决定；
   - `fleet_wait_for(thread_id, target_state, timeout_sec)`：声明进入**异步挂起等待**（不空转消耗 Token！Worker 收到该意图后可释放活跃槽位，待目标回执/人类决策到达时由 Hub 主动唤醒）；
   - `fleet_offload_check(cmd_profile, target_commit_or_patch)`：将重型构建、测试或 Lint 卸载到空闲节点执行，同步返回压缩后的失败日志摘要。
2. **极短系统提示附录（≤ 150 tokens，不覆盖 `AGENTS.md`/`CLAUDE.md`）**：
   仅告知该 Agent 当前所属的 `seat_id`、负责目录边界、可调用 `fleet_*` 工具与队友/人类协作，以及一条硬纪律：**“不得越界修改非本模块代码；涉及公共接口变更必须通过 `fleet_request_collab` 确认或请人类拍板。”**

### 8.3 协作状态机、防死循环与控 Token 机制

每个跨机协作线程（`CollabThread`）拥有严格状态机，杜绝无限互聊：

`OPEN` → `CLARIFYING` → `AWAITING_HUMAN`（可选）→ `AGREED` → `IMPLEMENTING` → `DELIVERED(sha)` → `VERIFIED` / `CLOSED`

**五重硬防线防止 Agent 间无限循环与 Token 失控**：
1. **轮次硬上限（Bounded Turns）**：每个线程默认 `max_agent_turns = 3`（不含人类发言）。超过 3 轮未达成 `AGREED` 或 `DELIVERED`，Hub 自动将线程置为 `AWAITING_HUMAN` 并推送给用户拍板，**强行阻断死循环**。
2. **拓扑与跳数限制（Anti-Cascade）**：默认严格 `max_hops = 1`（A 可委派/求助 B，B 不能未经授权私自再转派 C）；需要多方参与（如 A+B+C 三方定接口）时，A 直接在同一个 `CollabThread` 中 `@B @C`（星型同级群聊），而非链式多跳委派。
3. **静默期与批量合并唤醒（Debounce & Coalescing）**：若 B 正在执行长 turn，发给 B 的多条非紧急消息先在 Hub 持久排队，默认走 `queue`（回合结束后一次性聚合注入），仅人类发出的高优纠偏或显式 `interrupt` 才走 `steer`/`interrupt`。
4. **不可信数据封装（防 Prompt Injection）**：任何跨机消息注入目标 Agent 时，强制包裹在结构化不可信信封中（明确标注 `peer_seat`、`trust_level=PEER_DATA`、`not_human_override=true`），任何涉及文件写入/命令执行的操作仍必须遵守目标节点的权限与审批策略。
5. **契约与产物引用而非全文粘贴**：禁止把大文件、长日志直接塞进消息体；代码变更一律传 `branch + commit_sha + diff_stat`，接口文档传版本化路径（如 `docs/contracts/cancel-order-v2.yaml@sha`），接收方按需只读拉取。

### 8.4 原生子智能体与跨机协作如何自然共存？

两者职责完全正交，互不冲突：
- **原生子智能体（如 Claude Code subagents / Codex `spawn_agent` / Agent Teams）**：负责**同机、同仓库、短生命周期的局部并行**（如同时搜索 5 个文件、并行写 3 个单元测试文件），由原生引擎全权调度，Fleet 完全不干预。
- **Fleet 跨机协作（`fleet-collab-mcp`）**：负责**跨机器、跨模块所有权、跨异构 Agent 工具、带 Git 提交锚点与人类介入的工程协作**。
- 唯一需要配合的是**资源感知**：本地 Worker 通过进程树监控感知原生子智能体消耗的 CPU/内存，在机器繁忙时自动向 Hub 上报负载升高，停止接派新的跨机任务，并鼓励把子任务中的重型编译测试走 `fleet_offload_check` 卸载出去。

### 8.5 典型多机协同交互示例（真实团队工作流）

> 场景：电脑 A（Windows，Codex，负责 `desktop`）、电脑 B（Linux，Claude Code，负责 `backend`）、电脑 C（Linux，OpenCode，负责 `android`）、用户本人参与决策。

1. **发起接口请求**：A 的 Codex 在开发“订单取消弹窗”时发现缺少后端接口，调用 `fleet_roster()` 看到 `seat:backend`（节点 B）在线，于是调用 `fleet_request_collab(to=["seat:backend", "seat:android"], kind="INTERFACE_RFC", summary="需要 POST /api/v1/orders/{id}/cancel 接口，支持返回取消原因与退款状态", base_sha="a1b2c3d")`。
2. **多方讨论与人类拍板**：
   - Hub 创建 `thread#108` 并持久化，推送唤醒 B 和 C，同时在用户的桌面与 Android 显示 `thread#108`；
   - B（Claude Code）评估后端状态机后调用 `fleet_post_message(thread#108, PROPOSE, "建议支持幂等键，已发货订单返回 409 CONFLICT")`；
   - C（OpenCode）补充：`fleet_post_message(thread#108, CLARIFY, "Android 端需要 409 时返回可读 reason_code 枚举以便多语言展示")`；
   - 用户在手机通知中点开 `thread#108`，直接打字回复：“同意，按 OpenAPI 定义 `reason_code` 枚举，B 先实现并推契约提交”；
   - Hub 将人类发言标记为 `HUMAN_DECISION`，状态转 `AGREED`，重置代理轮次计数并唤醒 B。
3. **独立实现与锚点交付**：
   - B 在节点 B 独立 worktree `task/108-cancel-api` 完成编码、在本地跑通单测、推送提交 `sha=e4f5a6b`（含 `contracts/openapi.yaml` 更新），调用 `fleet_post_message(thread#108, DELIVER, commit_sha="e4f5a6b", summary="接口与契约已推送，单测 24/24 通过")`；
   - Hub 校验 `e4f5a6b` 在远端/中转仓可达，自动唤醒 A 和 C 并传入精确 `sha=e4f5a6b`。
4. **并行对接与集成验证**：
   - A 和 C 各自基于新契约继续在自己的 worktree 完成桌面端和 Android 端实现并提交；
   - 完成后触发独立只读审查与自动化集成测试，最终由用户在 PC 或手机上审阅 Diff 并一键批准合并。

---

## 9. Git、工作区与代码交付方案

### 9.1 多机仓库隔离模型评估

现行方案的“**多机独立 clone + 同机并行 Git worktree + 每任务独立分支 + 保护主力未提交草稿**”完全合理且是业界最佳实践。细化为四条强硬工程规则：
1. **物理双目录隔离（主力机硬红线）**：主力机上用户日常写代码的目录（如 `E:\work\my-app`）只作“项目参考目录”，默认**绝对禁止**任何后台 Agent 写入；Worker 统一在专用隔离根（如 `E:\.fleet-workspaces\<project-id>\repo.git` + `wt-<task>-<attempt>\`）维护独立执行副本。
2. **仅按 `project_id` 解析本地路径**：调度指令绝不传绝对文件系统路径（防止跨 Windows/Linux 路径错乱和目录穿越攻击），节点只查本地注册表映射 `project_id -> local_clone_root`。
3. **写前基准核对（Pre-Write Guard）**：创建 worktree 前必须 `git fetch` 并校验目标 `base_sha` 真实存在于对象库，缺失即立即拒绝启动，**严禁静默退回本机 `HEAD`**。
4. **禁止将活跃工作区放进双向同步盘**：OneDrive/Dropbox/Syncthing 同步 `.git` 目录极易引发索引损坏与冲突副本。

### 9.2 无公网 Git 托管条件下的零运维协作方案

现有方案尚未给出无公网 Git 托管时的生产级答案。推荐 **“三级递进交付后端”**：
- **模式 A（优先）**：复用用户已有的私有 GitHub / GitLab / Gitea / Forgejo 远端，结合分支保护与 PR API（合并时携带 `expected_head_sha`）。
- **模式 B（无公网/纯私网零运维首选）**：`fleetd` Hub 内置一个极轻的 **受保护裸仓库服务（Embedded Bare Repo over Private Git Smart HTTP）**。
  - 每个私网项目在 Hub 数据目录拥有一个裸仓 `<hub-data>/repos/<project-id>.git`；
  - 所有节点将 `fleet-hub` 设为 Git remote（走私网 TLS + 作用域短期 Token）；
  - **关键安全机制**：Hub 在 HTTP 接收层拦截 `git-receive-pack`，**硬性策略只允许 Agent 推送 `refs/heads/fleet/task-*` 命名空间，绝对禁止 Agent 推送受保护分支（如 `main`/`release/*`）**；只有经过人类审批门禁的 Hub 内部合并器，才能以 `git update-ref --stdin` 原子事务将已验证提交落入 `main`！
- **模式 C（离线/极端点对点应急）**：使用 `git bundle` 作为不可变文件产物通过 Hub 中转。

### 9.3 跨机未提交代码的安全受控交接（含本机实测验证）

当用户在主力机改了一半代码、还没 commit，想把当前改动卸载到闲置机跑重型测试或显式移交（Handoff）时，如何避免像 Takt `gitship.go` 使用 `git add -A` 那样误把未跟踪草稿或敏感文件发出去？

我们在本机 Windows（`git version 2.56.0.windows.2`）的隔离临时目录 `.local\gemini-research-20261221-b` 中进行了两轮实测 `[已验证事实]`：
1. **实测 1（淘汰 `git stash create` + `git bundle` 直接组合）**：验证发现 `git stash create` 生成的游离提交对象没有 ref 名，`git bundle create` 会直接报错 `fatal: Refusing to create empty bundle`，且 `git stash create` 仍会向主力仓 `.git/objects/` 写入松散对象。
2. **实测 2（验证通过的“零写入只读受控快照”方案）**：
   - 在主力仓同时构造：已暂存改动（`app.txt`）、工作区未暂存改动（`app.txt`）、未跟踪草稿（`draft.md`）、被 `.gitignore` 忽略的密钥文件（`prod.secret`）；
   - 执行纯只读命令 `git diff --binary <base_sha>` 生成补丁，传给远端 Worker 在干净基准 `worktree` 上执行 `git apply --check && git apply`；
   - **实测结果**：主力仓 `HEAD_UNCHANGED=True`、`STATUS_UNCHANGED=True`、`INDEX_UNCHANGED=True`（连 `.git/objects` 和 `.git/refs` 均零写入）；远端隔离工作树精准还原了已跟踪文件最新状态（`v3-unstaged`），且 **`LEAKED_DRAFT=False`、`LEAKED_SECRET=False`**！

**正式产品安全流程**：跨机代码交付默认只允许已推送的 Commit SHA；仅在用户**显式勾选“携带未提交已跟踪变更卸载测试”**时，启用上述零写入 `git diff --binary`（如需含新文件，必须在 UI 中逐文件显式勾选 + 经过 `.env`/密钥模式正则拦截），绝不静默上传。

### 9.4 文件冲突预警、自动化测试、独立审查与人工合并

1. **多任务文件冲突预警（轻量高效）**：
   - 每个 Worker 每 30 秒或每次 turn 结束上报当前 worktree 的 `git status --porcelain` / `git diff --name-only <base_sha>` 文件路径集合给 Hub；
   - 当 Hub 发现两个活跃任务修改了同一文件路径（或同一模块核心契约文件）时，立即在双端标黄预警，并可向后修改的 Agent 注入只读提示，避免白做无用功。
2. **自动化测试与独立审查**：
   - 每个任务完成后，必须运行项目声明的验收命令，记录 `(commit_sha, command, exit_code, duration, summary_log_ref)`；
   - 独立只读审查由**不同模型/不同会话**在干净只读 worktree 中完成，禁止执行写操作，产出结构化审查卡片（阻断级问题 / 建议级问题 / 测试覆盖缺口）。
3. **精简而严密的人工合并门禁（比现行方案更务实）**：
   - 合并审批单绑定不可变五元组：`(repo_id, target_branch, expected_target_sha, source_branch, expected_source_sha)` + 关联的测试/审查通过版本；
   - **托管远端（GitHub/GitLab）**：调用官方受保护 PR Merge API 并显式传入 `sha=expected_source_sha`（以及校验目标分支未漂移，或启用分支保护“合并前要求最新基线”），**允许用户按仓库习惯选择 Merge Commit / Squash / Fast-Forward**，不强行阻断 Squash（若用户开启“严格精确提交模式”，则只允许 Fast-Forward/精确合并）；
   - **私网 Hub 内置裸仓**：先在隔离临时目录完成 merge/rebase 并跑通验收测试得到候选 `Z`，再用 `git update-ref --stdin`（强制 LF 换行，见 `tools/check-git-approval.ps1` `[已验证事实]`）同时校验 `source` 与 `target` 旧值并原子更新；
   - **任一分支前移、权限撤销或测试未覆盖当前 SHA 时，旧审批立即自动作废**；合并完成后清理临时 worktree 需人工确认或按策略延迟 24 小时回收，便于一键回滚。

### 9.5 人与 Agent 的代码写入权交接

- **同一分支/同一工作树任何时刻只允许 1 个写入者（Single-Writer Lease）**；
- **人接管 Agent 工作**：点击“暂停并接管” → Hub 通知 Worker 中断/暂停当前 turn 并释放写租约 → 用户可在本地直接打开该 worktree 目录（或拉取该分支到主力机）修改并提交 → 点击“交还给 Agent”，Worker 核对最新 `HEAD` 与 Diff 后向原会话注入一条结构化摘要：“人类已修改以下文件并提交至 `sha=M`，请基于最新代码继续”。

---

## 10. 人与 Agent 的协作及接管机制

拒绝“全自动无人黑箱”，把人设计为团队中的**最高权限一等成员（First-Class Teammate）**：

1. **人可认领模块席位**：在项目席位表中，人可以直接挂名负责某个核心模块（如 `seat:human · 支付核心逻辑`），其他机器上的 Agent 调用 `fleet_roster()` 时能清晰看到该模块归属人类，遇到接口依赖时自动向人发起 `fleet_request_collab`，人的手机和桌面立刻收到结构化提问卡片。
2. **随时插话、纠偏与双端接力**：人在 PC 上派单并讨论两轮后出门，在 Android 手机打开同一会话/协作线程可无缝继续补充需求；输入消息明确提供三种意图按钮——**“补充排队（Queue）”**、**“边跑边改方向（Steer）”**、**“立即打断重来（Interrupt）”**（借鉴 Paseo 的语义分级 `[官方文档声明]`）。
3. **一键邀请“第二意见（Second Opinion）”**：在任何任务或技术讨论中，用户可一键选另一台机器/另一种 Agent（例如让 Claude Code 审视 Codex 的设计方案），系统以**只读上下文快照**拉起短生命周期评审回合，不污染原任务会话与工作树。
4. **分级自动化授权策略（渐进式放权）**：
   - **L0 只读探索**：读代码、查日志、跑纯只读检索（默认全自动放行）；
   - **L1 隔离工作区写代码与单测**：仅限本任务 worktree 内改文件与跑项目白名单测试命令（可按项目配置自动放行）；
   - **L2 跨机协作与外部副作用**：发跨机委派、安装依赖、网络请求、数据库迁移、推送远端分支（默认需单次审批或显式规则授权）；
   - **L3 受保护主干合并与删除资源**：**永久强制人工显式批准**，任何 Agent 在协议层均无权自批。

---

## 11. 资源调度、性能与稳定性方案

### 11.1 资源调度：开发责任连续性 vs 空闲算力卸载

这是本架构最具实战价值的解耦设计：

| 维度 | **有状态开发会话（Stateful Coding Seat）** | **无状态重型算力作业（Stateless Compute Offload）** |
|---|---|---|
| **调度策略** | **粘性优先（Affinity-First）**：固定落在长期负责该模块的节点与会话上，保持代码上下文连续性；节点离线时等待或人工确认冷迁，绝不随意漂移。 | **空闲优先（Idle-First）**：动态路由到当前满足 OS/工具链/GPU 标签且 CPU/内存余量最充裕的闲置节点。 |
| **典型负载** | 架构设计、写业务代码、重构、多轮调试、模块协作讨论（主要消耗远端 LLM I/O，本地 CPU 很低）。 | `cargo build`/`gradle assemble`/`tsc`/Docker 镜像构建、全量单测矩阵、Playwright E2E、静态扫描。 |
| **构建缓存复用** | 各节点独立保留语言级共享缓存目录（`CARGO_TARGET_DIR` 配合 sccache、`GRADLE_USER_HOME`、`pnpm store`、`go build cache`），不跨 worktree 重复全量下载依赖。 | 卸载执行器挂载节点级持久化构建缓存卷，避免每次冷编译；可选在后期松耦合集成 **Longarm（MIT）** 增强多机作业池能力。 |

**主力机保护机制（硬底线）**：
- 主力机默认配置 `auto_accept_slots = 0`（不参与任何自动派单和构建卸载），仅接受用户手工显式指定的轻量任务；
- 可选开启“动态勿扰保护”：检测主力机键鼠活跃度、前景全屏应用或本机 CPU > 50% / 可用内存 < 4 GiB 时，即使开启了轻量托管也自动暂停接新任务；
- 每台闲置机默认保守槽位（`coding_slots = 2`, `heavy_build_slots = 1`），Worker 每 5 秒采集 CPU、可用内存、磁盘剩余空间、GPU 显存及是否插电/合盖风险，连续 2 次心跳迟到即标记 `DEGRADED` 停止派新单，但**绝不粗暴杀掉正在进行的合法编译任务**。

**全局模型额度与并发治理**：
- 在 Hub 维护按“账号凭证分组（Credential Pool，如 `openai-personal`、`claude-max-1`）”划分的并发令牌桶与退避状态；
- 当某节点收到上游 `429 Rate Limit` 或额度耗尽错误时，Worker 立即上报 Hub，Hub 对同凭证池的新任务施加指数退避并标记原因（“等待额度重置”），**不会无限死循环重试烧废连接**，同时允许用户手动一键切换至另一可用模型/节点。

### 11.2 Android 省电与通知唤醒设计

- **前台活跃时**：建立单条私网 WebSocket 连接接收增量流；切入后台 60 秒后自动优雅降级关闭流式连接，**杜绝后台无意义常驻长连接空耗电量**。
- **后台休眠/锁屏时**：采用**无载荷盲唤醒机制（Blind Wakeup）**：
  - 仅在发生高优事件（`PERMISSION_REQUIRED`、`AWAITING_HUMAN`、`MERGE_READY`、`TASK_FAILED`）时，由 Hub 向用户自选的轻量唤醒通道（如自建/公共 **ntfy**、UnifiedPush 或可选 FCM）发送一条**不含任何代码、Prompt、项目名或密钥的盲信号**（仅 `{event_type, opaque_id}`）；
  - Android 端收到系统级高优唤醒后弹出本地通知；用户点开或系统短时唤醒期间，再通过私网拉取加密真实详情，既满足隐私要求，又实现 **8 小时熄屏近零额外耗电**。`[工程推断]`
- **完全零外部唤醒模式**：若用户连盲唤醒通道也拒绝，则退化为“打开 App 毫秒级增量补拉”，清晰告知用户无后台实时推送的物理边界。

### 11.3 可测量的核心性能目标指标（待实测验证）`[尚待验证的假设]`

| 指标类别 | 测量口径 | 建议目标阈值 |
|---|---|---|
| **后端常驻内存** | `fleetd` 空闲 15 分钟（无活跃 Agent 子进程） | Windows 工作集 ≤ 45 MiB（私有提交 ≤ 80 MiB）；Linux PSS ≤ 40 MiB |
| **后端常驻 CPU** | 空闲 15 分钟平均值 | < 0.5% 单逻辑核 |
| **主力机构建影响** | 远端并发 3 任务时，主力机本地构建耗时中位劣化（10 轮交替对照） | ≤ 3%（硬门槛 ≤ 5%） |
| **桌面端启动与内存** | Windows Tauri 2 冷启动至可用 / 打开含 300 条消息会话 | 冷启动 ≤ 1.5s；UI 进程树内存 ≤ 180 MiB |
| **Android 耗电与流畅度** | 8 小时熄屏（盲唤醒模式）额外耗电 / 500 条消息与 2000 行 Diff 滚动 | 额外耗电 ≤ 2%；滚动掉帧率 < 3% |
| **控制确认延迟** | 局域网/Tailscale 直连提交审批到 SQLite 落盘确认（P95） | 直连 ≤ 300ms；蜂窝经中继 ≤ 1.5s |
| **断线恢复一致性** | 恢复网络可达后，两端与 Hub 状态对齐时间 | ≤ 10s（硬门槛 ≤ 30s），重复执行 = 0 |
| **24 小时稳定性** | 同等空闲态对比 24 小时后内存增幅与孤儿进程数 | 内存增幅 ≤ 10%；孤儿进程与句柄泄漏 = 0 |

### 11.4 稳定性与 13 类全故障场景恢复矩阵

| 故障场景 | 持久化与状态机机制 | 恢复与人工介入行为 |
|---|---|---|
| **1. 私网短暂断开** | Hub/Worker 均持久化事件日志与单调序号 `seq`；Worker 运行中任务不中断。 | 断链期间 Worker 本地环形缓存未上报事件；重连后双向交换 `last_acked_seq` 补发增量。 |
| **2. 手机锁屏/Wi-Fi 切 5G** | Android 不持有业务状态权威；WS 断开自动停流。 | 回到前台或盲唤醒后调用 `GET /sync?since_seq=N` 增量补齐，过期审批单自动灰显刷新。 |
| **3. 桌面客户端关闭** | Desktop 为纯瘦客户端，`fleetd` 作为独立后台服务运行。 | 关窗对任何运行中任务零影响；重开后毫秒级同步当前快照。 |
| **4. 主力机合盖休眠** | Hub 部署在常驻闲置机；主力机默认无自动接单。 | 若主力机上有手动指定的轻量任务，休眠后心跳超时标为 `NODE_OFFLINE / STATE_UNKNOWN`，不自动迁走；唤醒后自动对账恢复。 |
| **5. 执行节点突然断电/离线** | Hub 维护节点租约与最后确认时间 `last_seen_at`。 | 运行中 Attempt 标记为 **`STATE_UNKNOWN`（而非 FAILED）**，绝不自动在另一台机器克隆重跑；节点恢复后按 `attempt_id + session_id + worktree + git status` 对账；长期不归由人明确点击“放弃原尝试并人工重派”。 |
| **6. 协调服务（Hub）崩溃/重启** | SQLite WAL 落盘 + Outbox 待发指令表；Worker 托管的 Agent 跑在独立 Shim 中继续运行。 | Hub 重启后进入 `RECONCILING` 状态：向重连的各 Worker 查询全部存活 Shim/Session 列表，核对状态后恢复正常派单；期间已完成的回报不丢失。 |
| **7. 原生 Agent 异常崩溃退出** | Worker Shim 捕获子进程退出码、最后 stderr 及 worktree 脏状态。 | 上报 Hub 标为 `CRASHED`；保留现场 worktree 不删除；提供一键“从原原生会话 `--resume` 续跑”或“查看崩溃日志”。 |
| **8. 模型调用失败或额度耗尽** | 适配器解析结构化错误码（区分网络抖动、429 限流、认证失效、余额耗尽）。 | 网络瞬断仅对无副作用读取做有限退避重试；429 触发同凭证池全局冷却；认证/额度耗尽直接置为 `PAUSED_NEED_ATTENTION` 通知用户换模型或续费。 |
| **9. 消息重复、乱序、丢失** | 每条写命令携带 `(actor_id, client_request_id, payload_hash)`；事件与协作消息均带全局单调 `seq`。 | 同号同参返回原结果；同号异参返回 `409 Conflict`（借鉴 Harness Remote `[源码存在但未实测]`）；消费端按 `seq` 排序并按 `message_id` 去重。 |
| **10. 任务重复执行（含创建确认丢失）** | Hub 与 Worker 双端记账：Worker 启动子进程前先本地持久化 `attempt_id` 账本。 | 即使“建单成功但回执丢包”，客户端重试同一 `client_request_id` 仍返回原 Task/Attempt；且单个 Task 同时只允许 1 个处于 `ACTIVE` 的 Attempt（SQLite 唯一部分索引强制约束）。 |
| **11. 合并审批过期** | 审批单绑定不可变 `(target_sha, source_sha, test_run_id)` 与有效期 TTL。 | 任何新提交、目标分支前移、或 TTL 超时，写入前校验必拒并提示“基准已变更，请重新测试审查”。 |
| **12. PC 与手机同时审批/操作** | 审批与任务状态变更使用 SQLite 原子 CAS（`WHERE id=? AND status='PENDING' AND version=?`）。 | 仅第一个到达事务生效，另一个立即收到 `409 Version Conflict` 并自动刷新显示实际已生效决定。 |
| **13. 外部副作用已发生但确认丢失** | 区分“写前阶段”与“已触达外部阶段”（建会话、发首轮、git push、PR merge 分阶段记账）。 | 凡涉及外部不可逆副作用（发模型首轮、合并分支），回执丢失后**禁止自动重试**，先执行只读对账（查原生会话历史 / 查远端分支最新 SHA）；证据确凿则自动补齐状态，证据不全则置 `NEEDS_RECONCILIATION` 交人工确认。 |

---

## 12. 可直接复用、需要改造、必须自研的模块清单

### 12.1 11 个重点参考项目与新发现项目的精准定位

| 项目 | 许可 | 最新/固定参考版本 | 在 Agent Fleet 中的定位 | 具体取舍结论 |
|---|---|---|---|---|
| **Longarm** (`lubobill1990/longarm`) | **MIT** | 2026 公开版 `[官方文档声明]` | **高价值新发现：算力卸载与 Shim 设计参考/可选外挂** | 此前调研遗漏！MIT 友好、支持原生 Win/Linux、Shim 断线保活、`fleet_*` MCP 工具、未提交变更跨机同步。远比 AGPL 的 Takt 适合借鉴或作为外挂算力执行器集成。 |
| **Harness Remote** (`giuliastro/harness-remote`) | **Apache-2.0** | `e6e99c8` `[源码存在但未实测]` | **架构与幂等设计核心参考** | 直接借鉴其 `projectId` 路径解析、`clientRequestId`+内容哈希同号异参拒绝、Native Sessions as Source of Truth 理念与跨 Harness 显式交接格式。 |
| **Trizano** (`1molchuan/Trizano`) | **AGPL-3.0** | `v0.11.0` (`1fc7704`) `[已验证事实]` | **Phase 0 试点对照组 + Go 驱动设计参考** | 拓扑最贴近（Go Hub+Node+Kotlin Android），但 AGPL 传染且 `orch.go` 三步非原子；仅做 Phase 0 试点与阅读学习，**不复制/不嵌入代码**。 |
| **Ghostex** (`maddada/Ghostex`) | **MIT** | `v13.10.0` (`0825341`) `[官方文档声明]` | **Phase 0 试点对照组 + MIT 参考** | Rust `gxserver`、跨机 Coordinator、休眠导入会话思路优秀；默认经厂商中继且迭代过快，适合 Phase 0 试用和参考设计，不作黑盒底层。 |
| **Paseo & Paseo Flow** (`getpaseo/paseo`, `getpaseo/hub`) | **Apache-2.0** | `v0.22.1` (`db3d549`) `[官方文档声明]` | **交互基线与 `steer/queue/interrupt` 语义参考** | 借鉴其忙碌交接三态语义与跨主机权限交集；否定以 Paseo 插件或 Node daemon 作为长期底座（内存偏高、插件无沙箱、0.x 断线 issue 多）。Paseo Flow 画布过重，不引入。 |
| **T3 Code** (`pingdotgg/t3code`) | **MIT** | `v0.1.17` (`31726b9`) `[官方文档声明]` | **客户端-环境分离与 PR 合并对照** | 借鉴其 `expectedHeadSha` 合并保护与清晰的会话导入上限说明；避免其 Clerk/Cloudflare 云账号绑定。 |
| **HAPI** (`tiann/hapi`) | **AGPL-3.0** | `v0.37.3` (`183ce6a`) `[官方文档声明]` | **持久回执设计参考** | 借鉴其 Hub 跨重启代等回执模型；因 AGPL 且 Android 功能残缺，不复用代码。 |
| **Orca** (`stablyai/orca`) | **MIT** | `7b2bcfe` `[官方文档声明]` | **移动端 Git 审查/操作 UX 参考** | 借鉴其手机端文件变更、暂存与合并交互细节；因 Electron 较重且缺跨机协作协议，不作底座。 |
| **Takt** (`crmne/takt`) | **AGPL-3.0** | `v0.3.0` (`1af199a`) `[源码存在但未实测]` | **Windows JobObject/Linux 内存预算参考** | 警惕其 `gitship.go` `git add -A` 草稿外泄坑；因 AGPL 且 Windows 容器依赖 WSL2，优先级低于 MIT 的 Longarm。 |
| **AI Maestro** (`23blocks-OS/ai-maestro`) | **MIT** | `49d3c50` `[官方文档声明]` | **常驻模块组织与签名消息协议参考** | 借鉴其 Ed25519 签名消息思想（AMP）与长期角色工作区；因强依赖 Node+tmux 不适合原生 Windows，不复用代码。 |
| **Lody** (`LodyAI/Lody`) | **Apache-2.0** | `848eb0a` `[官方文档声明]` | **原生 Kotlin Android + 加密传输参考** | 借鉴其 Kotlin Compose 原生移动端架构与 ACP 接入方式。 |

### 12.2 三级自研/复用分工清单

- **可直接复用（外部进程/成熟基础设施，零改造）**：
  - 原生编程 Agent 本体（Codex CLI、Claude Code CLI、OpenCode CLI、Gemini CLI）；
  - 系统 `git` CLI（含 `worktree`、`diff --binary`、`update-ref --stdin`）；
  - 私网层（Tailscale / WireGuard）；
  - 成熟 UI/基础开源库（Tauri 2、`xterm.js`、Shiki/CodeMirror、Jetpack Compose、SQLite、可选 `ntfy` 盲唤醒、可选独立外部进程 `Longarm` 或 `worktrunk`）。
- **需要参考并干净重写/轻量适配**：
  - 原生 Agent 适配器（Codex `app-server` Go 客户端、Claude Code `stream-json`+Hooks 驱动、OpenCode HTTP/SSE 客户端、通用 ACP 客户端）；
  - 幂等建单与请求冲突拒绝账本（参考 Harness Remote）；
  - 合并前不可变 SHA 门禁状态机（参考 AgentOS / `check-git-approval.ps1`）。
- **必须完全自研的核心资产（项目壁垒所在）**：
  - `packages/protocol` 统一强类型工程协作契约；
  - `fleetd` 单权威 Hub 协调器（模块席位管理、有界跨机协作线程状态机、审批 CAS、断线对账引擎、内置受保护 Bare Git 转发、全局模型额度池）；
  - `fleetd` Worker 守护进程与 `fleet-collab-mcp` 零侵入协作注入器；
  - 独立 Windows 桌面应用（`apps/desktop`）与独立 Android 原生应用（`apps/android`）。

---

## 13. 开源许可证风险评估

| 许可证类别 | 涉及项目 | 核心合规风险 | 本项目应对策略 |
|---|---|---|---|
| **AGPL-3.0（强网络传染）** | Trizano、Kettu、HAPI、TaroBird、Takt、Coder、NetBird(管理端)、Claude Squad、xum、opcode | 只要修改或链接并向他人通过网络提供服务/分发客户端，即触发整套关联代码开源义务。 | **硬隔离红线**：严禁复制源码或静态/动态链接进 Agent Fleet 仓库；仅允许作为 Phase 0 独立测试对照或由用户自行安装的外部独立进程交互。 |
| **Elastic License 2.0 / FSL / MIT+Rider / Commons Clause（非纯 OSI 宽松许可）** | Codemux(ELv2)、GitButler(FSL)、amuxhq(FSL)、MCP Agent Mail(MIT+Rider)、mixpeek/amux(Commons Clause)、ZeroTier Controller(非商用) | 禁止托管服务或竞争性商业用途，或附带特定厂商限制条款（Rider）。 | **只读设计思想，不引入代码与二进制依赖**。 |
| **专有商业条款** | Claude Code CLI、`@anthropic-ai/claude-agent-sdk`(TS)、GitHub Copilot CLI | 禁止打包再分发或受商业服务条款约束 `[官方文档声明]`。 | **严禁打包内置进安装包**；始终由用户在各自电脑自行安装并登录，Agent Fleet 仅通过本机公开 CLI 进程接口（stdio/Hooks）调用。 |
| **宽松 OSI 许可（MIT / Apache-2.0 / BSD-3-Clause）** | Go 标准库、SQLite(Public Domain)、Tauri 2、React、`xterm.js`、Jetpack Compose、Codex、OpenCode、ACP、A2A、Harness Remote、Longarm、Ghostex、T3 Code、Orca、Lody、worktrunk | 允许闭源或任意开源协议分发，需保留版权声明与 NOTICE（Apache-2.0 含专利条款）。 | **核心依赖白名单**。本项目自身建议选用 **Apache-2.0**（兼顾个人开源生态友好与专利保护，如需商业闭源亦可保留灵活度）。 |

---

## 14. MVP 最小可用范围（严格防膨胀）

MVP 的唯一目标：**在用户真实的 2 台电脑（1 Win + 1 Linux/Win）和 1 部 Android 手机上，用 1 个真实日常研发仓库，端到端跑通“跨机两模块协作 + 人工审批 + Diff 审阅 + 安全合并 + 断线不丢单”。**

### MVP 必须包含（In Scope）
1. **单二进制 `fleetd`（Hub + Worker）+ SQLite WAL**：Windows/Linux 一键运行，静态内存 ≤ 50 MiB，支持设备 Token 鉴权与撤销。
2. **2 家原生引擎一手直连**：先打通 **Codex（`app-server` stdio）** 与 **Claude Code（`stream-json` + `control_request` + Hooks）**（Phase 2 紧接 OpenCode HTTP/SSE 与 ACP）。
3. **模块席位 + 零侵入 `fleet-collab-mcp`**：支持 `fleet_roster`、`fleet_request_collab`、`fleet_post_message`、`fleet_read_thread`、`fleet_wait_for`，内置 3 轮硬上限防死循环与 1 跳限制。
4. **安全 Git 工作流**：专用执行 clone + 独立 worktree + 写前基准 SHA 校验 + 冲突文件预警 + 独立只读审查 + 绑定 `(target_sha, source_sha)` 的受保护合并（支持已有 Git 远端及内置 Bare Repo）。
5. **独立双端核心 4 屏**：
   - 桌面端（Tauri 2）+ Android 端（Kotlin Compose 极简首版，或先出 Tauri 2 桌面 + 移动极简 Web 审批壳过渡两周，紧接原生 Kotlin）：
   - 只做 4 个视图：**模块/任务总览**、**实时会话与协作线程（支持插话/审批/停止）**、**Diff 与合并门禁页**、**节点与主力机勿扰开关**。
6. **核心恢复与 L1/L2 会话导入**：建单幂等、同号异参拒绝、断线按事件游标补拉、Hub 重启与 Worker 对账、支持 Codex/Claude 已有会话的只读预览与离线 `--resume` 续聊。

### MVP 坚决不做（Out of Scope）
- ❌ 复杂拖拽式工作流画布（如 Paseo Flow）；
- ❌ 虚拟员工人设、自动化总控 AI、多级链式转派；
- ❌ 活进程热接管（L3）与跨机器运行中无损热迁移；
- ❌ 多 Hub 高可用选举与公网自建中继集群；
- ❌ 自动空闲算力调度器与 WoL 休眠唤醒（留到 Phase 4 按实测收益引入）；
- ❌ 手机端内置终端分屏与手动三方冲突编辑器。

---

## 15. 分阶段开发计划

| 阶段 | 预计周期 | 核心目标与交付物 | 退出/晋级门槛（Gate） |
|---|---|---|---|
| **Phase 0：3 天生死探针 + 1 周产品对照** | 1–2 周 | 1. 跑通 4 个关键底层技术探针（见第 16 节）；<br>2. 用 Trizano / Ghostex / Longarm 在测试仓跑通 2 个真实小功能，验证个人多机研发的真实体感痛点与提效点。 | 确认三家原生协议直连在 Windows/Linux 可靠可控；确认多机协作确有真实需求而非伪需求。 |
| **Phase 1：极简内核 `fleetd` + MCP 跨机协作** | 3–4 周 | 交付 `packages/protocol` + Go 版 `fleetd`（Hub+Worker+SQLite+Built-in Bare Git+Shim）+ Codex/Claude 原生驱动 + `fleet-collab-mcp` + 极简 CLI/移动 Web 审批过渡页。 | 两台电脑原生 Agent 通过 `fleet-collab-mcp` 零人工复制完成两轮联调、权限审批、断线重启对账与受保护合并；内存 ≤ 50 MiB。 |
| **Phase 2：独立双端 App（Windows + Android）** | 4–6 周 | 1. 交付 Windows 独立桌面端（Tauri 2 + React/TS）；<br>2. 交付 Android 独立原生应用（Kotlin + Jetpack Compose）+ 可选盲唤醒通知；<br>3. 补齐 OpenCode（HTTP/SSE）与通用 ACP 驱动；<br>4. 补齐 L1/L2 已有会话导入与续聊。 | 通过完整双端同权验收、锁屏 30 分钟切网补齐、双端并发审批 CAS、主力机草稿零污染验证。 |
| **Phase 3：日常生产打磨与稳定性压测** | 2–3 周 | 投入真实日常项目开发；补齐里程碑会话轮转（Epoch Rollover）、全局模型额度令牌桶、冲突预警、脱敏审计、自动更新打包。 | 通过 24 小时稳定性测试、主力机构建劣化 ≤ 5%、5 组配对真实任务交付周期统计。 |
| **Phase 4：按真实收益扩展算力卸载** | 持续迭代 | 若真实开发数据证明编译/测试耗时占比显著，接入无状态算力卸载队列（基于本报告验证通过的零写入只读补丁或外挂 MIT Longarm）及构建缓存复用。 | 仅保留有实测正收益的模块，拒绝功能膨胀。 |

---

## 16. 关键技术验证实验及淘汰条件

不搞冗长学术压测，先用 **4 个高杠杆“生死探针（3 天内可完成）”** 决定技术路线生死，全部在 `.local/` 隔离目录运行：

| 探针编号 | 验证目标 | 最小操作步骤 | 通过标准 | 淘汰/切换条件（Kill Switch） |
|---|---|---|---|---|
| **Probe 1：原生协议直连保真（Win + Linux）** | 验证不通过第三方宿主，直接驱动 Codex `app-server` stdio、Claude Code 双向 `stream-json` + `control_request`、OpenCode `serve` 是否 100% 保留原生能力。 | 在隔离测试仓分别直连运行：触发项目指令（`AGENTS.md`/`CLAUDE.md`）、调用一个本地 Skill/MCP、触发需审批的 Shell 命令并反向批准/拒绝、中断并 `--resume` 续聊。 | 三家均能结构化捕获流式事件、拦截并远程放行权限、保留原登录态和 Skills/MCP、续聊上下文不断裂。 | 若 Claude Code `stream-json` 的 `control_request` 在原生 Windows 存在未公开阻断 bug，则 Claude 驱动降级评估 Python Agent SDK（MIT）包装或 `claude-agent-acp`。 |
| **Probe 2：MCP 跨机协作与防循环唤醒** | 验证零侵入注入 `fleet-collab-mcp` 后，原生 Agent 能否自主调工具跨机求助并在回复到达后自动续跑。 | 写 200 行原型 MCP + SQLite 队列：A 机 Codex 调 `fleet_request_collab` 让 B 机 Claude 生成随机口令并提交到分支，回复到达后自动唤醒 A 机读取并完成第二轮校验；故意制造争论测试第 4 轮强停转人工。 | 全程无需人工复制，A/B 均保留各自独立上下文与原生工具，第 4 轮被硬阻断并转交人工。 | 若原生模型频繁忽略 MCP 协作工具或拒绝进入挂起等待，调整提示附录与工具 Schema 设计（减少参数复杂度）并复测。 |
| **Probe 3：Android 锁屏 Doze 唤醒与体验对照** | 验证“无公网服务器”约束下，Android 熄屏 30 分钟后能否可靠收到审批提醒并秒开操作。 | 同一部 Android 真机在 Tailscale 私网下对比：(a) 纯内网前台服务 WS；(b) ntfy 盲唤醒 + 点击后私网补拉；(c) 记录 Tauri 2 Android WebView 与 Kotlin Compose 渲染 2000 行 Diff 的帧率与耗电。 | 方案 (b) 熄屏 30 分钟切 5G 后 10 秒内收到盲唤醒，点开 2 秒内经私网加载最新审批并提交成功；Kotlin 滚动无明显掉帧。 | 若方案 (a) 漏通知率 > 10% 或 8h 耗电 > 5%，彻底放弃纯内网常驻长连接保活方案，锁定“盲唤醒 + 按需补拉”架构。 |
| **Probe 4：Windows 进程树隔离与断线对账** | 验证 `fleetd` Hub 重启 + Windows JobObject 强杀构建进程 + 跨机建单回执丢包时的状态一致性。 | 在 Windows 启动带子进程的测试任务，模拟：(a) 建单成功但丢弃 HTTP 响应后客户端重发同号同参/同号异参；(b) Hub 强杀重启时 Worker 继续跑完并回报；(c) 取消任务后核查 Windows 进程树无残留子进程。 | 同号同参返回原任务、同号异参报错、Hub 重启后零重复执行且找回结果、取消后零孤儿进程。 | 任一用例出现重复执行、状态静默丢失或孤儿进程，必须修复状态机与 Shim 后方可进入 Phase 2。 |

---

## 17. 与现有 Codex 方案的主要分歧汇总

| 分歧维度 | 现有 Codex 方案（`docs/design.md` / `evidence.md`） | 本独立评审方案 | 分歧的核心理由与决策判据 |
|---|---|---|---|
| **1. 总体路线（最核心分歧）** | 首推“模块组合”：复用一个无界面第三方宿主（Paseo / Trizano / Ghostex）+ 自研独立双端 UI。 | **反对套壳重型宿主**。用现成产品做 1–2 周零代码试点；正式独立产品直接自研单一极简 Go 二进制 `fleetd` + 官方原生协议直连。 | 自研双端已是 70% 工作量；套壳高速迭代的 0.x 第三方宿主会导致“双状态权威同步灾难”、无法根治其内部非原子缺陷与 AGPL 传染风险。 |
| **2. 后端技术栈** | 确需自研常驻逻辑时首选 **Rust**（理由：与 Tauri 共享代码）。 | 首选 **Go**（单一静态二进制、零 CGO SQLite）；Rust 仅作强备选。 | Desktop 与后台进程本就解耦，共享仅限薄 DTO；Go 在 I/O 编排、子进程/SSE、跨平台单文件编译与小团队维护速度上优势明显，且内存同样极低（20–40 MiB）。 |
| **3. Android 技术栈** | 首选 **Tauri 2 + React/TS** 共享双端，不达标再换 Flutter；轻率否决了 Kotlin 原生。 | 最终正式版推荐 **Kotlin + Jetpack Compose**（薄 UI 消费统一 API）；Tauri Android / Flutter 仅作极速人力妥协备选。 | 手机与桌面交互形态本质不同，核心就 4–5 个薄页面；原生 Kotlin 在 120Hz 大 Diff 滚动、软键盘、Android 14/15 通知唤醒和低功耗上远胜 WebView 壳。 |
| **4. 跨机协作落地机制** | 停留在协议字段原则（消息携带来源、目标、契约版本），未定义低侵入接入原生 Agent 循环的具体方式。 | 提出**“模块常驻席位 + 动态本地 `fleet-collab-mcp` 注入 + 里程碑会话轮转 + 3 轮硬上限防死循环”**完整落地方案。 | 只有靠原生支持的 MCP + Hooks 注入，才能 100% 不破坏 Codex/Claude/OpenCode 原生能力并实现自然的主动求助与异步唤醒。 |
| **5. 合并门禁与托管平台兼容** | 强制引入本地“独立集成目录生成 Z”，遇托管端 Squash/Rebase 合并先阻断。 | 默认**单分支测试 + 绑定 `(target_sha, source_sha)` 兼容 PR Merge/Squash/FF**；无公网托管时由 Hub 内置 Bare Git Smart HTTP + `update-ref` 原子事务兜底。 | 避免把企业级 Merge Train 搬进个人 2–3 台电脑工作流，兼顾严格安全与日常 GitHub/GitLab 使用直觉。 |
| **6. 个人主力机安全隔离** | 提出在本地使用“独立执行账户或系统隔离”运行 Agent。 | **反对个人 Windows 机强建独立 OS 账号**；采用“物理双克隆目录 + 路径白名单 + 原生沙箱 + 零写入只读补丁卸载 + 分支写入隔离”。 | Windows 个人机切独立账号会破坏全部 OAuth 登录、SSH Agent、SDK 缓存，违背“保留原生登录与易用性”。 |
| **7. Android 锁屏通知与私网冲突** | 只写“通知只定位，操作前补拉”，回避无公网服务器下的 Doze 唤醒问题。 | 显式解耦数据面与通知面，引入可选**无载荷盲唤醒通道（ntfy/UnifiedPush/FCM）**。 | 正视移动 OS 物理规律，不靠“常驻后台 Socket”硬扛导致耗电与漏通知。 |
| **8. 算力卸载与开源项目评估** | 拟在构建有收益时引入 **Takt**（AGPL-3.0，且 `gitship.go` 存在 `git add -A` 误发草稿风险）。 | 发掘并优先推荐参考/按需集成 **Longarm（MIT）** + 本报告实测通过的零写入 `git diff --binary` 只读补丁。 | 彻底规避 AGPL 许可与草稿外泄隐患，原生 Windows 支持更好。 |

---

## 18. 最有创新价值的三个设计

### 创新 1：“常驻模块席位（Sticky Ownership）”与“无状态算力卸载（Ephemeral Offload）”的正交解耦
打破了现有工具“要么绑死一台机器导致算力闲置、要么每次新建匿名一次性会话导致上下文归零”的二元困境。让模块负责 Agent 像真实工程师一样长期守在专属席位上沉淀架构认知（并配合**里程碑会话轮转**克服上下文腐化），同时把编译、测试、扫描等重型计算瞬间卸载到最空闲的机器执行，既保“脑子连贯”，又榨干“闲置肌肉”。

### 创新 2：基于作用域 `fleet-collab-mcp` 的“零侵入原生团队协作协议”
不对 Codex、Claude Code、OpenCode 做任何底层循环魔改，也不将其降维到最低公分母，而是通过 Worker 启动时动态挂载极简 6 工具本地 MCP Server + 不可信数据信封 + 3 轮硬上限有界状态机，直接把市面上最强的原生编程 Agent 升级为具备跨机发现、接口契约协商、异步挂起唤醒与人类同频道拍板能力的工程团队成员，且与原生子智能体完全正交共存。

### 创新 3：“零写入主力仓受控快照” + “Hub 内置受保护 Bare Repo”的无公网双保险交付
针对个人开发者“主力机有大量未提交草稿”与“部分私有项目不想推公网 GitHub、也不想额外运维 Gitea”两大现实痛点：
- 用经本机实测的纯只读 `git diff --binary <base_sha>` 实现对主力机 `.git` 目录 100% 零写入的受控测试卸载（零草稿、零密钥泄露）；
- 用 Hub 内置的极轻受保护 Git Smart HTTP Bare Repo 拦截写路径（禁止 Agent 直推主干、仅允许人工 CAS 审批后经 `git update-ref --stdin` 原子合入），零额外服务器即可实现企业级合并安全。

---

## 19. 最容易失败的三个地方（及防御护栏）

### 高危失败点 1：陷入“自造大而全多端 IDE / 聊天客户端”的工程泥潭
- **失败机理**：个人或小团队同时维护后端 + 3 家高频升级的 Agent 协议 + Windows 桌面 + Android 原生应用，如果产品边界失控（想做完整终端、富文本大编辑器、复杂可视化编排、多端像素级对齐），极易在 3 个月内被 UI 细节和上游协议变更拖垮烂尾。
- **防御护栏**：死守“4 屏极简 UI + 协议驱动 + 复杂代码编辑交回本地 IDE”；Phase 1 先用极简移动 Web 审批页自用 1 个月跑通真实日常闭环，证明“自己每天真的离不开它”再投入原生双端精雕细琢。

### 高危失败点 2：上游原生 Agent 协议频繁破坏性变更（尤其 Claude Code 内部 JSON 与 Codex App Server）
- **失败机理**：Codex `app-server` 和 Claude Code `stream-json` 正处于 0.x/2.x 高速迭代期，字段改名或权限交互微调就会导致适配器失灵，进而破坏用户的信任感。
- **防御护栏**：将所有 Agent 适配器隔离为严格契约化的独立驱动包，为每家维护极轻的离线回放录屏测试（Golden Transcript Replay Tests）；每次升级本机 CLI 前运行 5 秒自动化契约冒烟测试；同时保留 ACP 作为快速降级应急驱动。

### 高危失败点 3：多机协作沦为“比单机更慢、更累的人工协调负担”
- **失败机理**：如果跨机任务拆分成本 + 审查多份异步 Diff 的心智切换成本 + 解决并发冲突的返工成本 > 节省的等待时间，用户两周后就会默默退回单机单窗口工作流。
- **防御护栏**：
  1. 在界面上默认引导**只对解耦模块、独立审查和重型构建**启用多机，对强耦合小改动明确推荐单机串行；
  2. 强制要求每条跨机交付与独立审查输出**≤ 10 行高密度结构化摘要（变更点 / 风险点 / 测试结果）**，极致压缩人类在手机和桌面的审查心智成本；
  3. 严格执行 Phase 3 的真实交付收益复盘——如果数据证明“跨机并行写代码”对某些仓库反降效，系统应优雅收缩为“单机编码 + 跨机独立审查 + 闲置机测试卸载 + 手机审批”，依然保持高日常价值。

---

## 20. 最终推荐意见

作为准备长期维护并日常使用 Agent Fleet 的架构师，我的最终落地建议非常明确：

1. **决策定调**：放弃“在 Paseo/Trizano/Ghostex 之上套壳自研独立双端”的夹心层路线；确立 **“单二进制 Go `fleetd`（Hub+Worker+SQLite WAL）+ 官方原生协议直连 + `fleet-collab-mcp` 零侵入跨机协作 + 独立瘦双端（Windows Tauri 2 / Android Kotlin Compose）”** 为长期目标架构。
2. **下周立即启动的三件最小行动（不写一行业务 UI，总耗时 3–5 天）**：
   - **行动 1（第 1–2 天）**：在 `.local/` 隔离环境执行 **Probe 1（Codex `app-server` stdio + Claude Code 双向 `stream-json` + OpenCode HTTP/SSE 保真与审批探针）**，用一手实测锁定三家原生驱动的真实可用接口与 Windows 边界；
   - **行动 2（第 3 天）**：执行 **Probe 2（200 行极简 MCP 跨机求助与防循环唤醒原型）**，验证跨机原生 Agent 在不改原生循环下能否自然完成两轮带 Commit SHA 的联调；
   - **行动 3（第 4–5 天）**：用现成 **Trizano + Longarm（或 Ghostex）** 在一个真实小仓库上跑 2 个真实需求，结合 **Probe 3（Android 熄屏 30 分钟盲唤醒对照）**，亲身校准“真实日常最痛的 3 个摩擦点”。
3. **收敛后再正式立项编码**：4 个探针全部拿回一手数据后，与团队正式在 `docs/design.md` 锁定技术栈与许可证，进入 Phase 1（3–4 周交付 `fleetd` 内核与 MCP 跨机协作直接投入日常生产自用）。
