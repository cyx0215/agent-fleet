# Paseo 与 T3 Code 深度比对：私网多机、手机对等权限与插件化协作选型

> 检索截至 **2026-12-21**。以下只依据公开文档、源码文本、发布记录与 GitHub issue，**未在本机安装、运行或实测**；“最新版本”指检索时 GitHub 最新 release。两份项目均处于 0.x 高速迭代期，任何选型都应先过文末的证伪用例。

## 一、结论先行

1. **你的主场景更适合以 Paseo 为底座，尤其要自研插件时。** 它已有跨主机 connected hosts、显式 `send_agent_prompt` 的 steer/queue/interrupt、多端共用一套的插件 SDK，以及 Apache-2.0 许可；纯私网可用 SSH/Tailscale 直连，不强制买公网中转。
2. **T3 Code 不是“只能单机”的弱项方案，反而是强力备选。** v0.1.17 官方文档已写明 linked environments、跨机 `delegate_task`、线程迁移和会话导入，且 MIT 许可。官网与内部文档也显示 T3 Connect 并不把常规消息中继在 relay Worker 上，而是直连 environment 隧道。但 T3 Connect 依赖 Clerk/Cloudflare 云服务与 T3 账号（免费账号最多 3 台 host），且**未找到成熟的第三方插件/扩展 SDK 用户文档**。
3. **建议：Paseo 负责跨机编排、手机客户端和插件；T3 Code 装一台作对照与回归基准，不先同时重度投入两套。** 若能接受 MCP/外部自动化而非界面插件，且私网直连、跨机迁移测试稳定，T3 Code 可以成为第二套主力。

## 二、发布基线与许可证

| 项目 | 官方仓库与发布 | 最新 release（检索时） | 许可证 | 形态与具体模块 |
|---|---|---|---|---|
| **Paseo**（getpaseo/paseo） | [仓库](https://github.com/getpaseo/paseo)、[v0.22.1](https://github.com/getpaseo/paseo/releases/tag/v0.22.1) | **v0.22.1**，2026-12-19T18:36:50Z；含 Windows/Linux/macOS 桌面包与 Android APK | [Apache-2.0](https://raw.githubusercontent.com/getpaseo/paseo/main/LICENSE)，Copyright 2025-present Mohamed Boudra（第三方组件保留各自许可证）。部分第三方页误写 AGPL-3.0，应以 LICENSE 为准 | Node.js daemon + WebSocket；核心在 `packages/server`、`packages/protocol`、`packages/client`、`packages/app`、`packages/cli`、`packages/desktop`、`packages/relay`；关键路径 `server/agent/agent-manager.ts`、`server/agent/tools/`、`server/session.ts`、`server/relay-transport.ts`、`server/mcp-server/`、`server/creation/`、`server/schedule/`。见[架构文档](https://raw.githubusercontent.com/getpaseo/paseo/main/docs/architecture.md) |
| **T3 Code**（pingdotgg/t3code） | [仓库](https://github.com/pingdotgg/t3code)、[v0.1.17](https://github.com/pingdotgg/t3code/releases/tag/v0.1.17) | **v0.1.17**，2026-12-19T03:06:50Z；多平台桌面包与 `.deb`/`.dmg` | [MIT](https://raw.githubusercontent.com/pingdotgg/t3code/main/LICENSE)，Copyright (c) 2026 T3 Tools Inc. | Server + Electron 桌面 + Web + Expo 原生移动端；仓库含 `apps/server`、`apps/desktop`、`apps/web`、`apps/mobile`、`packages/provider-*`。云连接相关在 `apps/server/src/cloud/CloudLink.ts`、`infra/relay/src/environments/EnvironmentConnector.ts`、`infra/relay/src/hooks/HookForwarder.ts`。见[用户指南](https://t3.codes/docs)、[T3 Connect 内部文档](https://github.com/pingdotgg/t3code/blob/main/docs/internals/06_t3-connect.md) 与 [移动端 README](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/apps/mobile/README.md) |

两个项目在同一天发布新版本，且 T3 存在 `nightly` 标签，Paseo 也有实验性接口（如插件 runtime translations 标注 Unreleased API），说明二者都不适合把主业务流程建立在未固定的细节 API 上。Apache-2.0 与 MIT 都允许修改、分发和商业集成；Apache-2.0 多出显式专利授权与 NOTICE 等义务，法务合规仍需自行确认。

## 三、架构与跨主机路由

### Paseo：daemon 联邦与权限交集

Paseo 的 daemon 默认只监听 `127.0.0.1:6767`，通过 WebSocket 提供服务的核心 API；CLI、桌面、Expo 手机端/Web 都是客户端。会话时间线以 `paseo.db`（SQLite）为权威，PTY 运行在独立 detached terminal worker 中，daemon 重启不必然杀死终端。provider 涵盖 Claude（Anthropic Agent SDK）、Codex（AppServer）、OpenCode、Copilot、Cursor、Pi、Generic ACP、Mock 等，认证由各 provider 处理。数据目录默认 `~/.paseo`，含 `hosts.json`、`daemon-keypair.json`、`paseo.db` 等。详见[架构文档](https://raw.githubusercontent.com/getpaseo/paseo/main/docs/architecture.md)与[安全文档](https://paseo.sh/docs/security)。

跨主机有两条现成路径：

- **Connected hosts**：`paseo host add ssh://dev@buildbox --label ...`，也可注册 `host:port`、`tcp://`、`ws://`/`wss://`、Unix socket/Windows pipe、`relay://` 或配对 URL。注册得到 `registrationId`（`hst_<uuid>`），连接后学习 `serverId`；有 `server_id_mismatch`、`self_host`、`duplicate_host` 防护与 `--replace-identity`。见[官方 connected hosts 文档](https://paseo.sh/docs/server/connected-hosts)。
- **单次 CLI**：`paseo --host <target>`；SSH 通过本机 OpenSSH，不要求远端安装其他代理，但**远端必须已有 Paseo daemon**。见[CLI 文档](https://raw.githubusercontent.com/getpaseo/paseo/main/public-docs/cli.md)与[connectivity](https://paseo.sh/docs/connectivity)。

关键边界：一条物理链路复用为隔离的虚拟通道，**严格 one-hop**（拒绝 A→B→C），**无反向访问**；上限 128 个保存主机、128 条 routed channel、每 caller 32 条；虚拟通道权限是“调用者在 A 的授权”与“A 物理链路凭据 ceiling”的交集；父凭据撤销会关闭现有通道。更偏工程还要注意：调用 B 上的路由插件时，不会把 B 的插件生命周期钩子转发给 A；切直连/relay 会重建 `DaemonClient` 并重新安装客户端插件。见 [connected hosts](https://paseo.sh/docs/server/connected-hosts)和[插件 API](https://paseo.sh/docs/reference/plugins)。

跨公网时，Paseo Relay 使用 Noise `Noise_NK_25519_ChaChaPoly_SHA256` 端到端加密，配对公钥放在 URL fragment 中，不发给 relay；默认 `requireProtectedSecurity=true` 拒绝旧版 NaCl `box` 降级。relay 仍可见 IP、时间、`serverId`、流量时序与包长度，但看不到 prompt、响应、代码、diff、文件内容、终端 I/O 与密码。生产 relay 是独立 Elixir 服务 `getpaseo/paseo-relay`，monorepo 内 Cloudflare 实现为 legacy。见[relay 加密](https://paseo.sh/docs/security/relay-encryption)与[架构文档](https://raw.githubusercontent.com/getpaseo/paseo/main/docs/architecture.md)。

**缺口：**如果坚持不租服务器，又不使用 Tailscale/SSH 私网，官方托管 relay 和自建 `paseo-relay` 都满足不了；且 relay 不解决“手机在公网接收推送”的全部问题，见后文 issue。

### T3 Code：客户端直连环境 + 可选云协调

T3 Code 把持有代码与 provider CLI 的机器作为 host/environment，桌面、浏览器、手机作为客户端连接一个或多个环境；每个 thread 可绑定独立 Git worktree。官方列出的 provider 包括 Claude Code、Codex、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx 与任意 ACP agent，见[用户指南](https://t3.codes/docs)。

T3 的远程能力有几层：

- **T3 Connect**：推荐方式，Clerk 身份 + 托管隧道；官方内部文档明确，常规 HTTP/WS 流量由客户端直连 environment 隧道主机名，**relay Worker 不在数据路径**，唯一例外是 automation webhooks 与可选 offline holding；使用 DPoP 绑定的一次性 bootstrap、mutual authentication、设备审批；Connect 会话 1 小时且不续期；可把 Connect 会话绑定的设备转为 direct pairing（`pairedOver: "t3-connect"`），以摆脱 Connect 不可用即失效的问题。见 [06_t3-connect.md](https://github.com/pingdotgg/t3code/blob/main/docs/internals/06_t3-connect.md)。
- **账号与额度**：免费 T3 Connect 账号最多连接 **3 台 host**（手机/浏览器不计），付费 T3 Chat 提升到 10 或 100 台；如果用户想尽量不依赖云账号，这是一个摩擦点。见 [remote-access v0.1.17](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/docs/user/remote-access.md)。
- **纯私网**：支持 LAN/Tailscale 直连配对，hosted web 需要 HTTPS 端点；自动学习 LAN/Tailscale 路由并按优先级切换，移动端按保存顺序尝试；可设 route failover 与跨机新线程负载均衡。配对会话活跃时保持登录，30 天不用需重新配对。
- **Desktop-managed SSH**：桌面端通过 SSH 在远端下载 runtime 到 `~/.t3/runtime` 并启动/复用 server、管理端口转发；文档限定远端为 **Linux 或 Apple Silicon macOS**，并要求 provider CLI 位于非交互登录 shell 的 `PATH`。若目标是 Windows 主机，SSH 方式不能直接照搬，需实测其他路径。
- **Linked environments**：两台机器可建立单向链接（可勾选双向），**不能链式链接**，30 天不活动过期。跨机委派/迁移都靠这一层，详见下节。

**两者的信任模型差异：**Paseo 是“A daemon 向 B daemon 发路由请求”，权限做交集；T3 Connect 是“设备直接连环境隧道”，relay 基本不碰业务数据，但控制面依赖 Clerk/Cloudflare。纯私网目标下，Paseo 的 SSH connected hosts 与 T3 的 LAN/Tailscale 直连都能绕开云；Paseo 更偏服务器联邦，T3 更偏客户端-环境直连。

## 四、任务交接消息与跨机委派

### Paseo：适合常驻自动化的消息语义

Paseo 内置编排工具默认开启，含 `create_agent`、`send_agent_prompt`、`list_agents`、`create_workspace`；跨机编排通过 `list_hosts` 取得目标 `serverId`，再传给 fleet 工具。远端必须已有仓库、目标 provider 可用，并显式指定 provider/model。`send_agent_prompt` 在目标 turn 进行中支持：

- `steer`：默认给 agent 调用者，边跑边改方向；
- `queue`：排队；
- `interrupt`：人类 shell 默认，打断重来。

这条语义比“只投递一条消息”更贴近长任务协作。另有 heartbeat/cron 定期向同一 agent 重发 prompt，schedule 调度；远程 agent 订阅持久化在源 daemon SQLite 中，重连与 daemon 重启后恢复。证据：[orchestration 文档](https://raw.githubusercontent.com/getpaseo/paseo/main/public-docs/orchestration.md)、[connected hosts](https://paseo.sh/docs/server/connected-hosts)、[CLI 文档](https://raw.githubusercontent.com/getpaseo/paseo/main/public-docs/cli.md)。

CLI 侧具备 `paseo run`、`paseo wait --json`、`paseo logs -f --json`、`paseo attach --json`（NDJSON）与 `--output-schema` 结构化输出；退出码区分成功(0)、参数/目标/daemon 错误(1)、认证交互(2)、取消(130)。这些足以作为外部脚本或自研调度器的稳定接口；`--output-schema` 不能与 `--no-wait` 同用。

### T3 Code：委派、迁移与外部 MCP 三件套

在 v0.1.17 中，Linked environment 被官方用于 `delegate_task`：父线程可把任务委派到 linked machine，子任务在目标主机作为普通线程运行，完成后唤醒父线程；父线程可只读实时观看，不必当前客户端直接配对目标。权限如下：子代理权限不超过父线程，也不超过链接的 access level；低于 Full access 时，链接代理只能修改自己发起的线程、跳过项目 setup；停止父线程会同时停止其委派子代理，归档父线程前需等待或取消活跃委派。见 [subagents v0.1.17](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/docs/user/subagents.md)与 [remote-access](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/docs/user/remote-access.md)。

T3 还提供“迁移线程”而非仅委派：`Continue on another machine` 可把线程的对话和代码一起搬到另一台已链接机器，搬运未推送提交、未提交修改和新文件；要求线程 idle。限制很具体：`No project` 目录最多 10,000 文件/目录、50 MiB；`.gitignore` 排除项、`.env` 变体、`node_modules` 留下；移动前需结束子代理且其线程留在原机；scheduled tasks 留原机并在下次运行关闭；远端若已 checkout 该分支、存在冲突或 LFS 未处理会拒绝或需推分支。见 [remote-access](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/docs/user/remote-access.md)。

对话入口还有：

- **Outside agents / MCP**：Claude Code、Codex、ChatGPT 或其他 MCP 客户端连接 T3 环境的 `/mcp`，读项目与线程、启动/发送/监控线程；工具分 Read only、Supervised、Full access 权限，登录 30 天有效。`delegate_task`、`create_threads`、`t3_worktree_handoff` 等工具**只对运行在 T3 Code 内部的 agent 生效**。见[outside-agents](https://raw.githubusercontent.com/pingdotgg/t3code/main/docs/user/outside-agents.md)。
- **Host 脚本**：`t3 thread start/send --wait/show/configure/list` 可直接驱动线程；`t3 thread send` 遇到等待问题的线程会回答问题而非排队新 turn。见同上。

**结论：**Paseo 的强项是 agent 间长期消息与 busy 状态控制，适合“常驻主机互相派活”；T3 的强项是委派加整线程迁移、worktree 交付与 MCP 外部自动化，适合“临时把任务或线程交给另一台机器”。但 T3 的跨环境委派仍有一串语义/呈现 issue（见第七节），用它承担关键编排前必须实测。

## 五、已有会话导入

**T3 Code** 的导入有最明确的官方说明：自动扫描 Claude Code、Codex、Pi 使用过的目录，导入近 30 天活跃会话；默认勾选近 30 天有至少 3 个会话的 Git 仓库。导入是 best-effort：保留第一条用户 prompt 和最近可见的用户/助手消息，最多 200 条，丢弃工具活动与附件；跳过空/损坏会话、大于 4 GiB 的文件、kept text/metadata 超过 32 MiB、记录数超过 100,000 的会话；每次每项目最多扫描 100 个会话/4 GiB，超量需回 Welcome 页继续。见 [welcome-page v0.1.17](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/docs/user/welcome-page.md)。

**Paseo** 官方 CLI reference 提供 `paseo import <id>`，别名 `paseo agent import <id>`，把已有 provider session 或 thread ID 导入为 Paseo agent；部分 provider 文档称可从终端 session 目录读取（如 Pi 的 `~/.pi/agent/sessions`）。证据：[CLI reference](https://paseo.sh/docs/reference/cli)、[Pi 文档](https://paseo.sh/docs/supported-providers/pi)。但导入边界问题不少：Claude 非默认 config dir 不可见（[#2005](https://github.com/getpaseo/paseo/issues/2005)）；自定义 Codex provider 的会话不在导入列表或错误落到 stock Codex（[#5381](https://github.com/getpaseo/paseo/issues/5381)）；目录已删除时导入报错（[#7371](https://github.com/getpaseo/paseo/issues/7371)）；外部 Codex CLI 后续更新不同步到已导入线程（[#773](https://github.com/getpaseo/paseo/issues/773)）；原客户端仍持有同一 session 时导入可能创建每轮都失败的重复 agent（[#8295](https://github.com/getpaseo/paseo/issues/8295)、[#12805](https://github.com/getpaseo/paseo/issues/12805)）；归档 Claude agent 后仍留在 Import session（[#10757](https://github.com/getpaseo/paseo/issues/10757)）。

**适用性：**若只想“把旧对话历史带过来继续”，T3 的损失边界写得清楚，更可预测；若要保留完整工具事件和附件，两者官方导入都不保证无损。Paseo 导入前尤其应先关掉原客户端中对同一 session 的持有，并核对 provider 配置目录。

## 六、手机端与插件 API：Paseo 明显领先

### Paseo 插件是可落地的多端扩展面

官方[插件快速开始](https://raw.githubusercontent.com/getpaseo/paseo/main/public-docs/plugins/index.md)、[插件 API](https://paseo.sh/docs/reference/plugins)和[plugins.md](https://github.com/getpaseo/paseo/blob/main/docs/plugins.md)给出完整契约：

- **项目结构**：`paseo-plugin.json`（`id`、可选 `name`/`icon`/`media`、`requirements.paseo` 与 `requirements.app` 语义化版本范围、`build` 准备命令）；`index.client.tsx` 运行在每个连接的 Paseo 客户端；`index.server.ts` 在 daemon 子进程运行；源码分 `client/`、`server/`、`shared/`。
- **能贡献什么**：React Native 屏幕与侧栏项、侧栏视图、workspace/agent 面板、文件面板、Command Center 动作与快捷键、slash 命令、composer pills/controls、外部附件源、设置页与主题、timeline 行转换、聊天页脚、通知与 tap 路由、daemon 侧 Zod RPC/事件流、生命周期 hooks、agent provider、usage sources、worktree managers。
- **跨端范围与约束**：客户端代码通过 React Native + React Native Web 跑在 **iOS、Android 与浏览器**，文档列出 `@getpaseo/plugin`、`/client`、`/client/ui` 等宿主模块；不能用 `div/span`、`className`、DOM 全局与 `localStorage`。iOS/Android 对未被宿主捕获的异步/事件异常会终止 app，必须按文档保持插件代码栈可识别；Android 单次发送超过 16 MiB 会被连接关闭，大文件需分片；`client.playAudio` 在设备本地播放；通知可送达 desktop/web/mobile。
- **主从与远端边界**：插件按 daemon 安装；同一 contribution 在多个 connected hosts 上存在时显示 host 选择器，不会在选中 host 离线时静默落到另一台；要调用另一台可由 `context.paseo.hosts.client("srv_...")` 创建受控 API 并在作用域内 dispose；切直连/relay 会重装客户端插件。
- **安全**：插件**不沙箱**。服务端代码与 `build` 准备命令以 daemon 用户权限执行，可访问文件、进程、凭据与网络；必需插件（required）启动失败会让 daemon 直接失败关闭。只应安装可信代码，且不要在日志里写凭据。
- **自动化与 SDK**：官方 SDK 暴露 `createAgent`、`listAgents`、`sendAgentPrompt`、`waitForAgent`、`closeAgent`，agent handle 使用稳定 ID，不直接暴露 daemon RPC；CLI/SDK 可复用。

这意味着你完全可以先在 Windows 主力机 daemon 上装一个插件，同时在桌面端和 Android 端提供同一套任务/审批/通知界面；不必自己维护 Electron 与 Android 两套 UI。

### T3 Code：产品内建能力强，但第三方插件 SDK 尚无可用证据

官方 [T3 Code 文档索引 llms.txt](https://t3.codes/docs/llms.txt) 没有第三方插件或扩展 SDK 条目；能找到的是：

- **Custom frontends on desktop**：只支持 desktop，通过 `View → Use Custom Frontend…` 信任 Vite 开发服务器或构建目录；本质是换整个 Web 前端，运行在桌面权限下，需要自己维护 fork 与 bridge 兼容；不能给手机添加 UI。见[custom-frontends](https://t3.codes/docs/custom-frontends)。
- **MCP servers & skills**：在 `settings.json` 加 MCP server/hide skills，属于 agent 工具面，不是应用插件 UI。见 [MCP and skills](https://t3.codes/docs/tools)。
- **Workflows、`t3.json` actions、Outside agents/MCP**：可用于自动化、仓库脚本和外部程序驱动，但不是“安装进 App 的第三方扩展”。
- **Extension SDK 方向**：PR [#13819](https://github.com/pingdotgg/t3code/pull/13819) 标题为 `feat(extensions): add extension SDK and runtime packages`，描述 “Panels currently require an app fork. This adds the extension authoring SDK...”；RFC [#6419](https://github.com/pingdotgg/t3code/issues/6419)、早期 issue [#1582](https://github.com/pingdotgg/t3code/issues/1582) 也表明社区需求存在，讨论 [#31472](https://github.com/pingdotgg/t3code/discussions/31472) 的可见摘要甚至直言 “With no extension API, I ended up patching the installed app bundle”。**但我未能核实 #13819 的最终合并状态及对应发布版本**，不能把其当作 v0.1.17 已可用 API。

手机端本身是 Expo 原生工程（`apps/mobile`，需 Dev Client，原生依赖改动影响 OTA fingerprint），产品级移动功能如推送、Live Activity、主屏小组件是内置能力，不是可安装第三方插件。所以若你的核心诉求是“写一个插件同时增强 PC 和安卓”，**T3 Code 目前只适合 fork 或通过 MCP 外挂，不适合作为插件平台**。

## 七、故障、已知问题与反驳证据

以下 issue **只核实到标题/摘要，未逐个确认在 v0.22.1 / v0.1.17 中是否已修复**，不应直接当作当前必现缺陷；但它们明确提示了验收场景。

### 对 Paseo 结论的反驳与风险

- **手机后台/relay 稳定性**：Android 走 relay 后台约 30 秒后连接静默不关闭（[#9147](https://github.com/getpaseo/paseo/issues/9147)）；高延迟 relay 下 Android 聊天 UI 无响应（[#3162](https://github.com/getpaseo/paseo/issues/3162)）；relay 在 turn 结束前断开导致完成后仍显示流式（[#9402](https://github.com/getpaseo/paseo/issues/9402)）；后台返回重连约 1 分钟（[#8826](https://github.com/getpaseo/paseo/issues/8826)）；切换 App 后 host 连接断开（[#8877](https://github.com/getpaseo/paseo/issues/8877)）。这些标题多指 relay，但你的 Windows 主力 + Android 恰好是最需要测的组合。
- **插件与 relay/iOS 的组合风险**：iPhone/iPad 在 daemon 打开 **Enable plugins** 后无法连官方 relay（[#10365](https://github.com/getpaseo/paseo/issues/10365)）；iOS 重连后插件页面显示 “This plugin surface is unavailable.”（[#7088](https://github.com/getpaseo/paseo/issues/7088)）。这直接反驳“插件在所有客户端都无痛”，即使你的手机是 Android，也应把插件开关、重连、切直连/relay 纳入回归。
- **不租服务器的代价**：iOS 在 `relay.enabled: false`、仅 Tailscale 直连时没有推送（[#11517](https://github.com/getpaseo/paseo/issues/11517)）。若想完全无私网穿透或公网 relay，又能后台收通知，需接受自建 relay、常驻 VPN 或降低手机实时性预期。
- **连接选择**：有 issue 指出连接选择器拿“忙碌心跳 RTT”与“空闲探测”比较，可能让可用但繁忙的连接输给备用路线（[#9149](https://github.com/getpaseo/paseo/issues/9149)）。

### 对 T3 Code 结论的反驳与风险

T3 v0.1.17 文档已把跨机委派与线程迁移写得相当完整，不能以“早期只能单机”否定它；但下列问题显示跨机链路仍有大量边角：

- Linked environment 委派的任务可能从 sidebar 隐藏、或在使用 `t3_thread_launch` 的 `delegatedFrom` 时从父级 Lineage 面板缺失，issue 指向 `apps/server/src/peer/RemoteDelegation.ts:274`（[#27004](https://github.com/pingdotgg/t3code/issues/27004)）。
- 跨 linked machine 时 agent 会要求“移动线程”而不是委派（[#49749](https://github.com/pingdotgg/t3code/issues/49749)），引用 `packages/provider-core/src/server/orchestrationInstructions.ts:21`。
- `t3_thread_list` 在 `includeSubagents:false` 时仍列出 linked environment 委派任务且漏 `delegatedFrom`（[#36956](https://github.com/pingdotgg/t3code/issues/36956)）；把 delegated child 放进 `pendingBackgroundTasks`，但 item id 被 `task_status`/`task_cancel` 拒绝（[#49227](https://github.com/pingdotgg/t3code/issues/49227)）。
- 完成的远程任务可能作为独立线程重新出现，涉及时机和 mobile-nitro（[#49503](https://github.com/pingdotgg/t3code/issues/49503)）；委派到 linked environment 的任务在父机不显示其问题/审批（[#26527](https://github.com/pingdotgg/t3code/issues/26527)）；预览标签页在手机与自动化中不可见（[#23015](https://github.com/pingdotgg/t3code/issues/23015)）。
- 安全语义提醒：agent 消息中提及 skill 可能被当作类似用户输入运行（[#24667](https://github.com/pingdotgg/t3code/issues/24667)），插件/跨机代理权限设计必须最小化。

**我的判断没有改变：**T3 的跨机功能是真实存在的，不是空头承诺；但“能委派”与“手机端、任务状态、MCP 语义、审批路径全部一致”是两回事。Paseo 也有移动端稳定性账要还。两者都只能通过你自己的验收用例定胜负。

## 八、同类项目补充

| 项目 | 事实与许可证 | 对你的价值与缺口 |
|---|---|---|
| **Happy / Happy Coder**（slopus/happy） | [仓库](https://github.com/slopus/happy)，[MIT](https://raw.githubusercontent.com/slopus/happy/main/LICENSE)，Copyright 2026 Happy Coder Contributors；官方描述为用现有订阅统一编排 Claude、Codex、Grok，端到端加密移动 App；有独立 [happy-server](https://github.com/slopus/happy-server) 与[自托管指南](https://happy.engineering/docs/guides/self-hosting)，默认云 relay | 手机远程控制体验与加密通信值得借鉴，自托管可避免租服务器以外的问题；但社区讨论 [#680](https://github.com/slopus/happy/discussions/680) 明确指出 **API keys 并非端到端加密**（会话内容才用 `machineKey` AES-256-GCM），且未发现其具备 Paseo 式多机路由/插件 SDK；更适合作为移动端 UX 备选而非插件底座 |
| **Vibe Kanban**（BloopAI/vibe-kanban） | [仓库](https://github.com/BloopAI/vibe-kanban)，[Apache-2.0](https://raw.githubusercontent.com/BloopAI/vibe-kanban/main/LICENSE)；[官方公告](https://www.vibekanban.com/blog/shutdown) 2026-04-10 宣布公司停止运营，项目转社区维护，远程服务保留 30 天后移除并转为完全本地架构 | 有 Kanban/agent 编排与历史社区，但商业主体已退出、云端协作服务被移除，不建议作为你未来 1-2 年的跨机/插件底座 |
| **Crystal / Nimbalyst**（stravu/crystal） | [仓库](https://github.com/stravu/crystal)，MIT；桌面端在独立 Git worktree 中并行跑 Codex/Claude Code，项目已更名 Nimbalyst | 适合借鉴 worktree 与并行会话 UX；跨主机路由、手机扩展与插件 API 未证实，不纳入主选型 |

## 九、可执行取舍建议

1. **主路线（推荐）**：Windows 主力机作为 Paseo daemon + 主开发环境；Linux 第二台装 Paseo daemon，通过 Tailscale/WireGuard 私网 + `paseo host add ssh://...` 注册为 connected host。先在 `relay.enabled: false` 下跑通私网直连，再决定是否启用 relay。插件只在 Paseo 上投入：一个 TypeScript 项目同时贡献 `index.server.ts` 与 `index.client.tsx`，覆盖 Windows 桌面与 Android；服务端做权限/任务状态，客户端只做展示与操作。
2. **T3 Code 作为对照与备选**：Windows 与 Linux 都装 v0.1.17，先在 LAN/Tailscale 直连配对，再试 linked environments。若你更看重“线程带代码迁移到另一台继续跑”、PR/review/worktree 工作流，且不急着写界面插件，T3 可能比 Paseo 更顺手；若确认 #13819 对应能力已发布并稳定，再重新评估。
3. **不建议**：现在就把插件系统建在 T3 的 fork 上。Custom Frontend 只覆盖桌面，fork 要持续追上游快速版本；MCP 能补自动化，但补不了手机 UI。也不建议一开始同时维护 Paseo 插件和 T3 fork 两条产品线。
4. **不租服务器的现实取舍**：两台电脑同私网/VPN 下两者都能直连；手机在外网时，Paseo 需自建 relay 或常连 VPN，T3 Connect 可用免费 3 host 但依赖云账号并可能涉及 T3 Chat 付费额度。若“绝不依赖公共云”是硬约束，就接受手机只在 VPN 内工作，并把推送需求降级。

## 十、可证伪用例清单

| 用例 | 操作 | 通过标准 / 可证伪条件 |
|---|---|---|
| **A. 私网跨机路由** | Paseo 注册 Linux connected host；`list_hosts` 后带 `serverId` 调 `create_agent`，显式指定远端已装 provider/model；再试 A→B→C | 通过：不启用 relay 也能在远端建 agent、改文件、回传日志；失败：依赖公网 relay、远端 provider 不可用，或 B→C 可通（与 one-hop 文档不符，需重新评估安全模型） |
| **B. 忙碌交接语义** | 目标 agent 正在跑长 turn 时，分别用 `steer`、`queue`、`interrupt` 发消息 | 通过：三种语义在时间线中行为可区分且不丢消息；失败：消息重复、被吞、顺序错乱或触发非预期重启 |
| **C. 手机后台与直连稳定性** | Android 直连私网 Paseo，跑长任务；熄屏、切后台 30 秒/5 分钟、切换 App；再切一次 relay 对照 | 通过：重连 < 你设定阈值，最终 turn 状态正确，不出现“已完成但一直转圈”；失败：需强杀重开/重复发送才恢复。对照 issue #9147/#8826/#9402/#8877 |
| **D. 插件多端与异常** | 最小插件加一个 RPC、一个屏幕、一条通知；分别在 Windows 桌面与 Android 验证；测试断网重连、直连↔relay、上传 20 MiB 载荷、插件内抛异步异常、旧 App 版本 | 通过：两端均显示、版本不兼容有明确提示、断网不误落其他 host、Android 不崩溃或可知限制；失败：插件不加载、崩溃、切换连接后状态丢失。对照 [插件 API](https://paseo.sh/docs/reference/plugins) 与 issue #10365/#7088 |
| **E. 会话导入** | 各取一条 Claude Code、一条 Codex 旧会话，在 Paseo 与 T3 中导入，同时保留原客户端持有会话 | 通过：消息顺序、首条 prompt 与最近上下文正确，续聊不报 writer 冲突；失败：丢失你认为必要的工具调用/附件、或每轮报 session 被占用。T3 上限见官方 Import limits；Paseo 对照 #8295/#12805 |
| **F. T3 跨机委派与迁移** | 建双向 linked environments；从 Windows 委派到 Linux 并观察父/子线程、侧栏、Lineage、手机端审批；再迁移一个 idle 线程（含未提交文件），再测超 50 MiB 或含 `.env`/子代理线程 | 通过：委派子任务在 PC 与手机可见、可审批、`task_status`/`task_cancel` 可管理，迁移后代码与对话在目标机可续跑，限制场景明确拒绝；失败：子线程隐身、状态误报、迁移后丢未提交文件或静默跳过。对照 T3 issues #27004/#36956/#49227/#49503/#26527 |
| **G. 安全边界** | 用最低权限客户端/插件尝试越权修改非自己线程、读取他机文件；撤销父连接后检查现有 routed channel 是否被切断 | 通过：权限交集生效、撤销立即断链、日志无凭据；失败：可横向访问未授权环境或凭据出现在插件日志 |

**必须继续跟踪的未知项：**T3 #13819 扩展 SDK 的合并/发布状态与 API 可用性；两项目 issue 在最新 release 中的修复状态；Paseo 对各 provider 导入的精确完备度；T3 在 Windows 主机上的 SSH/远程 runtime 支持；以及在你具体硬件、网络与 provider 账号下的真实延迟、CPU、内存和稳定性。以上均不能由公开文档替代实测。