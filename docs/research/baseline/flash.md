# 多机编码代理控制面调研（截至 2026-12-21）

## 结论

在 2–3 台个人电脑、Windows 常驻、Android 功能对等、允许私有组网且尽量免公网服务器的条件下，**首选 Paseo 0.22.1，T3 Code v0.1.17 为强备选**。HAPI 适合作“导入旧会话＋同 Hub 派工”的参照，Happy 偏手机远控，Vibe Kanban 只适合作单机 worktree/审查参照。

共同短板是：远程查看和控制已较成熟，**跨机可靠派工仍年轻**。生产上应让 Git 分支、提交和 PR 成为唯一事实源，平台消息只作触发器；否则断链或重启后容易留下“不知道任务是否已执行”的灰区。

## 版本、许可证与可复用部分

| 项目 | 版本/许可证 | 可复用模块或路径（官方仓库） | 一手来源 |
|---|---|---|---|
| Paseo | v0.22.1，2026-12-19；Apache-2.0，LICENSE 为定制声明，第三方组件除外 | `packages/{server,protocol,client,app,desktop,cli,plugin,relay}`；`docs/connected-hosts.md` 说明主机注册、权限和恢复 | [发布版](https://github.com/getpaseo/paseo/releases/tag/v0.22.1)、[Connected hosts](https://paseo.sh/docs/server/connected-hosts)、[架构](https://github.com/getpaseo/paseo/blob/main/docs/architecture.md) |
| T3 Code | v0.1.17，2026-12-19；MIT | `apps/server/src/orchestration-v2/{Orchestrator,EventSink,EffectWorker}.ts`、`apps/server/src/peer`、`packages/{provider-core,client-runtime,contracts,source-control-core}` | [发布版](https://github.com/pingdotgg/t3code/releases/tag/v0.1.17)、[远程访问](https://t3.codes/docs/remote-access)、[内部架构](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md) |
| Happy | Desktop/Agent v2026.12.4；原 CLI 1.2.5；MIT | `packages/happy-agent-modules/sources/peerMessaging`、`packages/{happy-wire,happy-server,happy-android}`；跨机 peer 配置见 recipe | [Desktop](https://github.com/slopus/happy-desktop/releases/tag/v2026.12.4)、[Agent](https://github.com/slopus/happy-agent/releases/tag/v2026.12.4)、[peer 配置](https://github.com/slopus/happy-agent/blob/main/docs/recipe/peer-messaging.md) |
| HAPI | v0.37.3，2026-12-07；AGPL-3.0 | `cli/`、`hub/`、`relay/`、`web/`、`android/`、`shared/`；peer MCP 规范见文档 | [发布版](https://github.com/tiann/hapi/releases/tag/v0.37.3)、[Peer sessions](https://hapi.run/docs/guide/peer-sessions)、[导入旧会话](https://hapi.run/docs/guide/import-local-sessions)、[原生 App](https://hapi.run/docs/guide/native-apps) |
| Vibe Kanban | v0.1.48，2026-12-05；Apache-2.0 | 可参考其 worktree、看板、审查和自托管部署文档；未核实可独立复用的核心 crate 路径 | [发布版](https://github.com/BloopAI/vibe-kanban/releases/tag/v0.1.48.1796459290)、[自托管](https://vibekanban.com/docs/self-hosting/overview)、[停运说明](https://www.vibekanban.com/blog/shutdown) |

证据均来自公开仓库、Release 和官方文档，未安装或实测。文档多取自 `main`，可能领先稳定版；Android 商店版本是否与桌面同步未核实。

## 能力对比

| 项目 | 多主机可见 | 跨机消息/派工 | 离线恢复 | Git、双端与导入 |
|---|---|---|---|---|
| **Paseo** | 每机一个 daemon，客户端可连多机。但代理只能发现注册在 daemon 上的 connected hosts，不等于 App 中已配对的主机；路由单跳、无反向权限。 | MCP 用 `serverId` 建工作区、建代理、发提示并订阅；远程创建需已有工作区及显式 provider/model。 | 任务随 daemon 存活；订阅存 SQLite 并在重连后恢复。但 0.22.1 首轮结束后断链会永久漏通知（[#14167](https://github.com/getpaseo/paseo/issues/14167)），修复 [#14168](https://github.com/getpaseo/paseo/pull/14168) 已于 12-20 并入 `main`，晚于发布。 | worktree、diff、终端、PR，人工合并；Win 桌面＋原生 Android＋CLI/Web，内置浏览器仅桌面；可导入 Claude/Codex/OpenCode 完整时间线，并有 `paseo import`。 |
| **T3 Code** | 每机一个 server；linked environments 为 Beta，peer link 以 MCP OAuth 接入目标；支持多路由与负载均衡。 | `delegate_task` 可指定 provider、worktree、链接机器并唤醒父线程；空闲线程可携未提交/未跟踪代码迁移，但不是实时共享工作区。 | 事件、投影、outbox 同事务，回执只证明意图已提交，不等于完成；丢失 provider 进程的效应会被标记为不再执行，不会重放。Windows 无后台服务，服务依赖终端或桌面窗口存活。 | worktree、隐藏 ref 检查点、PR，人工合并；桌面/Web/Android，新 Nitro 客户端并行迁移；导入限首条＋近期可见消息共 200 条、略去工具活动和附件，best-effort。 |
| **HAPI** | 一个 Hub 多个 Runner；同 Hub/命名空间内代理可见会话，原生 App 可选机。 | peer MCP 可列、读、发、起会话，支持 queue/steer/wake；发送结果未确认时须先检查目标再重试。 | Hub 保存历史且是单点；Runner 离线不能新起会话。文档称原生远程终端仅 iOS，导入选择器仅 Web。 | 文件浏览、Git 状态、diff；不管 worktree，靠代理 CLI。Android 原生收费、Web 免费；可导入五种本地历史，复制不写原记录，去重，活动会话有新消息时拒绝。 |
| **Happy** | 每机 Agent 或旧 CLI，手机可看多机多会话；跨机 peer 靠手工 token 和监听，无发现机制。 | 有子代理；跨机 peer 是显式 WebSocket 工具，不是带负载均衡的调度器。 | Agent 用 SQLite；手机经中继看已发布会话，服务器离线时最多最近 50 条且无工具输出/推理。自托管 relay 仍需服务器组件。 | 普通目录、变更文件、终端、diff；未核实内建 worktree/PR 合并编排。Win 桌面＋Android，原 CLI 维护模式；未核实旧会话批量导入。 |
| **Vibe Kanban** | 仅本地工作区，无跨机代理发现。 | 无跨机派工。 | 本地离线可用；0.1.47 起远程访问要自建 Cloud＋Relay，原托管服务已关。 | worktree、看板、审查、内置浏览器较强；无原生 Android，仅浏览器；人工合并；公司停运后社区维护。 |

## 最小架构与可复用策略

采用 **Paseo 单控制面**：Windows 常驻机跑 daemon 作为控制节点，Linux 节点跑 daemon 作计算/测试节点，Android 与桌面为客户端；三端加入同一个 Tailscale 网络，不启用公网 relay。Git 远端用 Windows 上的私有裸仓库（SSH over tailnet）或现有私有托管，任务分支和 PR 兼作审计与消息信箱。

复用上，Paseo 直接复用 `packages/server` 的工作区/代理生命周期、`packages/protocol`、`packages/client` 和 `packages/plugin`，不要 fork 整套 App；派工规范写在父代理的技能或插件层，保持可替换到 T3。若未来迁移，T3 的 `client-runtime`、`contracts`、`provider-*` 和事件 outbox 最适合再复用；Happy 的 peerMessaging 可作轻量单向桥，HAPI 的导入流程可作设计参照。**不要同时运行两套控制面**，否则会话归属、审批和排障复杂度翻倍。

## 端到端生产工作流（以 Paseo 为例）

1. **基建**：两节点装 daemon、Git、测试运行时，分别登录 Claude/Codex/OpenCode；在控制 daemon 用 `paseo host add` 注册 Linux 等节点并固定 `serverId`。控制节点保有派工与合并权限，工作节点只推分支，不推 `main`。
2. **接单与导入**：在 Android 或桌面新建任务；旧会话用 Import session 或 `paseo import` 导入一次，先用早期上下文中的 canary 问题验证保真。需求写入仓库内 `TASK.md`，记录基线 SHA、验收命令、禁止事项和集成 owner。
3. **拆支派工**：父代理创建集成 worktree，再派 2–3 个 worker（实现、测试、独立审查），各自独立 worktree/分支，目标分支命名为 `task/<id>/<attempt>/<role>`。提示词要求先读 `TASK.md`，完成后推送并回传结果：提交 SHA、测试日志、风险、未决问题。
4. **执行**：worker 只改自己的分支，不合并、不改 `main`；测试通过后推送。跨机消息只作唤醒和通知，父代理的“完成”事件不作为交付证明。
5. **审查**：审查代理在独立 worktree 检出精确 SHA，运行验收测试并给出阻断项；作者修复后产生新 SHA。需要异机审查时，只派分支或 SHA，不迁移未提交工作区。
6. **人工合并与对账**：在 Android 或桌面查看 diff 和测试证据，人工合并后清理 worktree。若断链或超时，先按任务 ID 和分支查远端状态；确认没有创建分支或提交后才重试，绝不盲目重发。

## 失效情形、低成本测试与淘汰条件

在“2 节点＋1 部 Android＋无公网 relay 的 tailnet”上，用 3 个任务、2 个并发做故障注入即可；记录漏通知、重复分支、孤儿任务、人工对账时间，无需压测：

- **首轮后断链**：等第一轮完成后断链，让 worker 完成第二轮再恢复，验收父代理能收到离线期间结果且不重复派工。Paseo 0.22.1 按 #14167 预计失败，除非升级到含修复的版本或增加外部对账。
- **主机重启/注销**：验证 Windows daemon 能自动恢复、provider 凭据仍可用；若必须保持交互登录，则常驻前提不成立。
- **不确定回执**：发送后杀连接或超时，检查是否出现双分支、双提交。若无法通过远端状态对账，直接淘汰该平台作为生产控制面。
- **导入保真**：导入含工具调用和子代理的长会话，复问仅存在于早期上下文的事实，检查重复导入是否幂等、原 CLI 是否仍占用同一会话。
- **Android 全流程**：仅用手机完成任务启动、审批、diff 审查、停止和合并，记录必须回桌面的步骤。

淘汰线建议：Paseo 若目标版本仍复现断链漏通知且无法对账，或手机无法完成启动＋审查＋合并，则降级或淘汰；T3 若必须 Windows 无人值守而仍无后台服务，或导入丢失关键工具历史不可接受，则仅在常驻节点可改为 Linux 时选用；HAPI 若不能接受 AGPL、Android 关键操作缺失或 Hub 无法常驻，则淘汰；Happy 若需要开箱即用的跨机派工，则只留作备用远控；Vibe 若必须手机＋多机派工，则淘汰。

## 容易高估的能力与关键不确定性

- **“多机可见”不等于“代理可派工”**：Paseo 的 App 连接列表与 daemon 主机注册表是两套；T3 链接机器仍标 Beta，不能按成熟集群调度器看待。
- **“持久化”不等于“恰好一次”**：Paseo 有已知通知中断；T3 回执只表示意图记录到数据库；HAPI 未确认发送需查后再试；Happy peer 要手工配。跨机副作用必须靠外部幂等键和 Git 对账。
- **“双端对等”是产品目标，不是已证明事实**：Paseo 内置浏览器仅桌面；T3 手机是远控，主机必须醒着，且同时维护两套移动客户端；HAPI 原生 App 功能少于 Web，导入仅 Web；应用商店版本还可能滞后于桌面 Release。
- **“导入会话”不等于“完整接管原状态”**：T3 导入限 200 条文本且略去工具/附件；HAPI 复制记录，原进程同时写入会冲突；Paseo 宣称完整时间线，但仍需 canary 验证。导入的会话未必带原 worktree、未提交修改和权限上下文。
- **“免公网服务器”不等于所有方案都无服务器**：HAPI 必须有 Hub，Vibe 远程必须有 Cloud＋Relay，Happy 自托管要维护 relay 组件；Paseo/T3 可只靠各节点 daemon，但可选 relay、Hub、T3 Connect 是另一层依赖。

关键不确定性包括：Paseo #14168 何时进入稳定版、Windows 注销后各 daemon 的真实存活情况、Android 商店版本兼容性、T3 链接环境稳定性及 Windows 后台服务计划、HAPI Hub 断网期间的排队语义、Happy 新 peer 模块的成熟度，以及轮询对账带来的实际 token 与人工开销。这些均需在自有 2–3 台设备上按上述清单验证后再定生产结论。
