# @ng-marked-editor/ai-angular

Angular standalone AIGC 原地指令条，包含：

- 指令输入、生成、停止、接受、拒绝和重试。
- 独立的思考过程折叠区，推理内容不进入 Markdown 正文。
- 流式增量帧合并、状态播报、错误提示和键盘操作。
- 与主包文档事务连接：接受一次撤销、拒绝完整还原、外部修改冲突保护。
- 明暗主题同步、减少动态效果偏好和 SSR 安全渲染。

一期只提供编辑器上方的原地指令条；右侧对话面板、多轮会话和逐段 diff 不在当前版本内。

## 安装

```bash
npm install \
  ng-marked-editor \
  @ng-marked-editor/ai-core \
  @ng-marked-editor/ai-angular

# 使用 OpenAI 兼容接口时
npm install @ng-marked-editor/ai-openai
```

版本要求：

| 包 | 版本 |
| -- | ---- |
| Angular | `^22.3.0` |
| `ng-marked-editor` | `^0.0.17`，需要 AI 文档事务 API |
| `@ng-marked-editor/ai-core` | `^0.1.0` |
| `@ng-marked-editor/ai-angular` | `0.1.x` |

主包本身不静态依赖任何 AI 包；不安装本包时，原有编辑器功能不受影响。

## 最小 Mock 示例

下面的适配器不访问网络，可用于验证指令条和文档事务：

```ts
import { Component, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgMarkedEditorComponent } from 'ng-marked-editor';
import {
  AiEditorBarComponent,
  AiEditorOptions,
  AiStreamEvent,
  AiStreamRequest,
  createInstructionMessages
} from '@ng-marked-editor/ai-angular';

async function* mockStream(request: AiStreamRequest): AsyncIterable<AiStreamEvent> {
  yield { type: 'reasoning-delta', text: '先理解指令，再生成 Markdown。' };
  yield { type: 'content-delta', text: '\n\n## AI 初稿\n\n' };
  yield { type: 'content-delta', text: '这是一段可接受或拒绝的生成内容。' };
  yield { type: 'done', finishReason: 'stop' };
}

@Component({
  selector: 'app-editor-with-ai',
  imports: [FormsModule, NgMarkedEditorComponent, AiEditorBarComponent],
  template: `
    <ai-editor-bar
      [editor]="editor"
      [options]="aiOptions"
      [theme]="theme"
      (aiEvent)="onAiEvent($event)"
    />
    <ng-marked-editor
      #editor
      [(ngModel)]="markdown"
      [theme]="theme"
    />
  `
})
export class EditorWithAiComponent {
  @ViewChild('editor', { static: true }) editor!: NgMarkedEditorComponent;
  markdown = '# 原文';
  theme = 'default' as const;

  aiOptions: AiEditorOptions = {
    adapter: { stream: mockStream },
    prepareRequest: (context) => ({
      messages: createInstructionMessages(context)
    }),
    animation: true,
    showReasoning: true
  };

  onAiEvent(event: unknown): void {
    // 可用于宿主埋点；不要在这里记录完整请求或敏感 header。
    console.log('ai event', event);
  }
}
```

`#editor` 模板引用与 `@ViewChild` 都指向同一个编辑器实例。指令条必须放在编辑器附近，并在视图初始化后完成关联。

## 接入 OpenAI 兼容服务

将 Mock 适配器替换为真实适配器：

```ts
import { OpenAiCompatibleAdapter } from '@ng-marked-editor/ai-openai';

const aiOptions: AiEditorOptions = {
  adapter: new OpenAiCompatibleAdapter({
    baseUrl: '/api/ai', // 推荐使用自己的后端代理
    model: 'your-model'
  }),
  prepareRequest: (context) => ({
    messages: createInstructionMessages(context)
  })
};
```

不要把真实 API Key 写在 Angular 源码中。浏览器直连仅适合本地调试；生产环境应由后端代理注入密钥并实施鉴权、限流和审计。

## 请求上下文与文档边界

`prepareRequest` 由宿主控制，库不会擅自上传整篇文档：

```ts
interface AiPrepareContext {
  instruction: string;   // 用户指令
  selectedText: string;  // 当前选中文本，无选区时为空
  documentValue: string; // 当前全文，供宿主按需使用
  generatedText: string; // 上一次已生成正文，重试时可用
}
```

只发送指令和选中文本：

```ts
prepareRequest: (context) => ({
  messages: createInstructionMessages(context)
})
```

确实需要全文时，由宿主显式加入：

```ts
prepareRequest: (context) => ({
  messages: [
    {
      role: 'system',
      content: '你是 Markdown 写作助手，请直接输出修改后的完整文档。'
    },
    {
      role: 'user',
      content: `指令：${context.instruction}\n\n文档：\n${context.documentValue}`
    }
  ]
})
```

注意：默认文档事务采用“基线前缀 + 本次生成全文 + 基线后缀”的替换方式。如果让模型返回**整篇文档**，应使用空选区插入模式或在宿主层明确替换范围；一期默认交互更适合“根据指令生成/改写选中片段”，不是整篇文档逐段 diff。

`prepareRequest` 可以返回 Promise，用于先从宿主服务获取上下文或临时凭证。构造失败时不会修改原文，并显示重试入口。

## 文档事务行为

一次生成开始时，主包会固定：

- `baseValue`：生成前全文。
- `range`：当前选区；无选区时为光标位置。
- 原始选区，用于拒绝后恢复。

生成中的每次刷新都基于固定基线计算，避免 token 增量导致位置漂移；这些预览不进入撤销栈。

- **接受**：提交最终值，只增加一次历史记录，随后可用一次撤销还原。
- **拒绝/停止后拒绝**：恢复基线全文和原选区，不增加历史。
- **生成中外部修改 `value`**：事务判定冲突并失效，不覆盖用户的新内容；此时请由宿主提示后重新发起。
- **只读/表单禁用**：不能创建 AI 文档会话。
- **组件销毁**：取消订阅和请求；未确认的预览会还原。

需要自定义 UI 时，可直接使用主包 API：

```ts
const session = editor.createAiSession({ replaceSelection: true });
session.update('生成中的完整文本'); // 不写历史
session.commit();                  // 一次撤销记录
session.restore();                 // 还原基线
```

相关错误包括 `AiDocumentConflictError` 和 `AiDocumentReadonlyError`。

## 组件 API

### 输入

| 输入 | 类型 | 必填 | 说明 |
| ---- | ---- | ---- | ---- |
| `editor` | `NgMarkedEditorComponent` | 是 | 关联的编辑器实例 |
| `options` | `AiEditorOptions` | 是 | 适配器、请求构造器和显示配置 |
| `theme` | `ThemeType` | 否 | 与编辑器一致的主题，用于外部指令条明暗配色 |

### AiEditorOptions

| 字段 | 默认值 | 说明 |
| ---- | ------ | ---- |
| `adapter` | - | `AiStreamAdapter`，必填 |
| `prepareRequest` | - | 同步或异步请求构造器，必填 |
| `showReasoning` | `true` | 是否显示思考过程；关闭后仍会消费推理事件，但不渲染 |
| `animation` | `true` | `false` 时每个正文增量立即刷新，不等待动画帧 |
| `placeholder` | `描述你希望生成或修改的内容` | 输入框占位文本 |
| `startLabel` | `生成` | 主按钮文本 |
| `secrets` | `[]` | 额外需要从错误消息中擦除的敏感值 |

系统开启“减少动态效果”时会自动停用增量帧动画。组件本身没有装饰性过渡动画。

### 输出与公开方法

- `(aiEvent)`：输出 `status`、`reasoning-delta`、`content-delta`、`content-flush`、`done`、`error`、`accept`、`reject`、`cancel` 事件，便于宿主埋点；另以 `error` 转发已隔离的 `listener-error`。载荷只包含状态、增量/完整正文、思考文本和错误，不包含请求 messages、headers 或密钥；正文可能包含模型生成的敏感内容，宿主仍应按业务要求处理。事件监听器抛错不会中断模型流。
- `start()`：开始生成，也可通过模板引用调用。
- `stop()`：停止当前流。
- `accept()`：接受当前临时结果。
- `reject()`：拒绝并恢复原文。
- `onInputKeydown(event)`：输入框键盘处理。

键盘：

- `Ctrl/Cmd + Enter`：提交指令。
- `Esc`：生成中停止。
- `Tab`：在输入框和按钮间移动；焦点样式可见。

状态区域使用 `role="status"`，错误使用 `role="alert"`；思考区使用原生 `<details>`，默认折叠。

## SSR

指令条模板和稳定 input id 可在服务端渲染，不会在模块加载时访问 `window`。服务端不会执行 `start()`，因此不会调用 `prepareRequest` 或模型接口。主题、禁用状态和初始文案应保证服务端与客户端一致，避免水合差异。

## 错误处理与重试

错误消息显示在指令条内，并提供“重试”。重试会：

1. 还原上一次尚未确认的临时文档；
2. 清空旧思考和正文；
3. 使用当前指令与最新选区重新构造请求。

若错误来自文档冲突，不应盲目重试覆盖用户修改；先让用户确认当前文档，再开始新的生成。

## 后续范围

- 二期：右侧多轮对话面板，复用协议、请求上下文和文档事务。
- 三期：更多模型协议独立适配包、整篇文档结构化替换与逐段 diff。

当前不提供自动 Agent 执行、工具调用、云端会话存储或密钥管理服务。
