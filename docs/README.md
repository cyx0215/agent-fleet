# Agent Fleet 文档导航

**接手开发**　从[工程约定](../AGENTS.md)和[架构地图](../ARCHITECTURE.md)进入[当前执行计划](PLANS.md)。只读这次任务涉及的模块、依据和验收条件。

| 想了解的问题 | 正文维护位置 |
| --- | --- |
| 给谁用，哪些目标已经确认 | [产品定位](PRODUCT.md) · [功能范围](product-specs/index.md) |
| 模块如何配合，哪里有实现风险 | [架构地图](../ARCHITECTURE.md) · [设计与候选路线](design-docs/index.md) · [执行与恢复规则](design-docs/core-principles.md) |
| 哪些选择已经定下，为什么 | [架构决策记录](decisions/README.md) · [原生 Agent 的调度边界](decisions/0001-native-first.md) |
| 当前做到哪一步 | [阶段与计划管理](PLANS.md) · [001 原型](exec-plans/active/001-prototype.md) |
| 如何验收，哪些有证据 | [双机试点](validation/pilot.md) · [源码与本地验证](references/evidence.md) |
| 过去为什么改过建议 | [联合评审](reviews/architecture-synthesis.md) · [Gemini 原稿](reviews/gemini-architecture-review.md) · [调研资料](research/README.md) |

## 维护约定

产品规格描述可观察的行为，技术设计描述实现方案，决策记录保存正式选择的理由，执行计划记录进展和交接。验证结果标注日期、版本和环境。只在一个位置维护每项结论，其余文档链接过去。

历史调研和评审保留当时的结论。发现矛盾时，在新复核中给出修订依据。旧路径 `design.md`、`pilot.md` 和 `evidence.md` 仅用于导航。
