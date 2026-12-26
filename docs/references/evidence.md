# 选型证据复核 · 2026-12-21

本文补充[两轮调研](../research/README.md)。下表中的提交来自[项目索引](../research/deep-dive/agent-fleet-projects.csv)，不代表当前发行版。源码只证明该路径存在，文档只证明项目方描述过。采用前要把实际安装包、服务进程、协议版本分别对应到修订号。

## 本地资料与复算

- [10 个专题](../research/deep-dive/research.csv)来自同一模型的分工。专题 04 的否定结论仅覆盖其 Git 工具样本，专题 02 对 Kotlin 原生的偏好并非本项目要求，专题 09 额外假定需要 Linux 界面。首轮倾向 Paseo 的重要前提是允许宿主承载最终界面，现已改变。
- 125 个不同仓库均有 40 位十六进制提交字段。索引的功能行号指 README。许可初筛有 7 行“待核”。[目录](../research/deep-dive/directory.csv)共 535 行，非空仓库字段去重后 499 个，与项目索引按仓库名忽略大小写精确匹配有 62 个交集。未对重命名和多仓产品归并。不能用关键词命中数给产品评分。
- [Trizano 测试表](../research/deep-dive/tests.csv)共 21 条、14 个不同用例。首轮原样 10 通过、3 失败、1 整组超时。第二轮同时调整测试桩后缀和组时限，5 通过、1 失败。再改模拟历史路径分隔符，导入通过。不能单独归因于时限。没有真实模型、Android、双机或中文路径验收。
- [Paseo 采样](../research/baseline/paseo-sample.csv)共 31 组，首末相隔 60.468 秒，两个进程 CPU 增量合计 0.09375 秒，折合单核约 0.155%。工作集中位 119.83 MiB，私有提交中位 315 MiB。二者分列。未覆盖完整进程树、桌面、负载与长稳。[既有 Git 演练](../research/baseline/c.md)已测试三克隆、冲突与草稿保留，本次不重复。

## 八项定向复核

| 对象与证据 | 该版本能确认的范围 | 对 Agent Fleet 的判断与验证 |
| --- | --- | --- |
| Trizano · [委派源码](https://github.com/1molchuan/Trizano/blob/1fc7704136b035a72a1bf803bf98284cc00fb589/server/hub/orch.go#L156-L269) · [工作树源码](https://github.com/1molchuan/Trizano/blob/1fc7704136b035a72a1bf803bf98284cc00fb589/server/node/git/worktree.go#L55-L100) | 未指定 base 时取 HEAD。不开 watch 时创建请求可带正文，开启后依序创建、发消息、登记观察，最后才返回。 | 原方案只靠返回后核对目录，可能已错过首次写入。先预建并校验工作区或要求节点能在启动前拒绝。逐段断链，检查有无孤儿会话、漏回报、重复首轮。 |
| Ghostex · [远端线程源码](https://github.com/maddada/Ghostex/blob/082534132a7d4c1647d449dbf8855df779ec8767/server/src/coordinators/remote_threads.rs#L176) · [等待状态源码](https://github.com/maddada/Ghostex/blob/082534132a7d4c1647d449dbf8855df779ec8767/server/src/coordinators/remote_relay.rs#L40-L98) | 线程登记写入数据库，部分待答观察使用有时限的进程内表。 | 保留为跨机对照。重启后能否重建待答卡、旧答案是否仍有效，需实测。不能据此判定必丢。 |
| Paseo · [插件契约](https://github.com/getpaseo/paseo/blob/db3d54933454687c6ff14e38d506f4228ea8a662/public-docs/reference/plugins.md#L42-L50) · [信任边界](https://github.com/getpaseo/paseo/blob/db3d54933454687c6ff14e38d506f4228ea8a662/docs/plugins.md#L7) | 路由调用不自动转发目标端插件生命周期，插件与宿主共享权限。索引提交和 v0.22.1 标签的插件文档路径不同。 | 优先试外部接口，验证不加载 UI 插件时能否主动查询、审批和恢复。复测[首轮断线场景](../research/baseline/d.md)，不从主线修复推断已安装版。 |
| T3 Code · [移动合并源码](https://github.com/pingdotgg/t3code/blob/31726b96a61b4d84ec39889cf48386e87a1fcd37/apps/mobile/src/features/pull-requests/PullRequestMergeControls.tsx#L187-L225) · [导入说明](https://github.com/pingdotgg/t3code/blob/31726b96a61b4d84ec39889cf48386e87a1fcd37/docs/user/welcome-page.md#L45) | 显示的源 SHA 可用时，合并请求携带 `expectedHeadSha`。欢迎页导入最多 200 条可见消息，略去工具和附件。 | 补为移动合并对照。单测源不动、目标前移，以及源 SHA 缺失时的服务端行为。该控件不能证明目标提交和最终候选也受保护。 |
| HAPI · [回执说明](https://github.com/tiann/hapi/blob/183ce6a39f298df691f8258cfda13eee47084e1d/docs/guide/peer-sessions.md#L75-L98) | Hub 代等可跨重启，后续自发回复、调用进程等待和回退路径另有条件。默认会话可直接使用原目录。 | 借鉴持久回执。记录实际生效的等待路径，首轮、后续轮和唤醒分别测，显式请求独立工作树。 |
| Orca · [移动端文档](https://github.com/stablyai/orca/blob/7b2bcfed2b4251d62b3ad726aa8459f8e4c9ce30/docs/site/content/docs/mobile.mdx#L151-L153) | 除暂存、提交之外，文档还列出解决冲突、完成合并及 GitLab MR 操作。 | 之前摘要低估了可测范围。补测冲突处理、授权及目标前移，区分本地合并与受保护分支写入。 |
| Takt · [快照源码](https://github.com/crmne/takt/blob/1af199a3fc9e3c7fde44a9f7fe7a8e80d405973a/internal/gitship/gitship.go#L115-L169) | 临时索引读取 HEAD 后执行 `git add -A`，包含已跟踪修改和未忽略的新文件，可产生新快照。 | 原文件未改动仍可能向外发送草稿。仅从专用干净检出卸载，核对实际发出的树、文件清单和回传结果。首轮禁用自动拦截构建。 |
| Harness Remote · [目标端源码](https://github.com/giuliastro/harness-remote/blob/e6e99c827347e2976bdf0aee1cb68c7ec0b157a3/bridge/src/cross-machine-handoff-server.js#L55-L155) | 按项目 ID 解析本地路径，来源身份和请求号确定去重范围，内容签名识别参数变化。创建目标会话的接口不发送第一条消息。 | 采用同号异参拒绝的语义。创建、首条消息、后续指令和合并分别记账，避免会话唯一但模型执行两次。 |

额外抽查两个未列入十篇专题主要比较的索引命中。[AI Maestro](https://github.com/23blocks-OS/ai-maestro/blob/49d3c500de82c791e8a11c086f5d3475f0376260/README.md#L93-L105) 可参考常驻角色与独立仓库的组织方式。[Octopus](https://github.com/AIDotNet/Octopus/blob/e7880279e558ae7728921dcf8030672c8b8c01dc/README.md#L47) 指出 Windows 校验读取委派产物的限制。两者仅核 README，暂不增加整套部署。

## 本次新增实测及限制

在 Windows、PowerShell 7.7.0、Git 2.56.0.windows.2 下，从仓库根运行 `pwsh -NoProfile -File ./tools/check-git-approval.ps1`。脚本每次创建一次性裸仓库，无远端，用相同空树的不同提交隔离引用变化。依据 [Git 引用事务](https://git-scm.com/docs/git-update-ref) 同时验证源引用和目标旧值，更新至固定候选。

| 情形 | 实际结果 |
| --- | --- |
| 源分支前移 | 拒绝，目标未变 |
| 目标前移且仍是候选祖先 | 拒绝，保留新目标 |
| 源与目标均符合批准版本 | 成功，回读等于候选提交 |
| 顺序重放同一更新 | 拒绝，目标保持候选提交 |

[脚本](../../tools/check-git-approval.ps1) 首跑发现 Windows 文本管道附加 CR 导致解析错误。改用 LF，并校验拒绝信息包含冲突引用和预期旧值后四项通过。此结果只覆盖本地引用事务。两个客户端并发、审批身份、引用移走又移回、跨系统崩溃窗口、远端分支保护仍待测。禁止用此脚本更新实际托管仓库。

原生子任务探针首轮仍返回 `agent_task_unavailable`，未能验证第二轮。它不代表 Fleet 跨机委派的结果，未推定服务端根因。本轮未使用子任务评审结论。Context7 月度额度已用尽，改查锁定修订的上游原文、Git 与框架官方文档。未做第三方依赖或发行许可审计。
