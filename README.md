# Agent Fleet

Agent Fleet 让你在熟悉的 Codex、Claude Code 或 OpenCode 会话里，把一部分开发、测试或审查交给其他电脑。你也能从独立的 Windows 桌面端或 Android 端直接派工、参与讨论、审查代码并决定是否合并。

**首个验证场景**　在主力机的原生会话里请闲置机实现一项功能。你继续本地工作，等对方交付指定提交和测试结果。遇到接口分歧时，你直接参与决定。主力机未提交的修改留在本机。手机操作在第二轮验证。

**开发从 [P0 第一单](prototypes/native-agent/README.md)开始。** 先在隔离环境搭建可重复的离线测试仓库，再验证原生 Agent 接入。最终交付独立的 Windows 桌面应用和 Android 应用，试点可以借用现成界面。客户端和服务尚未实现，技术栈待讨论与实测。

- [文档导航](docs/README.md) · [产品定位](docs/PRODUCT.md) · [架构地图](ARCHITECTURE.md) · [开发与交接](AGENTS.md)
- [原型执行计划](docs/exec-plans/active/001-prototype.md) · [双机试点](docs/validation/pilot.md) · [证据复核与本地验证](docs/references/evidence.md)
- [联合架构评审与新增实测](docs/reviews/architecture-synthesis.md) · [Gemini 独立报告](docs/reviews/gemini-architecture-review.md)
- [调研资料导航](docs/research/README.md) · [第二轮结论](docs/research/deep-dive/README.md) · [离线交互报告](docs/research/deep-dive/agent-fleet-study.html)

## 开发边界

| 目录 | 责任 |
| --- | --- |
| [apps/desktop](apps/desktop/README.md) | Windows 主力机上的项目、派工、审查和合并 |
| [apps/android](apps/android/README.md) | 手机独立完成相同操作，支持断线恢复 |
| [services/coordinator](services/coordinator/README.md) | 任务、节点、通信、审批和恢复 |
| [services/worker](services/worker/README.md) | Windows / Linux 上的 Agent 接入、工作树管理与测试 |
| [packages/agent-tools](packages/agent-tools/README.md) | 原生会话查询节点、发起委派、取回交付和请求人工决定 |
| [packages/protocol](packages/protocol/README.md) | 人和原生 Agent 发起操作时共用的任务、事件和权限约定 |
| [prototypes/native-agent](prototypes/native-agent/README.md) | P0 可复现实验，按次产生的配置、仓库和日志放在已忽略的 `.local/` |
| [tests/fixtures](tests/fixtures/pagination/cases.json) 与 [tests/integration](tests/integration/README.md) | 合成项目的公开用例和分轮交接的验收材料 |

这些目录描述职责，后端可合并部署。优先复用成熟项目，通过私网连接已有常驻电脑。主力机默认不接后台任务，可手动选用隔离的执行环境。

## 开发约定

每个任务记录仓库、基准提交、目标节点、分支和验收命令。跨机交付使用已推送的提交或有版本的产物。独立审查后，用户批准具体变更，再对合并结果运行测试。
