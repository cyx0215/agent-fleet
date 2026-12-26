# 原架构提案已拆分

[Gemini 原稿](reviews/gemini-architecture-review.md)第 3 节评审的是 2026-12-21 当时的提案。后续[联合评审](reviews/architecture-synthesis.md)已经调整了验证顺序。仓库中没有评审时的完整版本可供逐行复原。下表按议题指向现行规则。

| 原稿引用 | 现行位置 |
| --- | --- |
| 宿主优先、Rust 和 Android 选型 | [原生扩展与托管执行、候选技术栈](design-docs/index.md) |
| 旧第 59 行的主力机隔离 | [执行前检查](design-docs/core-principles.md)第 2 步 |
| 旧第 62、63 行的候选版本与合并 | [集成、审批和合并](design-docs/core-principles.md)第 5、6 步 |

## 后续维护入口

- [产品目标](PRODUCT.md)与[功能范围](product-specs/index.md)
- [架构地图](../ARCHITECTURE.md)与[技术选型](design-docs/index.md)
- [从派工到合并](design-docs/core-principles.md)与[决策记录](decisions/README.md)
- [实施阶段](PLANS.md)与[原型执行计划](exec-plans/active/001-prototype.md)
