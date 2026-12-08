import { AiFrameScheduler } from './frame-scheduler';
import { redactSensitiveText } from './redaction';
import {
  AiDoneEvent,
  AiSessionEvent,
  AiSessionListener,
  AiSessionStatus,
  AiStreamAdapter,
  AiStreamError,
  AiStreamRequest,
  AiStreamEvent
} from './types';

/** 创建会话的配置 */
export interface AiSessionOptions {
  adapter: AiStreamAdapter;
  /** 测试或 SSR 可注入自定义帧调度器 */
  scheduler?: AiFrameScheduler;
  /** 额外需要从错误消息中擦除的密钥 */
  secrets?: string[];
}

/**
 * 框架无关的 AIGC 会话状态机。
 * 负责流消费、状态转换、停止、错误分类与正文帧合并；
 * 不直接操作文档，由 UI 层监听 content-flush 并写入事务。
 */
export class AiSession {
  private readonly adapter: AiStreamAdapter;
  private readonly scheduler: AiFrameScheduler;
  private readonly secrets: string[];
  private readonly listeners = new Set<AiSessionListener>();

  private status: AiSessionStatus = 'idle';
  private reasoningText = '';
  private contentText = '';
  private lastError?: AiStreamError;
  private abortController?: AbortController;
  private running = false;
  private stopRequested = false;
  private rejected = false;
  private flushing = false;
  private disposed = false;
  /** 每次启动递增，防止上一次流的迟到回调影响新一次运行 */
  private runId = 0;

  constructor(options: AiSessionOptions) {
    this.adapter = options.adapter;
    this.secrets = options.secrets ?? [];
    this.scheduler = options.scheduler ?? new AiFrameScheduler(() => undefined);
    // 即使调度器由外部注入，也必须绑定当前会话的 flush 行为。
    this.scheduler.setFlushCallback(() => this.flushContent());
  }

  get snapshot(): {
    status: AiSessionStatus;
    reasoning: string;
    content: string;
    error?: AiStreamError;
  } {
    return {
      status: this.status,
      reasoning: this.reasoningText,
      content: this.contentText,
      error: this.lastError
    };
  }

  /** 订阅会话事件，返回取消订阅函数 */
  subscribe(listener: AiSessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 宿主构造请求期间进入 preparing，使停止操作可以取消尚未发起的 run */
  beginPreparation(): void {
    if (this.disposed) {
      throw new AiStreamError('invalid-state', '会话已销毁');
    }
    if (this.running) {
      throw new AiStreamError('invalid-state', '当前会话正在运行');
    }
    this.reasoningText = '';
    this.contentText = '';
    this.lastError = undefined;
    this.stopRequested = false;
    this.rejected = false;
    this.setStatus('preparing');
  }

  /**
   * 启动一次请求。error/cancelled/completed 状态下再次调用视为重试，会清空旧文本。
   */
  async run(request: AiStreamRequest): Promise<void> {
    if (this.disposed) {
      throw new AiStreamError('invalid-state', '会话已销毁');
    }
    if (this.running || ['reasoning', 'streaming', 'awaiting-confirmation'].includes(this.status)) {
      throw new AiStreamError('invalid-state', '当前会话正在等待处理，不能重复启动');
    }

    this.reasoningText = '';
    this.contentText = '';
    this.lastError = undefined;
    this.stopRequested = false;
    this.rejected = false;
    this.running = true;
    const currentRunId = ++this.runId;
    this.setStatus('preparing');

    const controller = new AbortController();
    this.abortController = controller;

    // 宿主传入的 signal 与内部停止控制器联动；外部 abort 必须更新会话状态，
    // 否则忽略 signal 的非协作流结束后仍可能被误判为 done。
    const onExternalAbort = () => {
      if (currentRunId !== this.runId || this.disposed) {
        return;
      }
      if (this.running || this.status === 'preparing') {
        this.handleStopped('external');
      }
      controller.abort();
    };
    if (request.signal) {
      if (request.signal.aborted) {
        onExternalAbort();
      } else {
        request.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    if (this.stopRequested || request.signal?.aborted) {
      this.handleStopped(request.signal?.aborted ? 'external' : 'user');
      request.signal?.removeEventListener('abort', onExternalAbort);
      return;
    }

    let doneEvent: AiDoneEvent | undefined;
    try {
      const iterable = await this.adapter.stream({
        ...request,
        signal: controller.signal
      });
      for await (const event of iterable) {
        if (currentRunId !== this.runId || !this.running || controller.signal.aborted) {
          break;
        }
        if (event.type === 'done') {
          // 厂商流中的 done 是结束标记，不代表调用方必须立即停止迭代。
          doneEvent = event;
          continue;
        }
        this.handleStreamEvent(event);
        if (this.status === 'awaiting-confirmation' || this.status === 'error') {
          break;
        }
      }
      if (currentRunId === this.runId
        && this.running
        && this.abortController === controller
        && this.status !== 'awaiting-confirmation'
        && this.status !== 'error') {
        this.finish(currentRunId, controller, doneEvent);
      }
    } catch (error) {
      if (currentRunId !== this.runId || this.abortController !== controller) {
        // 已被更新的运行取代，忽略旧流异常。
      } else if (this.status === 'error') {
        // reportError 已发布过错误，避免 abort 把它覆盖为 cancelled。
      } else if (this.stopRequested || controller.signal.aborted) {
        this.handleStopped(this.stopRequested ? 'user' : 'external');
      } else {
        this.handleError(error);
      }
    } finally {
      if (currentRunId === this.runId && this.abortController === controller) {
        this.running = false;
        this.abortController = undefined;
      }
      request.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** 用户主动停止；已生成正文保留并进入待确认状态 */
  stop(): void {
    if (this.disposed) {
      return;
    }
    if (!this.running && this.status !== 'preparing') {
      return;
    }
    this.handleStopped('user');
  }
  /**
   * 由文档适配层报告不可继续的错误（例如外部修改导致冲突）。
   * 会中止流消费并保留已生成内容供用户选择接受或拒绝。
   */
  reportError(error: unknown): void {
    this.running = false;
    this.abortController?.abort();
    this.handleError(error);
  }

  /** 接受生成结果，由 UI 层完成文档 commit 后调用 */
  accept(content = this.contentText): void {
    if (this.rejected || !['awaiting-confirmation', 'error', 'cancelled'].includes(this.status)) {
      throw new AiStreamError('invalid-state', `当前状态 ${this.status} 不能接受结果`);
    }
    if (!content) {
      throw new AiStreamError('invalid-state', '没有可接受的生成内容');
    }
    const wasError = this.status === 'error';
    const previousStatus = this.status;
    this.scheduler.flush();
    if (this.rejected || this.status !== previousStatus || (!wasError && this.status === 'error')) {
      throw new AiStreamError('invalid-state', '文档状态已变化，不能接受结果');
    }
    this.setStatus('completed');
    this.emit({ type: 'accept', content });
  }

  /** 拒绝生成结果，由 UI 层完成文档 restore 后调用 */
  reject(): void {
    if (!['awaiting-confirmation', 'error', 'cancelled'].includes(this.status)) {
      throw new AiStreamError('invalid-state', `当前状态 ${this.status} 不能拒绝结果`);
    }
    this.rejected = true;
    this.running = false;
    this.abortController?.abort();
    this.scheduler.cancelPending();
    this.contentText = '';
    this.setStatus('cancelled');
    this.emit({ type: 'reject' });
  }

  /** 清空会话并回到 idle，便于下一次指令 */
  reset(): void {
    if (this.disposed) {
      return;
    }
    const entryRunId = this.runId;
    if (this.running) {
      this.stop();
    }
    // stop 会同步发出 cancel；监听器可能已经 reset/run。
    // 此时旧 reset 必须让位，不能递增 runId 清掉新运行。
    if (this.runId !== entryRunId) {
      return;
    }
    // 使尚未退出的旧 run 失效，避免其 catch/finally 覆盖重置后的状态。
    this.runId++;
    this.reasoningText = '';
    this.contentText = '';
    this.lastError = undefined;
    this.rejected = false;
    this.scheduler.cancelPending();
    this.setStatus('idle');
  }

  /** 销毁会话，取消请求与帧任务 */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    // 先进入不可逆的销毁态：cancel 监听器即使同步 reset/run，也不能创建新 controller。
    const wasActive = this.running || ['preparing', 'reasoning', 'streaming'].includes(this.status);
    this.disposed = true;
    this.runId++;
    this.stopRequested = true;
    this.running = false;
    const wasRunning = Boolean(this.abortController);
    this.abortController?.abort();
    if (wasActive) {
      this.status = 'cancelled';
    }
    this.scheduler.dispose();
    if (wasRunning) {
      this.emit({ type: 'cancel', reason: 'destroy' });
    }
    this.listeners.clear();
  }

  private handleStreamEvent(event: AiStreamEvent): void {
    switch (event.type) {
      case 'reasoning-delta':
        if (!event.text) {
          return;
        }
        this.reasoningText += event.text;
        if (this.status === 'preparing') {
          this.setStatus('reasoning');
        }
        this.emit({
          type: 'reasoning-delta',
          text: event.text,
          fullText: this.reasoningText
        });
        break;
      case 'content-delta':
        if (!event.text) {
          return;
        }
        this.contentText += event.text;
        if (this.status !== 'streaming') {
          this.setStatus('streaming');
        }
        this.emit({
          type: 'content-delta',
          text: event.text,
          fullText: this.contentText
        });
        this.scheduler.schedule();
        break;
      case 'done':
        // done 由 run() 在迭代器结束时统一处理，避免提前终止后续 chunk。
        break;
      case 'error':
        throw event.error;
      default:
        throw new AiStreamError('protocol', '未知的流事件类型');
    }
  }

  private finish(runId: number, controller: AbortController, event?: AiDoneEvent): void {
    if (!this.running || runId !== this.runId || this.abortController !== controller) {
      return;
    }
    this.scheduler.flush();
    if (!this.running || this.status === 'error' || this.rejected) {
      return;
    }
    if (runId !== this.runId || this.abortController !== controller) {
      return;
    }
    this.running = false;
    this.setStatus('awaiting-confirmation');
    if (runId === this.runId && this.abortController === controller) {
      this.emit({
        type: 'done',
        reasoning: this.reasoningText,
        content: this.contentText,
        finishReason: event?.finishReason
      });
    }
  }

  private handleStopped(reason: 'user' | 'external' = 'user'): void {
    if (this.disposed) {
      return;
    }
    if (this.status === 'cancelled' || this.status === 'awaiting-confirmation') {
      return;
    }
    const runId = this.runId;
    const controller = this.abortController;
    this.stopRequested = true;
    this.running = false;
    // 只中止本次 controller；flush 中若同步重启，不能影响新请求。
    controller?.abort();
    this.scheduler.flush();
    if (runId !== this.runId || this.abortController !== controller
      || this.status === 'error' || this.rejected) {
      return;
    }
    const nextStatus = this.contentText ? 'awaiting-confirmation' : 'cancelled';
    this.setStatus(nextStatus);
    // 先提交终态再通知；cancel 回调内 reset/run 后本函数不再写任何状态。
    if (runId === this.runId && this.abortController === controller) {
      this.emit({ type: 'cancel', reason });
    }
  }

  private handleError(error: unknown): void {
    if (this.status === 'error' && this.lastError) {
      return;
    }
    const normalized = this.normalizeError(error);
    this.lastError = normalized;
    this.running = false;
    this.setStatus('error');
    // 先进入 error 终态，使 flush 中 reportError 幂等返回；
    // 最后一次正文刷新后再发事件，监听器重启不会被旧流程覆盖。
    this.scheduler.flush();
    if (this.status === 'error' && this.lastError === normalized) {
      this.emit({ type: 'error', error: normalized });
    }
  }

  private normalizeError(error: unknown): AiStreamError {
    // 不保留原始 cause：网络/SDK 异常的 cause.message、request headers 或嵌套对象
    // 可能包含完整密钥。仅保留已经脱敏的外层消息和 HTTP status。
    if (error instanceof AiStreamError) {
      return new AiStreamError(error.code, this.sanitize(error.message), {
        status: error.status
      });
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      return new AiStreamError('aborted', '请求已取消');
    }
    const message = error instanceof Error ? error.message : String(error);
    return new AiStreamError('unknown', this.sanitize(message || 'AI 请求失败'));
  }

  private sanitize(message: string): string {
    return redactSensitiveText(message, this.secrets);
  }

  private flushContent(): void {
    if (this.disposed || this.flushing) {
      return;
    }
    this.flushing = true;
    try {
      this.emit({ type: 'content-flush', fullText: this.contentText });
    } finally {
      this.flushing = false;
    }
  }

  private setStatus(next: AiSessionStatus): void {
    if (this.status === next) {
      return;
    }
    const previousStatus = this.status;
    this.status = next;
    this.emit({ type: 'status-change', status: next, previousStatus });
  }

  private emit(event: AiSessionEvent): void {
    if (this.disposed && event.type !== 'cancel') {
      return;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        if (event.type !== 'listener-error') {
          const normalized = this.normalizeError(error);
          this.emit({ type: 'listener-error', error: normalized });
        }
      }
    }
  }
}
