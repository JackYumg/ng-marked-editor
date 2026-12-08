/**
 * AIGC 统一请求与流事件协议。
 * 该文件不依赖 Angular、DOM 或任何模型厂商 SDK。
 */

/** 聊天消息角色 */
export type AiChatRole = 'system' | 'user' | 'assistant';

/** 宿主构造的聊天消息 */
export interface AiChatMessage {
  role: AiChatRole;
  content: string;
}

/** 发起一次 AI 流请求所需的数据 */
export interface AiStreamRequest {
  messages: AiChatMessage[];
  /** 模型名由宿主或适配器决定，核心层不写死 */
  model?: string;
  /** 取消信号，由会话内部控制器与宿主信号共同驱动 */
  signal?: AbortSignal;
  /** 其他厂商扩展参数，适配器可读取，但不得放入敏感信息日志 */
  options?: Record<string, unknown>;
}

/** 流结束原因，保留厂商原始值 */
export type AiFinishReason = string | null;

/** 模型思考增量，只进入独立思考区，不进入文档正文 */
export interface AiReasoningDeltaEvent {
  type: 'reasoning-delta';
  text: string;
}

/** 正文增量 */
export interface AiContentDeltaEvent {
  type: 'content-delta';
  text: string;
}

/** 流正常结束 */
export interface AiDoneEvent {
  type: 'done';
  finishReason?: AiFinishReason;
}

/** 流异常；适配器应抛出 AiStreamError，也可通过该事件传递 */
export interface AiErrorEvent {
  type: 'error';
  error: unknown;
}

/** 适配器产出的统一事件 */
export type AiStreamEvent =
  | AiReasoningDeltaEvent
  | AiContentDeltaEvent
  | AiDoneEvent
  | AiErrorEvent;

/** 模型协议适配器接口，新增厂商只需实现该接口 */
export interface AiStreamAdapter {
  stream(request: AiStreamRequest): AsyncIterable<AiStreamEvent> | Promise<AsyncIterable<AiStreamEvent>>;
}

/** 会话状态 */
export type AiSessionStatus =
  | 'idle'
  | 'preparing'
  | 'reasoning'
  | 'streaming'
  | 'awaiting-confirmation'
  | 'completed'
  | 'error'
  | 'cancelled';

/** 会话阶段事件，供 Angular 组件和宿主观测 */
export type AiSessionEvent =
  | { type: 'status-change'; status: AiSessionStatus; previousStatus: AiSessionStatus }
  | { type: 'reasoning-delta'; text: string; fullText: string }
  | { type: 'content-delta'; text: string; fullText: string }
  /** 同一帧内的正文增量已合并，UI 应只在该事件中更新文档 */
  | { type: 'content-flush'; fullText: string }
  | { type: 'done'; reasoning: string; content: string; finishReason?: AiFinishReason }
  | { type: 'error'; error: AiStreamError }
  /** 宿主事件监听器自身异常，已隔离，不代表模型流失败 */
  | { type: 'listener-error'; error: AiStreamError }
  | { type: 'cancel'; reason: 'user' | 'external' | 'destroy' }
  | { type: 'accept'; content: string }
  | { type: 'reject' };

/** 会话事件监听器 */
export type AiSessionListener = (event: AiSessionEvent) => void;

/** 错误分类，便于 UI 给出可诊断提示 */
export type AiStreamErrorCode =
  | 'aborted'
  | 'network'
  | 'http'
  | 'parse'
  | 'protocol'
  | 'invalid-state'
  | 'unknown';

/** 统一的流式请求错误，message 必须已经脱敏 */
export class AiStreamError extends Error {
  readonly code: AiStreamErrorCode;
  readonly status?: number;
  override readonly cause?: unknown;

  constructor(code: AiStreamErrorCode, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = 'AiStreamError';
    this.code = code;
    this.status = options.status;
    this.cause = options.cause;
  }
}
