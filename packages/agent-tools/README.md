# 原生会话协作工具

让已有的原生会话查询获准使用的节点、发起委派、按任务号取回交付和请求人工决定。请求遵循[共享协议](../protocol/README.md)，授权由协调端复核。关闭扩展后，本地开发仍可继续。

工具不接收任意远程命令，不替人审批，也不控制发起会话。托管执行由 [Worker 适配器](../../services/worker/src/adapters/README.md)负责。具体接入方式等 [P0](../../prototypes/native-agent/README.md) 验证后决定。
