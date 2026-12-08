# @ng-marked-editor/ai-core

框架无关的 AIGC 流式协议、会话状态机、帧合并调度器与敏感信息脱敏工具。

- 不依赖 Angular、编辑器组件或模型厂商 SDK。
- 支持推理增量与正文增量分离、停止、重试、错误分类和旧流隔离。
- 浏览器优先使用 `requestAnimationFrame`，SSR 或测试环境使用定时器降级。
- 可与任意 UI 框架配合；Angular 指令条位于 `@ng-marked-editor/ai-angular`。

## 安装

```bash
npm install @ng-marked-editor/ai-core
```

当前版本为 `0.1.x`。它与 `@ng-marked-editor/ai-openai`、`@ng-marked-editor/ai-angular` 的 `0.1.x` 配套使用。

## 自定义适配器

适配器只需实现 `stream()`，返回异步可迭代的统一事件：

```ts
import {
  AiSession,
  AiStreamAdapter,
  AiStreamRequest,
  AiStreamEvent
} from '@ng-marked-editor/ai-core';

const adapter: AiStreamAdapter = {
  async *stream(request: AiStreamRequest): AsyncIterable<AiStreamEvent> {
    // 在这里调用你的模型服务，并把厂商响应转换为以下事件。
    yield { type: 'reasoning-delta', text: '先分析指令。' };
    yield { type: 'content-delta', text: '# 生成结果' };
    yield { type: 'done', finishReason: 'stop' };
  }
};

const session = new AiSession({
  adapter,
  // 可选：额外需要从错误消息中擦除的密钥。
  secrets: []
});

const unsubscribe = session.subscribe((event) => {
  if (event.type === 'reasoning-delta') {
    console.log('思考全文：', event.fullText);
  }
  if (event.type === 'content-flush') {
    // 同一帧内的正文增量已合并；在这里更新文档或界面。
    console.log('正文全文：', event.fullText);
  }
  if (event.type === 'error') {
    console.error(event.error.code, event.error.message);
  }
});

await session.run({
  messages: [{ role: 'user', content: '写一个标题' }],
  // signal 可选；会话 stop() 也会中止当前请求。
});

console.log(session.snapshot.status);
console.log(session.snapshot.content);

unsubscribe();
session.dispose();
```

`AiStreamRequest` 包含 `messages`、可选 `model`、`signal` 和厂商扩展 `options`。库不会自动读取或上传编辑器全文，消息内容完全由宿主构造。

## 会话状态

状态流转覆盖：

```text
idle → preparing → reasoning → streaming → awaiting-confirmation
                 ↘ error / cancelled
awaiting-confirmation → completed / cancelled
```

常用方法：

| 方法 | 说明 |
| ---- | ---- |
| `run(request)` | 启动一次生成；等待确认或运行中不能重复启动，失败/取消后可重试 |
| `stop()` | 中止请求；已有正文进入待确认状态 |
| `accept(content?)` | 将待确认会话标记为完成；文档提交由 UI/事务层负责 |
| `reject()` | 标记拒绝并清空待确认正文；文档恢复由 UI/事务层负责 |
| `reset()` | 回到 idle，允许同一实例再次运行 |
| `reportError(error)` | 上报文档事务等外部错误 |
| `dispose()` | 取消请求、移除监听并销毁调度器；销毁后不能再次运行 |

`accept()` / `reject()` 只管理会话状态，不会自动修改 Markdown 文档。Angular 场景请使用 `ai-angular`，或通过主包的 `createAiSession()` 连接文档事务。

## 事件与渲染

- `reasoning-delta`：更新思考区，不应写入正文。
- `content-delta`：原始正文增量，适合统计或调试。
- `content-flush`：按帧合并后的完整正文，推荐只在该事件中刷新编辑器和预览。
- `done`、`error`、`cancel`、`accept`、`reject`、`status-change`：用于状态展示与埋点。

帧调度器可单独使用：

```ts
import { AiFrameScheduler } from '@ng-marked-editor/ai-core';

const scheduler = new AiFrameScheduler(() => {
  // 执行合并后的刷新
});

scheduler.schedule();
scheduler.cancelPending(); // 取消待执行帧，但实例仍可继续使用
scheduler.dispose();       // 永久销毁，通常在组件销毁时调用
```

也可以向 `AiSession` 注入自定义调度器，用于测试或关闭增量动画。

## 错误与脱敏

`AiStreamError.code` 包括：

- `aborted`：用户取消或请求中止。
- `network`：网络或流读取失败。
- `http`：非 2xx 响应，可能带有 `status`。
- `parse`：SSE/JSON 解析失败。
- `protocol`：响应结构或调用顺序不符合协议。
- `invalid-state`：重复启动、销毁后运行等状态错误。
- `unknown`：其他异常。

错误消息会自动脱敏 Authorization、Bearer、常见 token/secret 字段；构造会话时传入的 `secrets` 也会被替换。宿主仍应避免把请求体、消息或自定义 header 原样写入日志。

## SSR

核心包不在模块初始化时访问 `window` 或 `document`。服务端没有 `requestAnimationFrame` 时会降级到定时器；实际模型请求应由用户在浏览器中触发，不应在服务端渲染期间自动执行。

## 相关包

- `@ng-marked-editor/ai-openai`：OpenAI Chat Completions 兼容 SSE 适配器。
- `@ng-marked-editor/ai-angular`：Angular 指令条、思考区和文档确认流程。
- `ng-marked-editor`：编辑器本体与文档事务 API。
