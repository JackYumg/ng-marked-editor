import { AiChatMessage, AiSessionStatus, AiStreamAdapter, AiStreamError, AiStreamEvent, AiStreamRequest } from '@ng-marked-editor/ai-core';
import { AiDocumentSession, NgMarkedEditorComponent } from 'ng-marked-editor';

/** prepareRequest 的输入上下文，文档内容必须由宿主显式选择是否提供 */
export interface AiPrepareContext {
  /** 用户在指令条输入的内容 */
  instruction: string;
  /** 当前选中的 Markdown 文本，无选区时为空字符串 */
  selectedText: string;
  /** 编辑器全文，仅当宿主主动读取并加入消息时才会上传 */
  documentValue: string;
  /** 当前会话已生成的正文，重试时可用 */
  generatedText: string;
}

/** 宿主负责构造消息与鉴权，库不会擅自把整篇文档放入请求 */
export type AiPrepareRequest = (
  context: AiPrepareContext
) => AiStreamRequest | Promise<AiStreamRequest>;

/** AI 指令条组件配置 */
export interface AiEditorOptions {
  /** 模型协议适配器，例如 OpenAiCompatibleAdapter 或 Mock 适配器 */
  adapter: AiStreamAdapter;
  /** 宿主请求构造器 */
  prepareRequest: AiPrepareRequest;
  /** 是否显示思考过程区域，默认 true */
  showReasoning?: boolean;
  /** 是否启用帧合并的增量动画；false 时每个 chunk 立即刷新，默认 true */
  animation?: boolean;
  /** 输入框占位文本 */
  placeholder?: string;
  /** 开始按钮文本 */
  startLabel?: string;
  /** 自定义额外密钥，用于错误脱敏 */
  secrets?: string[];
}

/** 组件向宿主输出的可观测事件；不包含请求消息、headers 或密钥 */
export interface AiEditorEvent {
  type:
    | 'status'
    | 'reasoning-delta'
    | 'content-delta'
    | 'content-flush'
    | 'done'
    | 'error'
    | 'accept'
    | 'reject'
    | 'cancel';
  status?: AiSessionStatus;
  previousStatus?: AiSessionStatus;
  error?: AiStreamError;
  /** 当前完整正文；accept/done/content-flush 时提供 */
  content?: string;
  /** 本次增量文本 */
  text?: string;
  /** 当前完整思考文本 */
  reasoning?: string;
  finishReason?: string | null;
  reason?: 'user' | 'external' | 'destroy';
}

/**
 * 从编辑器组件读取当前选区文本。
 * 优先使用 textarea 的 selectionStart/End，避免 getSelection() 强制 focus。
 */
export function readSelectedText(editor: NgMarkedEditorComponent): string {
  const textarea = editor.textareaRef?.nativeElement;
  if (!textarea) {
    return '';
  }
  const start = textarea.selectionStart ?? 0;
  const end = textarea.selectionEnd ?? start;
  return editor.value.slice(start, end);
}

/** 构造仅包含指令与选中文本的默认消息，供 demo 和简单场景使用 */
export function createInstructionMessages(context: AiPrepareContext): AiChatMessage[] {
  const selected = context.selectedText
    ? `\n\n选中文本：\n${context.selectedText}`
    : '';
  return [{
    role: 'user',
    content: `${context.instruction}${selected}\n\n请直接输出 Markdown 正文，不要输出解释。`
  }];
}

/** 创建适配器事件的辅助类型，供 Mock 流和测试使用 */
export type { AiStreamEvent, AiStreamRequest, AiDocumentSession };
