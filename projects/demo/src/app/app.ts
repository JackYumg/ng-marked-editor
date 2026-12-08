import { Component, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  AiEditorBarComponent,
  AiEditorOptions,
  createInstructionMessages
} from '@ng-marked-editor/ai-angular';
import { AiStreamEvent, AiStreamRequest } from '@ng-marked-editor/ai-core';
import { isDarkTheme, NgMarkedEditorComponent, NgMarkedEditorOption, ThemeType } from 'ng-marked-editor';

const THEME_GROUPS: { label: string; themes: { value: ThemeType; label: string }[] }[] = [
  {
    label: 'GitHub',
    themes: [
      { value: 'default', label: 'GitHub Light' },
      { value: 'dark', label: 'GitHub Dark' },
      { value: 'github-dark-dimmed', label: 'GitHub Dark Dimmed' },
      { value: 'github-high-contrast', label: 'GitHub Dark High Contrast' },
      { value: 'github-light-high-contrast', label: 'GitHub Light High Contrast' }
    ]
  },
  {
    label: '编辑器',
    themes: [
      { value: 'vscode-dark', label: 'VS Code Dark+' },
      { value: 'vscode-light', label: 'VS Code Light+' },
      { value: 'one-dark', label: 'One Dark' },
      { value: 'one-light', label: 'One Light' },
      { value: 'dracula', label: 'Dracula' },
      { value: 'nord', label: 'Nord' },
      { value: 'solarized-dark', label: 'Solarized Dark' },
      { value: 'solarized-light', label: 'Solarized Light' },
      { value: 'gruvbox', label: 'Gruvbox' },
      { value: 'tokyo-night', label: 'Tokyo Night' },
      { value: 'monokai', label: 'Monokai' },
      { value: 'catppuccin-mocha', label: 'Catppuccin Mocha' },
      { value: 'catppuccin-latte', label: 'Catppuccin Latte' }
    ]
  },
  {
    label: '文档 / 印刷',
    themes: [
      { value: 'gitlab', label: 'GitLab' },
      { value: 'notion', label: 'Notion' },
      { value: 'gitbook', label: 'GitBook' },
      { value: 'material', label: 'Material' },
      { value: 'plain', label: '纯白文档' },
      { value: 'paper', label: '报纸印刷' }
    ]
  }
];

const INITIAL_MARKDOWN = `# NG Marked Editor

一个基于 **Angular 22**、\`marked\` 的 Markdown 编辑器组件，支持实时预览、代码高亮、KaTeX 公式、Mermaid 图表与 **SSR**。

## 功能

- 工具栏快捷操作：加粗、斜体、标题、列表、表格、引用、代码等
- 实时预览与源码查看
- 代码高亮（highlight.js）
- 行内公式 $E = mc^2$ 与行间公式
- Mermaid 流程图/时序图/甘特图等
- 撤销 / 回滚、全屏、放大、自动保存
- 主题切换：24 套内置风格
- 服务端渲染（SSR）安全

## 代码示例

\`\`\`ts
import { Component } from '@angular/core';
import { NgMarkedEditorComponent } from 'ng-marked-editor';

@Component({
  selector: 'app-root',
  imports: [NgMarkedEditorComponent],
  template: \`<ng-marked-editor [(ngModel)]="markdown"></ng-marked-editor>\`
})
export class App {
  markdown = '# Hello';
}
\`\`\`

## 表格

| 能力 | 说明 |
| ---- | ---- |
| 预览 | 实时渲染 Markdown |
| 公式 | KaTeX |
| 图表 | Mermaid |

## 行间公式

$$
\\int_0^1 x^2 dx = \\frac{1}{3}
$$

## Mermaid

\`\`\`mermaid
graph TD
A[开始] --> B{是否支持 SSR}
B -->|是| C[服务端渲染占位]
B -->|否| D[仅浏览器渲染]
C --> E[客户端 hydration 后渲染 SVG]
\`\`\`

> 提示：点击工具栏右侧的「预览 / 源码 / 全屏」按钮体验更多能力。
`;

@Component({
  selector: 'app-root',
  imports: [FormsModule, NgMarkedEditorComponent, AiEditorBarComponent],
  templateUrl: './app.html',
  styleUrl: './app.less'
})
export class App {
  @ViewChild('markdownEditor') editor?: NgMarkedEditorComponent;

  protected readonly title = 'ng-marked-editor';

  markdown = INITIAL_MARKDOWN;

  theme: ThemeType = 'default';

  readonly = false;

  /** Mock 流模式：success 正常、error 失败；停止可在生成过程中手动触发 */
  mockMode: 'success' | 'error' = 'success';
  aiAnimation = true;
  showReasoning = true;

  aiOptions: AiEditorOptions = {
    adapter: {
      stream: (request) => createMockStream(request, () => this.mockMode)
    },
    prepareRequest: (context) => ({
      messages: createInstructionMessages(context)
    }),
    animation: true,
    showReasoning: true
  };

  protected readonly themeGroups = THEME_GROUPS;

  get isDark(): boolean {
    return isDarkTheme(this.theme);
  }

  option: NgMarkedEditorOption = {
    saveOption: {
      autoSave: false,
      appKey: 'aigc-demo',
      interval: 10000
    },
    customUpload: false
  };

  lastSaved = '';

  get charCount(): number {
    return this.markdown.replace(/\s/g, '').length;
  }

  fileUploadChange = (file: File): Promise<string> => {
    // 演示：本地生成可访问地址；真实项目可替换为上传接口返回的地址
    return Promise.resolve(URL.createObjectURL(file));
  };

  onSave(value: string): void {
    this.lastSaved = new Date().toLocaleTimeString();
    console.log('[ng-marked-editor] save:', value.length, 'chars');
  }

  reset(): void {
    this.markdown = INITIAL_MARKDOWN;
  }

  /** 配置变化后重建 AI 组件选项，使动画与思考区开关立即生效 */
  refreshAiOptions(): void {
    this.aiOptions = {
      ...this.aiOptions,
      animation: this.aiAnimation,
      showReasoning: this.showReasoning
    };
  }
}

/**
 * 无密钥 Mock 流：按固定节奏输出思考与 Markdown 正文。
 * 支持 AbortSignal，停止后不再产生事件。
 */
async function* createMockStream(
  request: AiStreamRequest,
  getMode: () => 'success' | 'error'
): AsyncGenerator<AiStreamEvent> {
  const sleep = (ms: number) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    request.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });

  try {
    await sleep(220);
    yield { type: 'reasoning-delta', text: '正在理解指令与选中内容…\n' };
    await sleep(260);
    yield { type: 'reasoning-delta', text: 'Mock 模式不会上传文档，也不需要 API Key。' };

    if (getMode() === 'error') {
      await sleep(260);
      yield { type: 'error', error: new Error('模拟模型服务异常，请点击重试') };
      return;
    }

    const chunks = [
      '\n\n## AI 生成内容\n\n',
      '这是一段**流式生成**的 Markdown 示例。\n\n',
      '- 生成过程中可点击「停止」\n',
      '- 完成后可「接受」或「拒绝」\n',
      '- 接受后一次撤销即可还原\n\n',
      '> 当前为本地 Mock 数据，不代表真实模型输出。\n'
    ];
    for (const chunk of chunks) {
      await sleep(240);
      yield { type: 'content-delta', text: chunk };
    }
    yield { type: 'done', finishReason: 'stop' };
  } finally {
    // 生成器结束时无需额外清理；abort 由 sleep 拒绝并由会话归一化。
  }
}
