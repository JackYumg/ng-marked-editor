# @ng-marked-editor/ai-openai

OpenAI Chat Completions 兼容的 SSE 适配器，基于原生 `fetch`、`ReadableStream` 和 `TextDecoder`，不引入厂商 SDK。

支持：

- OpenAI Chat Completions 及兼容服务。
- `reasoning_content`、`reasoning` 到 `reasoning-delta` 的映射。
- 任意网络分块、CRLF、跨行 `data:`、心跳注释与 `[DONE]`。
- AbortSignal、HTTP/网络/解析错误分类及敏感信息脱敏。
- 自定义 `baseUrl`、`model`、`headers`、`fetch` 和默认请求参数。

## 安装

```bash
npm install @ng-marked-editor/ai-core @ng-marked-editor/ai-openai
```

如果配合 Angular 指令条使用，还需安装 `@ng-marked-editor/ai-angular` 和 `ng-marked-editor`。

## 推荐：通过后端代理接入

生产环境不要把真实 API Key 写进 Angular 源码或浏览器 bundle。让 `baseUrl` 指向自己的后端代理，由代理校验用户权限、限流并注入密钥：

```ts
import { OpenAiCompatibleAdapter } from '@ng-marked-editor/ai-openai';

const adapter = new OpenAiCompatibleAdapter({
  // 代理可以是 /api/ai；适配器会请求 /api/ai/chat/completions。
  baseUrl: '/api/ai',
  model: 'your-model',
  defaultOptions: {
    temperature: 0.2
  }
});
```

代理应接收 `{ model, messages, stream: true }`，转发到模型服务，并以 `text/event-stream` 返回响应。请同时配置鉴权、请求体大小限制、超时、审计和用量限制。

仅本地调试或受控内部环境可使用 `apiKey`：

```ts
const adapter = new OpenAiCompatibleAdapter({
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-...',
  apiKey: process.env['OPENAI_API_KEY'] // 不要把真实密钥提交到仓库
});
```

浏览器环境中的构建变量仍会进入客户端产物，不能视为秘密。

## 与 AiSession 配合

```ts
import { AiSession } from '@ng-marked-editor/ai-core';
import { OpenAiCompatibleAdapter } from '@ng-marked-editor/ai-openai';

const session = new AiSession({
  adapter: new OpenAiCompatibleAdapter({
    baseUrl: '/api/ai',
    model: 'your-model'
  })
});

session.subscribe((event) => {
  if (event.type === 'reasoning-delta') {
    // 只更新思考区。
  }
  if (event.type === 'content-flush') {
    // 更新正文。
  }
});

await session.run({
  messages: [
    { role: 'system', content: '请直接输出 Markdown。' },
    { role: 'user', content: '写一个快速开始章节。' }
  ]
});
```

也可以把适配器直接传给 `AiEditorOptions.adapter`，由 `ai-angular` 管理会话和文档事务。

## 配置

| 选项 | 类型 | 说明 |
| ---- | ---- | ---- |
| `baseUrl` | `string` | 必填。服务根地址或以 `/chat/completions` 结尾的完整地址 |
| `model` | `string` | 默认模型；可被 `request.model` 覆盖 |
| `apiKey` | `string` | 可选，生成 `Authorization: Bearer ...`；生产建议由代理注入 |
| `headers` | `Record<string, string>` | 额外请求头；如已提供 Authorization，则不会被 `apiKey` 覆盖 |
| `fetchImpl` | `typeof fetch` | 自定义 fetch，用于测试或宿主请求封装 |
| `defaultOptions` | `Record<string, unknown>` | 合并到请求体的默认参数，可被 `request.options` 覆盖 |

请求体合并顺序为：

```text
model/messages/stream → defaultOptions → request.options
```

`messages` 始终使用 `request.messages`，不会被扩展参数覆盖。

## 响应约定

适配器读取 `choices[0].delta`：

- `content` → `content-delta`
- `reasoning_content` / `reasoning` → `reasoning-delta`
- `finish_reason` → 最终 `done.finishReason`
- 顶层 `error.message` → `protocol` 错误

非 2xx 响应会读取最多 300 字符的错误文本并脱敏。无法解析的 SSE JSON 会抛出 `parse` 错误；网络读取失败会抛出 `network` 错误；请求中止会抛出 `aborted` 错误。

## 安全与 SSR

- 错误消息会擦除配置中的 API Key、敏感 header 值以及常见 Bearer/token 文本。
- 不要把完整请求 headers、请求体或代理日志直接暴露到前端事件。
- 该包可在 SSR 构建中导入，不会在模块加载时访问浏览器 API。
- 模型请求应由用户操作触发，不要在服务端渲染期间调用。
- 运行环境需提供 `fetch`、`ReadableStream` 和 `TextDecoder`；现代浏览器与 Node.js 22 均已内置。

## 版本兼容

`0.1.x` 与 `@ng-marked-editor/ai-core@0.1.x` 配套。新增厂商协议将按独立适配器包演进，避免把所有协议塞进同一个依赖。
