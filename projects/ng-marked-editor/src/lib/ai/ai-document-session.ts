import {
  AiDocumentConflictError,
  AiDocumentRange,
  AiDocumentReadonlyError,
  AiDocumentSession,
  AiDocumentSessionOptions
} from './ai-document';

/**
 * 会话所需的宿主能力，由 NgMarkedEditorComponent 实现。
 * 这样会话逻辑可以脱离 Angular 组件单独测试。
 * @internal
 */
export interface AiDocumentSessionHost {
  getValue(): string;
  getSelectionRange(): AiDocumentRange;
  isEditable(): boolean;
  /** 仅刷新文档、表单、预览与自动保存，不写历史 */
  applyPreviewValue(value: string): void;
  /** 事务结束时恢复普通预览渲染频率 */
  setAiPreviewActive?(active: boolean): void;
  /** 确保基线值位于撤销栈顶；返回临时基线检查点，null 表示无需压入 */
  prepareBaseHistory(baseValue: string): AiHistoryCheckpoint | null;
  /** 接受结果后压入最终值并清空重做栈；push=false 用于内容与基线相同的 no-op 接受 */
  commitHistory(finalValue: string, push?: boolean): void;
  /** 拒绝时恢复检查点；冲突时丢弃 AI 临时值之后的历史分支并保留用户当前值 */
  rollbackBaseHistory(checkpoint: AiHistoryCheckpoint | null, baseValue: string, conflicted?: boolean, currentValue?: string): void;
  /** 恢复 textarea 选区 */
  restoreSelection(range: AiDocumentRange): void;
}

/** 临时基线在历史栈中的检查点，仅供主包事务实现使用 */
export interface AiHistoryCheckpoint {
  pushed: boolean;
  index: number;
  /** 会话开始前的 redo 快照；拒绝时恢复，避免误删用户真实的重做分支 */
  redoStack?: Array<{ value?: string }>;
}

type SessionState = 'active' | 'committed' | 'restored' | 'conflicted';

/**
 * AI 文档事务的默认实现。
 * 一个实例只对应一次生成，接受或拒绝后不可复用。
 */
export class AiDocumentSessionImpl implements AiDocumentSession {
  readonly baseValue: string;
  readonly range: AiDocumentRange;
  /** 临时基线历史检查点，供主包提交时清理 AI 分支 @internal */
  readonly checkpoint: AiHistoryCheckpoint | null;

  private readonly host: AiDocumentSessionHost;
  private lastAppliedValue: string;
  private state: SessionState = 'active';
  private text = '';

  constructor(host: AiDocumentSessionHost, options: AiDocumentSessionOptions = {}) {
    if (!host.isEditable()) {
      throw new AiDocumentReadonlyError();
    }
    this.host = host;
    this.baseValue = host.getValue();
    const selection = host.getSelectionRange();
    const start = Math.max(0, Math.min(selection.start, this.baseValue.length));
    const end = Math.max(start, Math.min(selection.end, this.baseValue.length));
    this.range = options.replaceSelection === false
      ? { start, end: start }
      : { start, end };
    this.lastAppliedValue = this.baseValue;
    this.checkpoint = host.prepareBaseHistory(this.baseValue);
  }

  get currentValue(): string {
    return this.lastAppliedValue;
  }

  get active(): boolean {
    return this.state === 'active';
  }

  get generatedText(): string {
    return this.text;
  }

  update(generatedText: string): void {
    this.assertActive();
    this.assertEditable();
    if (!this.isCurrent()) {
      this.state = 'conflicted';
      this.cleanupConflictedHistory();
      this.host.setAiPreviewActive?.(false);
      throw new AiDocumentConflictError();
    }
    this.text = generatedText;
    const { start, end } = this.range;
    const nextValue = this.baseValue.slice(0, start) + generatedText + this.baseValue.slice(end);
    this.host.applyPreviewValue(nextValue);
    this.lastAppliedValue = nextValue;
  }

  commit(): string {
    if (this.state === 'committed') {
      return this.lastAppliedValue;
    }
    this.assertActive();
    this.assertEditable();
    if (!this.isCurrent()) {
      this.state = 'conflicted';
      this.cleanupConflictedHistory();
      this.host.setAiPreviewActive?.(false);
      throw new AiDocumentConflictError();
    }

    if (this.lastAppliedValue === this.baseValue) {
      // 生成结果与原文相同也是“接受”：清理 AI 临时分支并清空 redo，但不新增重复历史。
      this.host.commitHistory(this.lastAppliedValue, false);
    } else {
      this.host.commitHistory(this.lastAppliedValue);
    }
    this.state = 'committed';
    this.host.setAiPreviewActive?.(false);

    const caret = this.range.start + this.text.length;
    this.host.restoreSelection({ start: caret, end: caret });
    return this.lastAppliedValue;
  }

  restore(): string {
    if (this.state === 'restored') {
      return this.baseValue;
    }
    if (this.state === 'committed') {
      throw new Error('AI 会话已接受，不能再拒绝');
    }

    if (this.state === 'active') {
      if (!this.isCurrent()) {
        this.state = 'conflicted';
        this.cleanupConflictedHistory();
        this.host.setAiPreviewActive?.(false);
        throw new AiDocumentConflictError();
      }
      this.host.rollbackBaseHistory(this.checkpoint, this.baseValue, false, this.baseValue);
      this.host.applyPreviewValue(this.baseValue);
      this.host.restoreSelection(this.range);
      this.state = 'restored';
      this.lastAppliedValue = this.baseValue;
      this.host.setAiPreviewActive?.(false);
    } else if (this.state === 'conflicted') {
      // 冲突时保留用户的新文档；重复清理不再重复抛错，也不回写基线。
      return this.host.getValue();
    }
    this.state = 'restored';
    this.lastAppliedValue = this.baseValue;
    return this.baseValue;
  }

  isCurrent(): boolean {
    return this.host.getValue() === this.lastAppliedValue;
  }

  private assertActive(): void {
    if (this.state === 'conflicted') {
      throw new AiDocumentConflictError();
    }
    if (this.state !== 'active') {
      throw new Error(`AI 会话当前状态为 ${this.state}，不能继续操作`);
    }
  }

  private assertEditable(): void {
    if (!this.host.isEditable()) {
      throw new AiDocumentReadonlyError();
    }
  }

  /** 冲突后历史可能已包含用户在临时值上的输入，必须移除 AI 分支 */
  private cleanupConflictedHistory(): void {
    this.host.rollbackBaseHistory(this.checkpoint, this.baseValue, true, this.host.getValue());
  }
}
