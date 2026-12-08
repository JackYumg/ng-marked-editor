/**
 * 帧合并调度器：同一帧内的多次正文增量只触发一次渲染。
 * 浏览器优先使用 requestAnimationFrame，SSR/测试环境降级为 setTimeout(0)。
 */
export class AiFrameScheduler {
  private scheduled = false;
  private disposed = false;
  private timerId: ReturnType<typeof setTimeout> | number | null = null;

  private readonly requestFrame: (callback: () => void) => number;
  private readonly cancelFrame: (id: number) => void;

  constructor(
    private flushCallback: () => void,
    options: {
      requestFrame?: (callback: () => void) => number;
      cancelFrame?: (id: number) => void;
    } = {}
  ) {
    const global = globalThis as typeof globalThis & {
      requestAnimationFrame?: (callback: FrameRequestCallback) => number;
      cancelAnimationFrame?: (id: number) => void;
    };

    this.requestFrame = options.requestFrame
      ?? ((callback) => {
        if (typeof global.requestAnimationFrame === 'function') {
          return global.requestAnimationFrame(() => callback());
        }
        return setTimeout(callback, 0) as unknown as number;
      });

    this.cancelFrame = options.cancelFrame
      ?? ((id) => {
        if (typeof global.cancelAnimationFrame === 'function') {
          global.cancelAnimationFrame(id);
        } else {
          clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
        }
      });
  }

  /** 替换 flush 回调，供会话在注入调度器时绑定自身行为 */
  setFlushCallback(callback: () => void): void {
    this.flushCallback = callback;
  }

  /** 安排一次 flush；重复调用会合并到同一次任务 */
  schedule(): void {
    if (this.disposed || this.scheduled) {
      return;
    }
    this.scheduled = true;
    const frameId = this.requestFrame(() => {
      this.scheduled = false;
      this.timerId = null;
      if (!this.disposed) {
        this.flushCallback();
      }
    });
    // 同步 requestFrame（关闭动画）会在赋值前执行回调，此时不再保留过期 id。
    if (this.scheduled) {
      this.timerId = frameId;
    }
  }

  /** 立即执行待刷新内容，并取消尚未触发的帧；没有待刷新内容时不重复渲染 */
  flush(): void {
    if (!this.scheduled) {
      return;
    }
    if (this.timerId !== null) {
      this.cancelFrame(this.timerId as number);
    }
    this.scheduled = false;
    this.timerId = null;
    if (!this.disposed) {
      this.flushCallback();
    }
  }

  /** 取消尚未执行的帧，但保留调度器供下一次会话复用 */
  cancelPending(): void {
    if (this.scheduled && this.timerId !== null) {
      this.cancelFrame(this.timerId as number);
    }
    this.scheduled = false;
    this.timerId = null;
  }

  /** 取消待执行任务；dispose 后不再接受调度 */
  dispose(): void {
    this.disposed = true;
    this.cancelPending();
  }
}
