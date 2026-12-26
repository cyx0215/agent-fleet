# Android 真原生开源控制端与替代品调研报告

**检索日：2026-12-21**。本轮只依据公开仓库、README、发布说明与官方文档；**未安装、未运行、未做性能或稳定性实测**。文中的“支持”指文档或代码中存在实现证据，不等同于本场景验证通过；“未知”表示公开一手材料不足。

## 结论先行

- **若“Android 真原生”是硬约束，且可以接受 AGPL：优先评估 Kettu。** 它是本轮唯一同时给出 Kotlin + Jetpack Compose Android、跨电脑统一会话、直连/Tailscale/自托管 relay、Git worktree 与多代理工作流的项目；但 Android 仍是 `v0.0.38` 的早期版本，且导入既有会话、稳定性和性能尚未证实。
- **若更看重 MIT、跨 PC 编排、跨代理委派与代码复用：Happier 功能最贴合。** 但它明确使用 Expo + React Native，不是 Kotlin/Compose 原生 UI；同时是较大的 monorepo，轻量性一般。
- **若坚持 MIT + 真原生 Android，目前没有单一项目同时满足全部需求。** Happy 是最直接的原生 Android 基座，但跨 PC 多代理协作能力未被官方材料证实；HAPI 原生且更贴近 CLI，但为 AGPL，Android 客户端功能也少于 Web；OpenCode 官方移动端是 MIT + 原生，但只服务 OpenCode。
- **追求轻量直连、可先用起来：Sozoro（原 CC Pocket）值得小范围试用。** MIT、手机直连电脑、不经过项目方服务器、支持 Tailscale、Git 与 worktree；但 Android 是 Flutter，不是 Kotlin 原生，且未证实跨代理/跨主机协作。
- Happy Agent 是运行时/daemon，不是手机控制端；Remote Code 只有 iOS/iPadOS + macOS；Omnara 已转向自托管托管代理平台，均不满足本场景核心诉求。

## 一、判定口径

1. **原生**：Android 主体为 Kotlin/Compose（或至少非 WebView 壳）；Flutter、React Native/Expo 单列，称为“跨平台原生编译”而非 Kotlin 原生。
2. **承诺与实现分开**：以 README、构建文件、模块路径和发布说明为准；营销性“native”与代码栈冲突时，以代码栈为准。
3. **单机/跨机**：只有明确出现多主机、多 runner、machines 或 handoff 才记为跨机；仅有“多会话”不算。
4. **版本/日期**：优先采用最新发布标签与 `package.json`；未能确认的移动端版本明确写“未知”。

## 二、总表

| 项目 | 检索版本/日期 | 许可证 | Android 实现 | 跨 PC/委派 | 主要缺口 |
|---|---|---|---|---|---|
| [Kettu](https://github.com/KettuAI/android) | Android v0.0.38，2026-12-20 | AGPL-3.0（含例外） | Kotlin + Compose | 多电脑收件箱、Swarm、worktree、自托管 relay | 预 1.0、功能面大、AGPL、导入会话未证实 |
| [Happier](https://github.com/happier-dev/happier) | app 0.2.29；检索日 2026-12-21 | MIT | Expo/React Native | 多机器 daemon、跨代理子代理、handoff、worktree | 非 Kotlin 原生、较重、移动端版本未单列 |
| [Happy](https://github.com/slopus/happy) | iOS 2026.12.5 (194)，2026-12-17；Android 版本未知 | MIT | Kotlin + Compose | 跨机编排与代理互发未证实 | 自托管服务端源码不完整、需自行补编排 |
| [HAPI](https://github.com/tiann/hapi) | v0.37.3，2026-12-07 | AGPL-3.0 | Kotlin + Compose | Hub + 多 Runner、会话 handoff | 跨代理委派未证实、Android 功能少于 Web、商店版付费 |
| [Paseo](https://github.com/getpaseo/paseo) | stable 0.21.5，2026-12-15；nightly 0.22.2 | Apache-2.0 | Expo/React Native | 多代理、worktree、跨 provider 发起/消息 | 非 Kotlin 原生、体系较重 |
| [Sozoro](https://github.com/K9i-0/sozoro) | Android 1.239.1+419，2026-12-20 | MIT | Flutter | 单 Bridge 直连；跨代理未证实 | 仅 Claude/Codex/Antigravity、无统一多机编排 |
| [OpenCode Mobile 官方](https://github.com/anomalyco/opencode-mobile) | Android 0.9.13，2026-12-21 | MIT | Kotlin + Compose | 多 server 切换；仅 OpenCode | 单代理、非跨代理调度器 |
| [Happy Agent](https://github.com/slopus/happy-agent) | v2026.12.4，2026-12-18 | MIT（部分 Apache-2.0） | 无手机端 | 本机 daemon/runtime | 不是控制端 |
| [Remote Code](https://github.com/ardasnturk/remote-code) | v1.9.1，2026-12-11 | MIT | 无 Android | iOS/macOS 单生态 | 不适用 |
| [Omnara](https://github.com/omnara-ai/omnara) | 最近推送 2026-12-19；版本未知 | Apache-2.0 | 无专用 Android 控制端 | 自建 Go/Postgres/Redis 平台 | 不接管本地 CLI 会话 |

## 三、项目细评

### 1. Kettu（Kettu for Android / Kettu 桌面端）

**官方 URL**：<https://github.com/KettuAI/android>、<https://github.com/KettuAI/Kettu>、<https://github.com/KettuAI/relay>。  
**版本/许可证**：Android `v0.0.38`（2026-12-20）；AGPL-3.0，附应用商店分发与 Android SDK 例外。

**已实现证据**：

- Android 模块文档：`:kettu-kit` 为纯 Kotlin 核心，使用 Noise_IK/IKpsk1、直接 TCP、WebSocket relay 与固定证书的自托管 relay；`:app` 为 Jetpack Compose + Material 3，`sh.kettu.android`、`minSdk 26`。见 [docs/development.md](https://github.com/KettuAI/android/blob/main/docs/development.md)。
- Android README 明确列出：跨所有电脑/开发服务器的统一收件箱、实时流与审批、Composer、Bots、工作流画布、Git diff、VT100 终端、子会话、远程设备、Routines；并支持局域网/VPN/Tailscale 直连或[自托管 relay](https://github.com/KettuAI/android#privacy--end-to-end-encryption)。
- 桌面端 README 列出 49 个 agent、自动 Git worktree、上下文 handoff、fork、mid-turn steering、自托管 relay 与 headless daemon；`v0.0.38` 发布说明还提到 Swarm 私信经 `sessions.queue` 路由，以及 multi-host 修复。见 [Kettu README](https://github.com/KettuAI/Kettu) 与 [v0.0.38 发布说明](https://github.com/KettuAI/android/releases/tag/v0.0.38)。

**适用性**：本轮最接近“真原生 Android + 2–3 台电脑统一调度 + 不租服务器 + 人工审核门禁”的项目。人类审核门禁、worktree 与 Git 面板可支撑“独立分支、人工合并”。  
**缺口/风险**：Android 版本号仍为 `0.0.x`，功能面大且发布频繁，轻量性存疑；AGPL 对闭源再分发不友好；README 未明确证明可导入现有 Claude Code/Codex/OpenCode 历史会话；Swarm 能否跨不同 PC、不同 provider 任意委派仍属未知。**若允许 AGPL，建议作为第一验证对象。**

### 2. Happier（happier-dev/happier）

**官方 URL**：<https://github.com/happier-dev/happier>；**版本**：`apps/ui` 包 `0.2.29`，检索日 2026-12-21；**许可证**：MIT。

**已实现证据**：

- README 明确支持：多机器 daemon；在一个列表查看所有机器上的并行会话；Claude 调用 Codex 等[跨代理子代理](https://github.com/happier-dev/happier#readme)；会话中切换代理并保留 id、历史和设置；会话 handoff；Git worktree、diff 批注；队列与 steer；`happier mcp serve`；自托管 relay；端到端加密。
- [apps/ui/package.json](https://github.com/happier-dev/happier/blob/dev/apps/ui/package.json) 显示 Expo 54、React Native 0.81.5、`expo run:android`，以及 Tauri 桌面构建脚本。**故 Android 是 React Native/Expo 应用，不是 Kotlin/Compose 原生。**
- 发布文档确认 stable/dev 通道，dev 可为 nightly；并给出 [self-host 文档](https://docs.happier.dev/self-hosting/self-host-runtime)。

**适用性**：功能覆盖度最高，尤其是跨 PC 编排、跨代理委派、会话切换、Git worktree 和 MCP；MIT 便于二次开发。  
**缺口/风险**：移动端非原生 UI；TypeScript monorepo + daemon + relay + 多端同步带来的复杂度与资源占用不低；`0.2.x` 仍偏早期；移动端具体版本号未单列。**若“Kotlin 原生”可降级为“可接受的跨平台原生 App”，Happier 是最省功能自研的起点。**

### 3. Happy 与 Happy Agent

**官方 URL**：<https://github.com/slopus/happy>、<https://github.com/slopus/happy-agent>；**许可证**：均以 MIT 为主。  
**版本**：Happy 最新可见 iOS 发布 `2026.12.5 (194)`（2026-12-17），Android 版本未核实；Happy Agent `v2026.12.4`（2026-12-18）。

**Happy 证据**：

- 根仓库含 `packages/happy-android`、`happy-ios`、`happy-cli`、`happy-server-self-host` 等；[Android 构建文件](https://github.com/slopus/happy/blob/main/packages/happy-android/app/build.gradle.kts)启用 Kotlin Compose 插件，release applicationId 为 `com.ex3ndr.happy`，确属 Kotlin + Compose 原生。
- [自托管 README](https://github.com/slopus/happy/blob/main/packages/happy-server-self-host/README.md) 称 `happy server` 使用内嵌 PGlite、本地文件上传，无需 Postgres/Redis/S3；但同页说明服务端核心 `packages/happy-server` 是私有包，本仓库包只是发布壳，构建产物不入库。**因此“自托管可用”成立，“服务端全源码开源可审计/可复用”不成立。**

**Happy Agent 证据**：README 定位为 headless daemon/runtime，不是手机客户端；可运行自有 agent loop，也可将 loop 交给 Claude Code、Codex CLI、OpenCode、ACP agents；支持持久化会话、goals、review、Docker、MCP，默认启用 Happy sync，可在配置中关掉。

**判断**：Happy 是 MIT + 真原生 Android 的干净基座，适合复用原生 UI 与 CLI 包装；但官方材料未证实跨 PC 多代理委派、worktree 门禁、历史会话导入。Happy Agent 可补运行时/自动化，但不是控制端，也不是跨机调度器。**选择 Happy 意味着要自己补一层编排与 Git 流程。**

### 4. HAPI（tiann/hapi）

**官方 URL**：<https://github.com/tiann/hapi>；**版本**：`v0.37.3`（2026-12-07）；**许可证**：AGPL-3.0。

**已实现证据**：

- [Android README](https://github.com/tiann/hapi/blob/main/android/README.md)：Kotlin + Jetpack Compose，`run.hapi.companion`，minSdk 26，Gradle 8.14.2、Kotlin 2.1.21；原生客户端独立于 Web，与 Web 共用客户端契约。
- [native apps 指南](https://github.com/tiann/hapi/blob/main/docs/guide/native-apps.md)：Hub 保存历史，agent 在 CLI/Runner 机器执行；可让多个 Runner 上线并在 App 中选择机器、目录、agent 新建会话；支持配对多个 Hub；原生 App 商店版付费，也可按 README 自构建；支持复制/粘贴式会话 handoff，以及需要 Codex ≥0.154.0 的共享 Codex 会话。
- 同一文档明确 Android **没有**远程终端、fork、rewind、整会话 JSON 导出等 UI，实时听写/语音助手/Work Graph 也仅在 Web；Android 有文件、Git 状态和 diff 阅读、分享入口、搜索、审批、排队等。

**适用性**：CLI-first、本地优先、原生 Android、多 Runner 多机；80% 功能在 CLI/手机即可完成，Web 补缺。  
**缺口/风险**：AGPL；Android 端功能并非与 Web 等权；官方原生 App 是付费下载（虽可源码自建，但推送配置另需处理）；未证实跨代理互发消息/委派，且自动合并或测试门禁未见。**适合接受 AGPL、重 CLI 工作流、可接受 Android 少部分高级功能的人。**

### 5. Paseo（getpaseo/paseo）

**官方 URL**：<https://github.com/getpaseo/paseo>；**版本**：stable `0.21.5`（2026-12-15），nightly `0.22.2`（2026-12-20），main 的 app 包 `0.22.1`；**许可证**：Apache-2.0。

**已实现证据**：

- README 描述：多 agent；每个 agent 独立 worktree；跨 provider 互发消息、创建 worktree、启动 agent；MCP server；CLI 的 `paseo run --worktree`、`ls`、`attach`、`send`；可选 E2E relay，或通过 TCP/Tailscale/VPN 直连；模块含 `packages/server`、`packages/app`、`packages/cli`、`packages/desktop`、`packages/relay`。
- [packages/app/package.json](https://github.com/getpaseo/paseo/blob/main/packages/app/package.json) 使用 Expo 57、React Native 0.86.3，带 Android/iOS/Web 构建脚本；桌面 README 指向 Electron。**移动端不是 Kotlin 原生。**
- 2026-12 的发布说明多次出现 `Import Session` 预览与修复，说明已有会话导入入口，但各 agent 覆盖度未知。

**判断**：若只看功能，Paseo 与 Happier 一样完整，且 Apache-2.0 更宽松；但移动端为 Expo/RN、桌面为 Electron，整个体系偏重。**适合接受跨平台栈、重视功能完整与许可证宽松的团队。**

### 6. Sozoro（原 CC Pocket，K9i-0/sozoro）

**官方 URL**：<https://github.com/K9i-0/sozoro>；**版本**：Android `1.239.1+419`（2026-12-20），Bridge `1.160.1`；**许可证**：MIT。

**已实现证据**：

- README（从 `K9i-0/ccpocket` 读取）称其为“self-hosted, mobile-first ADE”：Bridge 运行在 Mac/Linux/Windows（Linux/Windows 标注实验性），手机通过二维码、保存的主机或 Tailscale 直连；会话流量不经过 Sozoro 服务器；可继续 CLI 会话，支持 Git worktree、文件浏览、diff、stage/commit/push/revert、离线消息重发。
- 开发段明确为 `apps/mobile && flutter pub get`，故手机端是 **Flutter**；支持 Codex、Claude、Antigravity 三种 CLI。
- 注意：Claude 默认走 `ANTHROPIC_API_KEY`，要用订阅需显式设置 `BRIDGE_ALLOW_CLAUDE_OAUTH=1`，README 称因 Anthropic 官方指引对该架构范围不明确。

**适用性**：MIT、轻量、直连不租服务器、最贴近“沿用现有 CLI + 现有会话 + Git 手工操作”。  
**缺口/风险**：Flutter 而非 Kotlin 原生；无跨代理协作/跨 PC 统一收件箱证据；不支持 OpenCode；Claude 订阅认证有额外限制；稳定性与长期维护风险未评测。**若可以放弃 Kotlin 原生和跨代理自动委派，它是低门槛的私有直连方案。**

### 7. OpenCode 移动端

- **官方**：[anomalyco/opencode-mobile](https://github.com/anomalyco/opencode-mobile)，MIT；Android `0.9.13`（2026-12-21）。README 明确 `android/` 为 Kotlin + Jetpack Compose + Gradle，应用连接自建的 `opencode serve`，支持启动会话、实时跟随、回答权限/问题、查看变更，可配对多个 server。**只支持 OpenCode，不是跨代理调度器。**
- **非官方**：[opencode-mobile/opencode-mobile](https://github.com/opencode-mobile/opencode-mobile)，GPL-3.0（含 Firebase 链接例外），Android `1.6.0`（2026-12-14）；同为 Kotlin + Compose，支持连接带密码的 opencode server，建议 Tailscale 访问。功能相似，许可证更严格。

### 8. 不适用或需排除的对象

- **Remote Code**（[ardasnturk/remote-code](https://github.com/ardasnturk/remote-code)，MIT，`v1.9.1`，2026-12-11）：README 与发布说明明确是 macOS 15+ 与 iOS/iPadOS 18+，驱动 Mac 上的 Claude Code、Codex、Gemini CLI；**没有 Android，也没有 Windows/Linux**，与本场景不匹配。
- **Omnara**（[omnara-ai/omnara](https://github.com/omnara-ai/omnara)，Apache-2.0）：当前 README 定位为“open-source managed agent platform / Claude Managed Agents 替代品”，架构为 Go 后端 + Postgres + Workers + Redis + `omnarad`，以 Docker Compose 自托管。它运行自己的 agent loop，不以“接管本机现有 Claude Code/Codex 会话”为主，当前 README 也未把手机客户端列为核心入口；**不适合直接满足本场景**。
- **Happy Agent**：单独使用不构成控制端，只能作为补 runtime 的组件。

## 四、面向该场景的取舍建议

### 方案 A：Kettu——硬性真原生 + 多机私有部署的首选

- 在 Windows 主力机和另外 1–2 台 Linux/Windows 上装 Kettu 桌面端/headless daemon，手机装 Kotlin 原生 Android 客户端；全部接入同一 Tailscale 私网，优先直连，失败再启用自托管 relay（可放在常驻 Windows 主机或内网机器）。
- 用独立 worktree + 人工 review 门禁保证分支隔离；自动测试和禁止自动合并应通过仓库约定、agent 指令与 CI 强制，不要假设产品自带完整门禁。
- 前置条件：法务/合规接受 AGPL；接受 `0.0.x` 的快速迭代风险；先验证 Android 端能否真正完成跨机新建、审批、diff 审核与终端操作。

### 方案 B：Happier——可接受 Expo/RN、重视功能与 MIT 的首选

- 在常驻 Windows 主机上自托管 relay，三台 PC 各跑 daemon；Android 通过 Play/APK 安装；用其 machines、跨代理 subagent、会话 handoff、worktree、队列/steer、MCP 功能直接覆盖全部关键工作流。
- 代价是放弃“Kotlin/Compose 原生 UI”的纯洁性，并承担 TypeScript 大仓库的复杂度；上线前重点压测 Android 端的滚动、流式输出和内存。

### 方案 C：MIT + 真原生但需自研编排

- **Happy**：复用 Kotlin Android 客户端与 CLI，补齐多机编排/MCP 调度与 Git 门禁；注意自托管服务端核心不开源。
- **HAPI**：如果接受 AGPL、希望 Hub + Runner + 原生 Android + 中文界面，可直接做小规模试点；但 Android 高级功能缺口需用 Web 补齐。
- **Sozoro**：若愿意放弃 Kotlin 原生与跨代理协作，可作为最轻量的直连方案，后续再评估用其 MIT 代码扩展多主机与多代理。
- **OpenCode Mobile 官方**：只在 OpenCode 是唯一主力代理时值得考虑；MIT + 原生 + 简洁，但不解决 Claude Code/Codex 统一调度。

**综合排序**：

1. 硬性 Native Android、跨机、自托管、可接受 AGPL：**Kettu**；
2. 功能完整、MIT、可接受 Expo/RN：**Happier**；
3. Native Android + MIT 但需补编排：**Happy**；
4. Native Android + CLI 粘性 + 可接受 AGPL：**HAPI**；
5. 轻量单机直连：**Sozoro**；
6. 单 OpenCode 专用：**OpenCode Mobile 官方**。

## 五、可证伪验证用例

1. **跨 PC 委派**：在 Windows 主机的 Codex 会话中让子代理把任务发给 Linux 上的 Claude，要求返回摘要与改动链接；重启两端 daemon 后重查任务状态。若必须人工复制或不能跨主机，跨代理委派不成立。
2. **手机与桌面等权**：Android 在仅连 Tailscale 的条件下，新建两台不同电脑上的 worktree 会话、切换权限模式、审批一次工具调用、中途 steer；桌面端应看到同一会话与同一状态。若 Android 不能创建/控制其中任一环节，则“等权”不成立。
3. **不租服务器**：断开公网、只保留 Tailscale/LAN，验证控制链路可用；同时在网关抓包确认会话内容不经过第三方 relay。若直连模式不可用，则必须自托管 relay。
4. **既有会话导入**：分别准备 Claude Code、Codex、OpenCode 的真实历史会话，检查导入后消息、工具调用、会话 ID、继续输入与终端恢复是否一致；任何一项丢失即判导入不达标。
5. **Git 隔离与人工合并**：让两个代理在同一仓库、同一文件上各自在独立 worktree 修改并跑测试；确认主工作区不被污染、无自动合并、最终由人选择分支合并。
6. **故障恢复**：在流式输出和待审批状态下杀 daemon、切 Wi-Fi/Tailscale，恢复后检查是否重复消息、丢审批、丢队列或卡死。
7. **性能基线**：记录 Android 冷启动、首条流式消息延迟、长会话（200+ 消息）滚动帧率与内存；以同一手机对比 Happy/HAPI/Kettu/Happier，验证“轻量与高性能”宣称。
8. **许可证合规**：模拟向同事分发修改后的 APK/服务端。Kettu、HAPI、非官方 OpenCode Mobile 需确认 AGPL/GPL 源码提供与例外条款；不能合规即应排除。

## 六、仍属未知或未证实

- Happier 的 Android 具体发布版本、实际内存/启动性能；Happy 的最新 Android 版本；HAPI 官方商店 Android 版与源码版的版本对应关系。
- Kettu 能否导入既有 Claude Code/Codex/OpenCode 历史会话；其 Swarm/消息板能否真正跨不同 PC 和不同 provider 进行代理间委派。
- Happy、HAPI、Sozoro 的跨 PC 代理互发消息能力，以及三者是否提供测试门禁和防自动合并机制。
- 所有项目的真实稳定性、性能、推送时延、端到端加密实现细节，本轮均未实测，需以第 5 节用例验收后再决策。