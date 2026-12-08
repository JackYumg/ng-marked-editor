import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild,
  inject
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  AiFrameScheduler,
  AiSession,
  AiSessionStatus,
  AiStreamError,
  AiStreamRequest
} from '@ng-marked-editor/ai-core';
import { AiDocumentConflictError, AiDocumentReadonlyError, AiDocumentSession, isDarkTheme, NgMarkedEditorComponent, ThemeType } from 'ng-marked-editor';
import {
  AiEditorEvent,
  AiEditorOptions,
  AiPrepareContext,
  readSelectedText
} from './ai-editor.types';

/** 模块内递增 id，保证同页多个指令条的 label 关联且 SSR/CSR 渲染顺序一致 */
let nextInputId = 0;

/**
 * AIGC 原地指令条。
 *
 * 使用方式：把本组件放在 ng-marked-editor 附近，并通过 [editor] 关联。
 * 组件只负责交互、状态与文档事务，消息内容由宿主 prepareRequest 决定。
 */
@Component({
  selector: 'ai-editor-bar',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <section class="ai-bar" [class.ai-bar--busy]="isBusy" [class.ai-bar--dark]="dark" [attr.aria-busy]="isBusy">
      <div class="ai-bar__row">
        <label class="ai-bar__label" [attr.for]="inputId">AI 指令</label>
        <textarea
          #instructionInput
          class="ai-bar__input"
          [id]="inputId"
          rows="2"
          [(ngModel)]="instruction"
          [disabled]="isBusy"
          [placeholder]="options.placeholder || '描述你希望生成或修改的内容'"
          (keydown)="onInputKeydown($event)"
        ></textarea>
        <button
          type="button"
          class="ai-bar__button ai-bar__button--primary"
          [disabled]="!canStart"
          (click)="start()"
        >{{ options.startLabel || '生成' }}</button>
        <button
          type="button"
          class="ai-bar__button"
          [disabled]="!isBusy"
          (click)="stop()"
        >停止</button>
        <button
          type="button"
          class="ai-bar__button ai-bar__button--accept"
          [disabled]="!canConfirm"
          (click)="accept()"
        >接受</button>
        <button
          type="button"
          class="ai-bar__button"
          [disabled]="!canReject"
          (click)="reject()"
        >拒绝</button>
      </div>

      <div class="ai-bar__status" role="status" aria-live="polite">
        {{ statusText }}
      </div>

      @if (errorMessage) {
        <div class="ai-bar__error" role="alert">
          <span>{{ errorMessage }}</span>
          <button type="button" class="ai-bar__button" (click)="start()">重试</button>
        </div>
      }

      @if (options.showReasoning !== false && reasoning) {
        <details class="ai-bar__reasoning">
          <summary>思考过程</summary>
          <pre>{{ reasoning }}</pre>
        </details>
      }
    </section>
  `,
  styles: [`
    :host { display: block; width: 100%; }
    .ai-bar {
      --ai-border: var(--md-border, var(--md-border-color, #d8dee9));
      --ai-bg: var(--md-bg, var(--md-bg-color, #fff));
      --ai-text: var(--md-text, var(--md-text-color, #2e3440));
      --ai-muted: var(--md-text-muted, var(--md-text-secondary, #6b7280));
      --ai-surface: var(--md-surface, var(--md-button-bg, #f5f7fa));
      --ai-input-bg: var(--md-bg, var(--md-input-bg, #fff));
      --ai-primary: var(--md-link, var(--md-primary-color, #4c8bf5));
      --ai-error: #b42318;
      box-sizing: border-box;
      border: 1px solid var(--ai-border);
      border-radius: 8px;
      padding: 12px;
      background: var(--ai-bg);
      color: var(--ai-text);
      font-size: 14px;
    }
    .ai-bar--dark {
      --ai-border: #30363d;
      --ai-bg: #161b22;
      --ai-text: #e6edf3;
      --ai-muted: #8b949e;
      --ai-surface: #21262d;
      --ai-input-bg: #0d1117;
      --ai-primary: #1f6feb;
      --ai-error: #ff7b72;
      color-scheme: dark;
    }
    .ai-bar__row { display: flex; gap: 8px; align-items: stretch; flex-wrap: wrap; }
    .ai-bar__label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
    .ai-bar__input {
      flex: 1 1 280px;
      min-width: 200px;
      resize: vertical;
      box-sizing: border-box;
      padding: 10px 12px;
      border: 1px solid var(--ai-border);
      border-radius: 6px;
      background: var(--ai-input-bg);
      color: inherit;
      font: inherit;
      line-height: 1.5;
    }
    .ai-bar__input:focus-visible,
    .ai-bar__button:focus-visible,
    .ai-bar__reasoning summary:focus-visible {
      outline: 2px solid var(--ai-primary);
      outline-offset: 2px;
    }
    .ai-bar__button {
      min-height: 40px;
      padding: 8px 16px;
      border: 1px solid var(--ai-border);
      border-radius: 6px;
      background: var(--ai-surface);
      color: inherit;
      font: inherit;
      cursor: pointer;
    }
    .ai-bar__button:hover:not(:disabled) { filter: brightness(0.96); }
    .ai-bar__button:disabled { opacity: .5; cursor: not-allowed; }
    .ai-bar__button--primary {
      border-color: var(--ai-primary);
      background: var(--ai-primary);
      color: #fff;
    }
    .ai-bar__status { min-height: 22px; margin-top: 6px; color: var(--ai-muted); }
    .ai-bar__error { display: flex; gap: 8px; align-items: center; justify-content: space-between; margin-top: 8px; color: var(--ai-error); }
    .ai-bar__reasoning { margin-top: 8px; border-top: 1px dashed var(--ai-border); padding-top: 8px; }
    .ai-bar__reasoning summary { cursor: pointer; min-height: 32px; }
    .ai-bar__reasoning pre {
      max-height: 220px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      margin: 8px 0 0;
      font: inherit;
      color: var(--ai-muted);
    }
    @media (prefers-reduced-motion: reduce) {
      .ai-bar * { transition: none !important; animation: none !important; }
    }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class AiEditorBarComponent implements OnChanges, OnDestroy {
  private readonly cdr = inject(ChangeDetectorRef);
  private session?: AiSession;
  private documentSession?: AiDocumentSession;
  private unsubscribeSession?: () => void;
  private inputId = `ai-instruction-${nextInputId++}`;
  /** 使停止/重建前尚未完成的 prepareRequest 失效 */
  private preparationToken = 0;

  @ViewChild('instructionInput') instructionInput?: ElementRef<HTMLTextAreaElement>;

  /** 关联的编辑器组件实例 */
  @Input({ required: true }) editor!: NgMarkedEditorComponent;
  @Input({ required: true }) options!: AiEditorOptions;
  /** 与编辑器保持一致的主题；指令条位于编辑器外部时用于同步明暗配色 */
  @Input() theme?: ThemeType;
  /** 外部事件输出，便于宿主做埋点或错误提示 */
  @Output() aiEvent = new EventEmitter<AiEditorEvent>();

  instruction = '';
  status: AiSessionStatus = 'idle';
  reasoning = '';
  content = '';
  errorMessage = '';

  private get animationEnabled(): boolean {
    if (this.options.animation === false) {
      return false;
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
    return true;
  }

  get isBusy(): boolean {
    return ['preparing', 'reasoning', 'streaming'].includes(this.status);
  }

  get dark(): boolean {
    return !!this.theme && isDarkTheme(this.theme);
  }

  get canStart(): boolean {
    return !!this.instruction.trim()
      && !!this.editor?.isEditable()
      && !this.isBusy;
  }

  get canConfirm(): boolean {
    return !!this.editor?.isEditable()
      && !!this.documentSession?.active
      && !!this.content
      && ['awaiting-confirmation', 'error', 'cancelled'].includes(this.status);
  }

  get canReject(): boolean {
    return this.isBusy
      || ['awaiting-confirmation', 'error', 'cancelled'].includes(this.status);
  }

  get statusText(): string {
    const labels: Record<AiSessionStatus, string> = {
      idle: '输入指令后开始生成',
      preparing: '正在连接模型…',
      reasoning: '正在思考…',
      streaming: '正在生成正文…',
      'awaiting-confirmation': '生成完成，请选择接受或拒绝',
      completed: '已接受生成结果',
      error: '生成失败，可重试或拒绝',
      cancelled: '已取消，可接受或拒绝已生成内容'
    };
    return labels[this.status];
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['options'] && !changes['options'].firstChange) {
      this.rebuildSession();
    }
  }

  /** 启动生成；也可供宿主通过模板引用直接调用 */
  async start(): Promise<void> {
    if (!this.canStart || !this.options) {
      return;
    }
    const preparationToken = ++this.preparationToken;
    this.errorMessage = '';
    const previousGenerated = this.content;
    this.reasoning = '';
    this.content = '';

    // 重试会放弃上一次尚未确认的临时结果；若用户已外部修改，保留新值并中止本次启动。
    if (this.documentSession?.active) {
      try {
        this.documentSession.restore();
        this.documentSession = undefined;
      } catch (error) {
        if (error instanceof AiDocumentConflictError) {
          this.handleDocumentError(error);
          this.documentSession = undefined;
          this.cdr.markForCheck();
          return;
        }
        throw error;
      }
    }

    try {
      this.documentSession = this.editor.createAiSession();
    } catch (error) {
      this.errorMessage = error instanceof Error ? error.message : '当前编辑器不可用';
      this.cdr.markForCheck();
      return;
    }

    this.ensureSession();
    this.session!.reset();
    this.session!.beginPreparation();
    const context: AiPrepareContext = {
      instruction: this.instruction.trim(),
      selectedText: readSelectedText(this.editor),
      documentValue: this.editor.value,
      generatedText: previousGenerated
    };

    let request: AiStreamRequest;
    try {
      request = await this.options.prepareRequest(context);
    } catch (error) {
      if (preparationToken !== this.preparationToken) {
        return;
      }
      this.handlePreparationError(error);
      // 准备阶段还没有正文，直接释放事务，避免残留会话阻塞下一次生成。
      this.restoreEmptyDocumentSession();
      return;
    }

    if (preparationToken !== this.preparationToken) {
      return;
    }
    if (this.status !== 'preparing' || !this.documentSession?.active) {
      this.restoreEmptyDocumentSession();
      return;
    }
    try {
      await this.session?.run(request);
    } finally {
      // 失败/取消且没有正文时才自动还原；已有部分正文必须保留给用户接受或拒绝。
      if (this.documentSession?.active && this.isFailedOrCancelled() && !this.content) {
        this.documentSession.restore();
        this.documentSession = undefined;
      }
      this.cdr.markForCheck();
    }
  }

  stop(): void {
    this.preparationToken++;
    this.session?.stop();
    if (!this.content) {
      this.restoreEmptyDocumentSession();
    }
    this.cdr.markForCheck();
  }

  accept(): void {
    this.preparationToken++;
    if (!this.documentSession) {
      return;
    }
    if (!this.editor.isEditable()) {
      this.handleDocumentError(new AiDocumentReadonlyError());
      this.cdr.markForCheck();
      return;
    }
    try {
      this.documentSession.commit();
      this.session?.accept(this.content);
      this.session?.reset();
      this.instruction = '';
      this.reasoning = '';
      this.content = '';
      this.errorMessage = '';
      this.documentSession = undefined;
      this.focusInput();
    } catch (error) {
      this.handleDocumentError(error);
    }
    this.cdr.markForCheck();
  }

  reject(): void {
    this.preparationToken++;
    if (this.isBusy) {
      this.session?.stop();
    }
    let conflictError: unknown;
    try {
      this.documentSession?.restore();
    } catch (error) {
      if (error instanceof AiDocumentConflictError) {
        conflictError = error;
      }
    }
    this.session?.reject();
    this.session?.reset();
    this.documentSession = undefined;
    this.reasoning = '';
    this.content = '';
    this.focusInput();
    if (conflictError) {
      this.handleDocumentError(conflictError);
    } else {
      this.errorMessage = '';
      this.status = 'idle';
    }
    this.cdr.markForCheck();
  }

  onInputKeydown(event: KeyboardEvent): void {
    // Ctrl/Cmd + Enter 提交；Esc 停止或拒绝，避免普通 Enter 与换行冲突。
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void this.start();
    } else if (event.key === 'Escape' && this.isBusy) {
      event.preventDefault();
      this.stop();
    }
  }

  ngOnDestroy(): void {
    this.preparationToken++;
    if (this.documentSession?.active) {
      try {
        this.documentSession.restore();
      } catch (error) {
        // 外部修改优先：冲突时保留用户新值，销毁过程不再向宿主上报 UI 错误。
        if (!(error instanceof AiDocumentConflictError)) {
          throw error;
        }
      }
    }
    this.unsubscribeSession?.();
    this.session?.dispose();
    this.session = undefined;
    this.documentSession = undefined;
  }

  private ensureSession(): void {
    if (this.session) {
      return;
    }
    this.session = new AiSession({
      adapter: this.options.adapter,
      secrets: this.options.secrets,
      scheduler: this.animationEnabled
        ? undefined
        : new AiFrameScheduler(() => undefined, {
          // 关闭动画时同步刷新每个增量，不等待下一帧。
          requestFrame: (callback) => {
            callback();
            return 0;
          },
          cancelFrame: () => undefined
        })
    });
    this.unsubscribeSession = this.session.subscribe((event) => {
      switch (event.type) {
        case 'status-change':
          this.status = event.status;
          this.aiEvent.emit({
            type: 'status',
            status: event.status,
            previousStatus: event.previousStatus
          });
          break;
        case 'reasoning-delta':
          this.reasoning = event.fullText;
          this.aiEvent.emit({
            type: 'reasoning-delta',
            status: this.status,
            text: event.text,
            reasoning: event.fullText
          });
          break;
        case 'content-delta':
          this.aiEvent.emit({
            type: 'content-delta',
            status: this.status,
            text: event.text,
            content: event.fullText
          });
          break;
        case 'content-flush':
          this.content = event.fullText;
          this.writeDocument(event.fullText);
          this.aiEvent.emit({
            type: 'content-flush',
            status: this.status,
            content: event.fullText
          });
          break;
        case 'done':
          this.reasoning = event.reasoning;
          this.content = event.content;
          this.editor?.setAiPreviewActive(false);
          if (!this.animationEnabled) {
            this.writeDocument(event.content);
          }
          this.aiEvent.emit({
            type: 'done',
            status: this.status,
            reasoning: event.reasoning,
            content: event.content,
            finishReason: event.finishReason
          });
          break;
        case 'error':
          this.errorMessage = event.error.message;
          this.editor?.setAiPreviewActive(false);
          this.aiEvent.emit({ type: 'error', error: event.error, status: this.status });
          break;
        case 'listener-error':
          this.aiEvent.emit({ type: 'error', error: event.error, status: this.status });
          break;
        case 'cancel':
          this.editor?.setAiPreviewActive(false);
          this.aiEvent.emit({ type: 'cancel', status: this.status, reason: event.reason });
          break;
        case 'accept':
          this.aiEvent.emit({ type: 'accept', content: event.content, status: this.status });
          break;
        case 'reject':
          this.aiEvent.emit({ type: 'reject', status: this.status });
          break;
        default:
          break;
      }
      this.cdr.markForCheck();
    });
  }

  private writeDocument(fullText: string): void {
    if (!this.documentSession?.active) {
      return;
    }
    try {
      this.documentSession.update(fullText);
    } catch (error) {
      this.handleDocumentError(error);
    }
  }

  private handleDocumentError(error: unknown): void {
    const normalized = error instanceof AiStreamError
      ? error
      : new AiStreamError('unknown', error instanceof Error ? error.message : '文档操作失败');
    this.errorMessage = normalized.message;
    this.session?.reportError(normalized);
  }

  private handlePreparationError(error: unknown): void {
    const normalized = new AiStreamError(
      'protocol',
      error instanceof Error ? error.message : '构造 AI 请求失败'
    );
    this.errorMessage = normalized.message;
    this.session?.reportError(normalized);
    this.cdr.markForCheck();
  }

  private rebuildSession(): void {
    this.preparationToken++;
    if (this.documentSession?.active) {
      this.documentSession.restore();
      this.documentSession = undefined;
    }
    this.unsubscribeSession?.();
    this.session?.dispose();
    this.session = undefined;
    this.status = 'idle';
    this.content = '';
    this.reasoning = '';
    this.errorMessage = '';
  }

  private restoreEmptyDocumentSession(): void {
    if (!this.documentSession?.active) {
      return;
    }
    try {
      this.documentSession.restore();
    } catch {
      // 外部修改导致冲突时保留用户文档，仅释放本地事务引用。
    } finally {
      this.documentSession = undefined;
    }
  }

  /** 通过方法读取最新状态，避免 TS 将 await 前的窄化状态沿用到 await 后 */
  private isFailedOrCancelled(): boolean {
    return this.status === 'cancelled' || this.status === 'error';
  }

  private focusInput(): void {
    if (typeof setTimeout === 'undefined') {
      return;
    }
    setTimeout(() => this.instructionInput?.nativeElement.focus(), 0);
  }
}
