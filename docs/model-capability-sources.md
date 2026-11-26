# 模型能力规格来源

核对日期：2026-11-23。数值按模型名称共享；API 兼容渠道可能另有限制。

| MixRouter 模型名 | 上下文窗口 | 最大输入 | 最大输出 | 说明 |
| --- | ---: | ---: | ---: | --- |
| `gpt-6-astra` | 1,050,000 | 未单独公布 | 128,000 |  |
| `gpt-6-sol` | 1,050,000 | 未单独公布 | 128,000 |  |
| `gpt-6.1-sol` | 1,050,000 | 未单独公布 | 128,000 |  |
| `gpt-6.2-astra` | 1,050,000 | 922,000 | 128,000 |  |
| `gpt-6.2-sol` | 1,050,000 | 922,000 | 128,000 |  |
| `claude-opus-5-5` | 1,000,000 | 未单独公布 | 128,000 | 输入、输出共用上下文预算 |
| `claude-fable-5-1` | 未确认 | 未确认 | 未确认 | 上游公开资料未找到可核验的对应规格 |
| `claude-fable-5-2` | 1,000,000 | 未单独公布 | 128,000 | 输入、输出共用上下文预算 |
| `gemini-4-hydrogen-xhigh` | 1,048,576 | 未单独公布 | 65,536 | 长解码可到 1,048,576，但受输入长度约束 |
| `gemini-4-neon-xhigh` | 1,048,576 | 未单独公布 | 未确认 | 输入、输出共用上下文预算 |
| `deepseek-v4.1-flash` | 1,048,576 | 未单独公布 | 393,216 | 输入、输出共用上下文预算；上游 API 名为 `deepseek-flash` |
| `deepseek-v4.1-flash-1017` | 1,048,576 | 未单独公布 | 393,216 | 输入、输出共用上下文预算 |
| `glm-5.3` | 1,048,576 | 1,048,576 | 131,072 |  |
| `qwen3.8-omni-flash` | 1,000,000 | 983,616 | 131,072 | 默认思考模式；非思考模式最大输入 991,808 |

`未单独公布`表示资料给出上下文总预算，但没有给出独立输入硬上限；不以「上下文 - 最大输出」推算。上下文总预算通常同时计入输入与输出，所以请求实际能生成的长度取决于输入长度。Gemini Hydrogen 的 65,536 是标准同步单段上限；长解码需要上游 API 支持。

## 来源

- OpenAI 模型页：[GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra)、[GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol)、[GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol)、[GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)、[GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)。
- Anthropic 模型页：[Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/overview)、[Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview)、[上下文窗口说明](https://platform.claude.com/docs/en/build-with-claude/context-windows)。
- Google 模型页：[Gemini 4 Hydrogen](https://ai.google.dev/gemini-api/docs/models/gemini-4-hydrogen)、[Gemini 4 Neon](https://ai.google.dev/gemini-api/docs/models/gemini-4-neon)。
- DeepSeek 模型列表：[Models](https://api-docs.deepseek.com/quick_start/pricing)。
- GLM-5.3 规格：[Alibaba Cloud Model Studio](https://www.alibabacloud.com/help/en/model-studio/glm-5-3)。
- Qwen3.8 Omni Flash 规格：[Alibaba Cloud Model Studio](https://www.alibabacloud.com/help/en/model-studio/qwen-omni-flash)。
