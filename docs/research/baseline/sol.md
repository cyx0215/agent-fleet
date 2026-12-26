**建议先验收 T3 Code v0.1.17，Paseo 0.22.1 作为扩展性更强的备选。**但若“Windows 桌面 App 与 Android App 全功能对等”是硬门槛，目前公开证据不足以认定任何候选完全达标。最容易误判的是把同屏看见多台机器、跨机派工、历史导入、进程恢复和工作目录迁移当成同一种能力。

取证截至 **2026 年12月21日**，共12轮，只读查询官方仓库、标签和文档；未读取用户文件、安装、启动服务或进行实测。以下性能门槛均为建议验收条件。

**候选与版本**

| 候选／一手仓库 | 本次核到版本 | 许可证 | 对你的适配判断 |
|---|---|---|---|
| [Paseo](https://github.com/getpaseo/paseo) | 0.22.1，12月19日发布 | 根许可证 Apache-2.0 | 多端、插件及跨主机编排值得优先比较 |
| [T3 Code](https://github.com/pingdotgg/t3code) | 最新稳定页指向0.1.17 | MIT；商标另有限制 | 跨机委派、迁移与恢复设计证据最完整 |
| [Happy](https://github.com/slopus/happy)／[桌面端](https://github.com/slopus/happy-desktop) | 桌面2026.12.4；其他组件须另锁版本 | MIT | 已有桌面与原生 Android，但运行时路线变化大 |
| [HAPI](https://github.com/tiann/hapi) | 最新稳定页指向0.37.3 | AGPL-3.0-only | 私有部署和消息回执突出，双端对等不足 |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | 发布标签0.1.48.1796459290 | Apache-2.0 | Git工作流参考价值高，维护风险较大 |

版本及许可分别由发行页、根许可证和官方说明核对；不能用版本号大小判断成熟度。([github.com](https://github.com/getpaseo/paseo/releases/tag/v0.22.1))

**Paseo：最接近“统一开发环境”，但要补标签级验收。**0.22.1 标签 README 已声明独立 worktree、多 provider 编排及完整移动应用。在线文档进一步区分客户端保存的主机列表与 daemon 保存的 connected hosts：后者才允许 A 机代理经 A daemon 创建 B 机工作区、启动代理并订阅结果。连接按远端 `serverId` 固定身份，临时断网自动退避重试，并复用一条物理连接，适合少量常驻电脑。上述细节来自滚动文档，本次未逐项核到0.22.1实现。([raw.githubusercontent.com](https://raw.githubusercontent.com/getpaseo/paseo/v0.22.1/README.md))

Git方面可打开外部创建的 worktree，独立审查代理也可共享实现者目录；这要求审查任务明确只读。远程可走私有组网，桌面／CLI还支持SSH。已有会话导入属于 provider 能力，不能推定 Claude、Codex、OpenCode导入完整度相同。0.22.1修复了嵌套代理恢复及移动缓存聊天问题，说明这些正是应回归验证的路径。([paseo.sh](https://paseo.sh/docs/workspaces))

**T3 Code：跨机能力已超出远程聊天。**0.1.17标签文档明确支持 linked environments：代理用 `delegate_task` 选择另一主机、provider和隔离 worktree；关联单向、不传递。客户端能只读跟踪远端子任务，直接交互还需配对。空闲线程可以携带对话、未推送提交及未提交文件迁往另一机器，但忽略文件、`.env`、依赖目录等不随迁；长对话只带最近消息。因此它是受约束的迁移，不是完整机器镜像。([raw.githubusercontent.com](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/docs/user/subagents.md))

它支持Windows桌面及Android，核心线程和Git操作共用服务器；操作仍有差异，例如负载均衡设置明确限网页／桌面，Android连接按保存顺序尝试。私网路线应**单独直接配对**：从T3 Connect自动发现的直连路线仍可能依赖其认证。已有Claude、Codex、Pi会话可导入，但最多保留200条可见消息，省略工具活动与附件，OpenCode未列入该导入范围。([raw.githubusercontent.com](https://raw.githubusercontent.com/pingdotgg/t3code/main/README.md))

恢复设计也是其优势：事件、投影、命令回执和outbox在数据库事务中提交，再由worker执行外部作用；不过“命令已确认”只表示意图落盘，失去provider进程的作用在恢复时可能被终止而非重放。不能据此承诺测试或模型调用恰好执行一次。([raw.githubusercontent.com](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/docs/internals/01_architecture.md))

**HAPI：低部署复杂度的有力候选，原生界面不满足严格对等。**一个现有电脑运行Hub＋SQLite，其他Windows／Linux机器运行Runner，统一显示会话并远程启动。`spawn_peer`可指定机器及worktree，`ping_peer`区分排队和转向；尤其 `replyVia:'hub'` 的等待能跨调用方、Runner和Hub重启保存，比只在父会话进程内等待可靠。两种等待模式不可混用理解。([raw.githubusercontent.com](https://raw.githubusercontent.com/tiann/hapi/main/docs/guide/how-it-works.md))

它有Android原生端，但终端、Work Graph和实时语音仍属网页功能；本次也未核到Windows原生桌面App。Git文件及diff可查看，完整提交、冲突处理和人工合并仍宜依赖Git终端。Codex共享会话要求0.154.0以上；支持冷恢复不等于自动收编所有现存会话，其外部桌面桥明确是macOS实验功能。([raw.githubusercontent.com](https://raw.githubusercontent.com/tiann/hapi/main/docs/guide/how-it-works.md))

**Happy：应把旧CLI与新Harness分别评估。**当前官方已拆成移动／同步仓库、桌面仓库和Happy Agent运行时；Windows桌面及Android均存在。新Agent提供持久会话和事件流，但默认自行实现代理循环，也可选择官方完整harness。复用订阅不代表复用同一执行语义。现有资料确认同会话移动消息和权限同步，却不足以证明统一跨主机派工、完整Git操作或任意历史导入，不能凭“subagents”直接判定通过。([raw.githubusercontent.com](https://raw.githubusercontent.com/slopus/happy/main/README.md))

**Vibe Kanban：适合借模块，暂不选主平台。**分支工作区、终端、diff批注、PR及合并链路清楚；但未核到满足要求的Android原生端与跨机消息协议。官方在2026年4月10日宣布公司关闭、项目转社区维护，并说明远程服务退场、本地工作区继续运行。故历史云看板、多主机和当前本地能力须分开判断。([raw.githubusercontent.com](https://raw.githubusercontent.com/BloopAI/vibe-kanban/main/README.md))

**可复用边界应选协议和服务，而非复制整套界面。**

| 来源 | 已核路径与用途 |
|---|---|
| Paseo 0.22.1 | `packages/protocol`、`client`、`plugin`；`server`负责生命周期，`app`为Expo客户端，`desktop`为Electron壳 |
| T3 0.1.17 | `packages/contracts`、`client-runtime`、`provider-*`；`apps/server/src/orchestration-v2/{Orchestrator,EventSink,EffectWorker}.ts` |
| HAPI | `cli/`、`hub/`、`shared/`、`android/`及`docs/api/client-contract/` |
| Happy | `packages/happy-wire`、`happy-cli`、`happy-server`；新运行时另有客户端API |
| Vibe Kanban | `crates/executors`、`worktree-manager`、`git`、`review` |

这些是一手仓库确认的切入点，不代表可直接脱离原工程链接。优先复用Paseo插件／SDK或T3协议边界；HAPI代码复用须另评估AGPL义务。([raw.githubusercontent.com](https://raw.githubusercontent.com/getpaseo/paseo/v0.22.1/package.json))

**建议的最小架构**是每台执行节点各一个后台服务，Windows桌面和Android分别直接配对；仅建立主机A到B的必要委派关系。通过现有私有网络访问，不引入公网业务服务器。各机保留独立clone及凭据，以一台常驻机的私有Git远端交换提交。先不叠加Happy、HAPI等第二控制面，避免重复拥有同一provider进程。T3与Paseo均有私网连接路径，具体选择由验收决定。([raw.githubusercontent.com](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.17/docs/user/remote-access.md))

生产工作流建议：在平台创建任务，记录基准SHA、验收条件和目标主机；Windows上的Claude负责拆分，Linux上的Codex和另一分支的OpenCode并行实现。每个任务独立worktree，先跑定向测试，提交后回报任务ID、SHA、命令和退出码。Windows拉取这些提交，以新会话独立审查；Android处理问题、查看diff和停止任务。最后由人检查冲突、在合并结果上跑集成测试，再手工合并。已有会话先抽样导入，缺失的工具证据保留原始记录引用，不用摘要冒充执行历史。

**低开销验收应先做两机、一个小仓库。**第一轮限制每机一个worker、总计三个代理，禁用语音和浏览器预览；只对失败步骤重试。以下均为拟定测试：

- 双端逐项完成启动、派工、回复问题、审查diff、停止及恢复；任一必需操作只能回桌面完成，就不满足严格对等。
- 手机断网60秒、切换网络、后台停留后重连；父服务和worker分别重启，检查消息、回执及待审批项，不能只看在线标记。
- 测试途中节点掉线、同一消息重复提交、Git推送失败、目标目录不存在，要求明确失败状态，不能静默重跑有副作用命令。
- 各导入一段Claude、Codex、OpenCode旧会话，检查能否继续、附件和工具记录保留情况；不支持者必须明确提示。
- 建议门槛：私网重连后30秒内状态收敛，空闲后台平均CPU低于1%，控制服务每机内存低于500MB；记录实值后再调整。

出现丢消息、重复执行提交／合并、恢复后误指工作目录或无法区分“已接收／已完成”，立即淘汰该版本。最后仍有三项关键不确定性：Paseo滚动文档与0.22.1的覆盖差异、两款主要候选Android端的完整Git闭环、各provider升级后的恢复兼容性。**worktree隔离不等于跨机同步，自动重连不等于执行恢复，多端共用协议也不等于功能对等。**