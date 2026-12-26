# Sub2API 与 Codex 子任务正文兼容性核查

2026-12-21 · 仓库 Wei-Shaw/sub2api · 仅离线验证，未向上游模型发送请求。

**结论**：Responses 转 Anthropic Messages 时，可复现分段子任务仅剩任务头。没有证据确认线上请求走了这条路径，也没有在公开版找到生成本次特定错误的逻辑。

检查版本：[v0.2.30](https://github.com/Wei-Shaw/sub2api/tree/bbdd6de93857a7c3c1a678488f9a963ba4406896) 和 [main 快照](https://github.com/Wei-Shaw/sub2api/tree/3b2c6b041da8a925236338d472e05a9817d6b8fe)。两个版本的测试结果一致。

## 复现与边界

用合成标记 SYNTHETIC-TASK-827 代替任务。在同一个 agent_message 中，对照正文直接写入 input_text 和正文作为独立 encrypted_content 字符串两种情况。该标记只是测试文本，不能用于判断线上字段是否为密文，测试也未解密任何数据。

| 测试范围 | 单段 | 分段 |
|---|---|---|
| ResponsesToChatCompletionsRequest | 保留正文 | 保留任务头和标记，按序拼成 user 消息 |
| ResponsesToAnthropicRequest | 保留正文 | 只保留到 Payload: 换行，标记消失 |
| Codex OAuth 输入过滤及异常恢复的部分函数 | 未测 | 两段均保留，PreserveReferences 为 true/false 时均如此 |

前两行直接运行项目 Go 包中的转换器，并验证了项目自带的两项 AgentMessage 测试。第三行抽取两版完全相同的 normalizeCodexToolRoleMessages、normalizeCodexMessageContentText、filterCodexInputWithOptions 和 sanitizeEncryptedReasoningInputItem 及其依赖进行隔离测试。以上不包含完整网关、账号调度或真实请求转发。

## 源码定位（v0.2.30）

- [路由选择](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/service/openai_gateway_forward.go#L234-L244)：客户端调用 /responses 不能确定上游协议。
- [Anthropic 未知消息分支](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/pkg/apicompat/responses_to_anthropic_request.go#L324-L345) 调用[内容转换](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/pkg/apicompat/responses_to_anthropic_request.go#L587-L620)，没有处理 encrypted_content 分片。
- [Chat 专用分支](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/pkg/apicompat/chatcompletions_responses_bridge.go#L583-L596) 和[拼接逻辑](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/pkg/apicompat/chatcompletions_responses_bridge.go#L694-L719)。[历史问题 #6887](https://github.com/Wei-Shaw/sub2api/issues/6887) 对应的[修复 #6964](https://github.com/Wei-Shaw/sub2api/pull/6964) 已于 2026-09-11 合入。修复针对 Chat 转换，不能保证其他协议可用。
- [OAuth 输入过滤](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/service/openai_codex_transform.go#L1781) 与[异常恢复](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/service/openai_gateway_request_body.go#L553-L573)。后者处理 reasoning、compaction 和 compaction_summary，不会递归删除 agent_message 内的内容项。
- 全仓库未找到 agent_task_unavailable 或“智能体任务正文缺失”原文。[Chat 结束原因](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/pkg/apicompat/chatcompletions_responses_bridge.go#L1435-L1443) 和 [Anthropic 流式结束原因](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/pkg/apicompat/anthropic_to_responses_response.go#L808-L815) 均不生成此原因。[原生 Responses 处理器](https://github.com/Wei-Shaw/sub2api/blob/v0.2.30/backend/internal/service/openai_gateway_response_handling.go#L2083) 可以接收上游的 response.incomplete。不能据此断言是哪一层生成错误。

## 请服务方核对

按 2026-12-21 UTC 03:20:08 和 03:20:26 的两次请求，结合原诊断记录中的 x-request-id 确认以下信息。

1. 是否使用 Sub2API，具体版本、是否有定制逻辑，以及最终上游协议和实际端点。
2. 比较入站和出站对应的 NEW_TASK 消息，本次提示指向 input[5] 和 input[383]。仅比较内容类型、数量、顺序和长度，转换后按消息对应关系检查，不必提供正文或凭据。
3. 比较上游原始 SSE 与下发给客户端的结束事件，确认 response.incomplete 的 incomplete_details.reason 首次出现在哪一层。若原生转发前后两段都存在，可进一步核对父子请求是否切换了上游账号或后端，参考[相关报告 #7506](https://github.com/Wei-Shaw/sub2api/issues/7506)。该报告不能证明本次有账号切换。

