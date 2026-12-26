# 调研资料索引 · 2026-12-21

优先读[第二轮选型与落地](deep-dive/README.md)。两轮建议不同：首轮倾向扩展 Paseo，第二轮扩大候选范围后建议先做同题实测。专题原稿保留各路观点，最终选型以[实机验收](../pilot.md)为准。

## 第二轮：多机协作选型

- [交互报告](deep-dive/agent-fleet-study.html)：用浏览器打开，支持离线查找和过滤。[原始交付压缩包](deep-dive/agent-fleet-study.zip)保留报告与附件。
- [125 个项目及固定提交](deep-dive/agent-fleet-projects.csv) · [535 条目录线索](deep-dive/directory.csv)。后者包含待核实线索，两表有重叠，不应累加。
- [Windows 测试记录](deep-dive/tests.csv)：14 个不同用例，含复测共 21 条记录。区分原样运行和修改测试桩后的结果，尚不能代替真机跨网验收。
- [10 路执行统计](deep-dive/research.csv)及以下专题原稿。

1. [Paseo 与 T3 Code](deep-dive/research/01-Paseo%20与%20T3%20Code.md)
2. [Android 与远控产品](deep-dive/research/02-Android%20与远控产品.md)
3. [多宿主新项目](deep-dive/research/03-多宿主新项目.md)
4. [Git 与并行编排](deep-dive/research/04-Git%20与并行编排.md)
5. [Agent 消息与任务](deep-dive/research/05-Agent%20消息与任务.md)
6. [原生工具接入](deep-dive/research/06-原生工具接入.md)
7. [开发环境与执行器](deep-dive/research/07-开发环境与执行器.md)
8. [私网与恢复](deep-dive/research/08-私网与恢复.md)
9. [双端技术底座](deep-dive/research/09-双端技术底座.md)
10. [反向评审](deep-dive/research/10-反向评审.md)

## 第一轮：需求与对照基线

- [首轮报告](baseline/agent-research.html) · [任务说明](baseline/brief.txt) · [验收清单](baseline/check.txt)
- [Sol 原稿](baseline/sol.md) · [Flash 原稿](baseline/flash.md)
- 分章草稿：[候选比较](baseline/a.md) · [模块与网络](baseline/b.md) · [双端流程与性能](baseline/c.md) · [分歧核验](baseline/d.md)。引用编号对应首轮报告。
- [Paseo 采样](baseline/paseo-sample.csv) · [进程采样](baseline/metrics.csv)

## 接入排查

[Codex 子任务正文缺失](diagnostics/codex-subagent-diagnostic.md) · [Sub2API 兼容性核查](diagnostics/sub2api-agent-message-check.md)。记录的是当时的排查线索，未确认根因。
