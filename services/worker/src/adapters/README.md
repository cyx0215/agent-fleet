# 执行端适配器

这里接入由 [Worker](../../README.md) 获准启动的原生进程。按工具和版本记录可用能力，保留原生模型名、档位、审批和退出原因。无法确认进程停止时，报告待核对，禁止自动重启写入。

先在 [P0 实验](../../../../prototypes/native-agent/README.md)验证各工具，再按已验证路径加入实现。原生会话主动向 Fleet 派工的入口在[协作工具](../../../../packages/agent-tools/README.md)。
