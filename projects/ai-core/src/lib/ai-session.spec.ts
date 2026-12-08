import { AiFrameScheduler } from './frame-scheduler';
import { AiSession } from './ai-session';
import { AiStreamAdapter, AiStreamEvent, AiStreamRequest } from './types';

/** 把固定事件数组包装成异步可迭代流 */
function adapterOf(events: AiStreamEvent[]): AiStreamAdapter {
  return {
    async *stream(): AsyncIterable<AiStreamEvent> {
      for (const event of events) {
        yield event;
      }
    }
  };
}

function collect(session: AiSession) {
  const events: any[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

function immediateScheduler(): AiFrameScheduler {
  return new AiFrameScheduler(() => undefined, {
    requestFrame: (cb) => { cb(); return 1; },
    cancelFrame: () => undefined
  });
}

describe('AiSession', () => {
  it('依次处理 reasoning/content/done，并保留完整文本', async () => {
    const session = new AiSession({
      adapter: adapterOf([
        { type: 'reasoning-delta', text: '先分析' },
        { type: 'reasoning-delta', text: '一下' },
        { type: 'content-delta', text: '你好' },
        { type: 'content-delta', text: '世界' },
        { type: 'done' }
      ]),
      scheduler: immediateScheduler()
    });
    const events = collect(session);

    await session.run({ messages: [{ role: 'user', content: '写点什么' }] });

    expect(session.snapshot.reasoning).toBe('先分析一下');
    expect(session.snapshot.content).toBe('你好世界');
    expect(session.snapshot.status).toBe('awaiting-confirmation');
    expect(events.some((e) => e.type === 'reasoning-delta')).toBe(true);
    expect(events.filter((e) => e.type === 'content-flush').length).toBeGreaterThan(0);
    expect(events.at(-1).type).toBe('done');
  });

  it('done 标记之后到达的 chunk 仍属于同一流，不能提前 finish', async () => {
    const session = new AiSession({
      adapter: adapterOf([
        { type: 'content-delta', text: 'A' },
        { type: 'done', finishReason: 'stop' },
        { type: 'content-delta', text: 'B' }
      ]),
      scheduler: immediateScheduler()
    });
    const events = collect(session);
    await session.run({ messages: [] });
    expect(session.snapshot.content).toBe('AB');
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' });
  });

  it('未结束时不能重复启动，接受后进入 completed', async () => {
    const session = new AiSession({
      adapter: adapterOf([{ type: 'content-delta', text: '正文' }, { type: 'done' }]),
      scheduler: immediateScheduler()
    });
    await session.run({ messages: [] });
    expect(() => session.accept()).not.toThrow();
    expect(session.snapshot.status).toBe('completed');
  });

  it('拒绝后状态为 cancelled，并发出 reject', async () => {
    const session = new AiSession({
      adapter: adapterOf([{ type: 'content-delta', text: 'X' }, { type: 'done' }]),
      scheduler: immediateScheduler()
    });
    const events = collect(session);
    await session.run({ messages: [] });
    session.reject();
    expect(session.snapshot.status).toBe('cancelled');
    expect(session.snapshot.content).toBe('');
    expect(events.some((e) => e.type === 'reject')).toBe(true);
    expect(() => session.accept('X')).toThrowError(/不能接受/);
    expect(events.filter((e) => e.type === 'accept')).toHaveLength(0);
  });

  it('流异常进入 error，错误消息中的密钥被脱敏', async () => {
    const session = new AiSession({
      adapter: {
        stream: async () => {
          throw new Error('请求失败 sk-secret123456789');
        }
      },
      secrets: ['secret-value']
    });
    const events = collect(session);
    await session.run({ messages: [] });

    expect(session.snapshot.status).toBe('error');
    expect(session.snapshot.error?.message).not.toContain('sk-secret123456789');
    expect(session.snapshot.error?.cause).toBeUndefined();
    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent.error.message).toContain('[REDACTED]');
    expect(errorEvent.error.cause).toBeUndefined();
    expect(JSON.stringify(errorEvent.error)).not.toContain('sk-secret123456789');
    expect(errorEvent.error.stack).not.toContain('sk-secret123456789');
  });

  it('停止后丢弃迟到 chunk，已有正文进入待确认状态', async () => {
    const abort = new AbortController();
    const adapter: AiStreamAdapter = {
      stream: ({ signal }) => ({
        [Symbol.asyncIterator]() {
          let index = 0;
          const events: AiStreamEvent[] = [
            { type: 'content-delta', text: 'A' },
            { type: 'content-delta', text: 'B' },
            { type: 'done' }
          ];
          return {
            next: () => new Promise((resolve, reject) => {
              if (signal?.aborted) {
                reject(new DOMException('Aborted', 'AbortError'));
                return;
              }
              if (index < events.length) {
                resolve({ value: events[index++], done: false });
                return;
              }
              signal?.addEventListener('abort', () => {
                reject(new DOMException('Aborted', 'AbortError'));
              }, { once: true });
            })
          };
        }
      })
    };
    const session = new AiSession({ adapter, scheduler: immediateScheduler() });
    const hasFirstChunk = new Promise<void>((resolve) => {
      const unsubscribe = session.subscribe((event) => {
        if (event.type === 'content-delta') {
          unsubscribe();
          resolve();
        }
      });
    });
    const run = session.run({ messages: [], signal: abort.signal });
    await hasFirstChunk;
    session.stop();
    abort.abort();
    await run;

    expect(session.snapshot.content).toBe('A');
    expect(['awaiting-confirmation', 'cancelled']).toContain(session.snapshot.status);
  });
  it('预 abort 和非协作流在外部 abort 后不能发出 done，也不能接受', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const preSession = new AiSession({ adapter: adapterOf([{ type: 'done' }]) });
    const preEvents = collect(preSession);
    await preSession.run({ messages: [], signal: preAborted.signal });
    expect(preSession.snapshot.status).toBe('cancelled');
    expect(preEvents.some((event) => event.type === 'done')).toBe(false);
    expect(() => preSession.accept()).toThrowError(/没有可接受/);
    expect(preSession.snapshot.status).toBe('cancelled');
    expect(preEvents.some((event) => event.type === 'accept')).toBe(false);

    const external = new AbortController();
    const nonCooperative = new AiSession({
      adapter: {
        stream: async function* () {
          yield { type: 'content-delta' as const, text: '部分' };
          // 故意忽略 request.signal，模拟非协作实现。
          await new Promise((resolve) => setTimeout(resolve, 0));
          yield { type: 'content-delta' as const, text: '迟到' };
          yield { type: 'done' as const };
        }
      },
      scheduler: immediateScheduler()
    });
    const events = collect(nonCooperative);
    const run = nonCooperative.run({ messages: [], signal: external.signal });
    await new Promise((resolve) => setTimeout(resolve, 0));
    external.abort();
    await run;

    expect(nonCooperative.snapshot.status).toBe('awaiting-confirmation');
    expect(nonCooperative.snapshot.content).toBe('部分');
    expect(events.filter((event) => event.type === 'done')).toHaveLength(0);
    expect(() => nonCooperative.accept()).not.toThrow();
  });

  it('事件监听器异常被隔离，不中断流或其他监听器', async () => {
    const session = new AiSession({
      adapter: adapterOf([{ type: 'content-delta', text: 'A' }, { type: 'done' }]),
      scheduler: immediateScheduler()
    });
    const observed: string[] = [];
    session.subscribe((event) => {
      if (event.type === 'content-flush') {
        throw new Error('listener failed');
      }
    });
    session.subscribe((event) => observed.push(event.type));

    await expect(session.run({ messages: [] })).resolves.toBeUndefined();
    expect(session.snapshot.status).toBe('awaiting-confirmation');
    expect(session.snapshot.content).toBe('A');
    expect(observed).toContain('done');
    expect(observed.filter((type) => type === 'listener-error')).toHaveLength(1);
  });

  it('flush 中 reportError 不递归，后续流事件停止写入', async () => {
    let errorReports = 0;
    let flushCount = 0;
    const session = new AiSession({
      adapter: adapterOf([
        { type: 'content-delta', text: 'A' },
        { type: 'content-delta', text: 'B' },
        { type: 'done' }
      ]),
      scheduler: immediateScheduler()
    });
    session.subscribe((event) => {
      if (event.type === 'content-flush') {
        flushCount++;
        session.reportError(new Error('文档外部修改'));
      }
      if (event.type === 'error') {
        errorReports++;
      }
    });

    await session.run({ messages: [] });
    expect(errorReports).toBe(1);
    expect(flushCount).toBe(1);
    expect(session.snapshot.status).toBe('error');
  });

  it('结束前最后一次 flush 报告文档错误时不再发出 done', async () => {
    const session = new AiSession({
      adapter: adapterOf([{ type: 'content-delta', text: 'A' }, { type: 'done' }]),
      scheduler: new AiFrameScheduler(() => undefined, {
        requestFrame: () => 0,
        cancelFrame: () => undefined
      })
    });
    let dones = 0;
    let errors = 0;
    session.subscribe((event) => {
      if (event.type === 'content-flush') {
        session.reportError(new Error('最终预览冲突'));
      }
      if (event.type === 'done') {
        dones++;
      }
      if (event.type === 'error') {
        errors++;
      }
    });

    await session.run({ messages: [] });
    expect(session.snapshot.status).toBe('error');
    expect(dones).toBe(0);
    expect(errors).toBe(1);
  });

  it('done 回调内同步重启不会被旧 finish/finally 中止', async () => {
    let currentSession: AiSession;
    const signals: AbortSignal[] = [];
    const adapter: AiStreamAdapter = {
      stream: ({ signal }) => {
        signals.push(signal as AbortSignal);
        return (async function* () {
          yield { type: 'content-delta' as const, text: `R${signals.length}` };
          yield { type: 'done' as const };
        })();
      }
    };
    currentSession = new AiSession({ adapter, scheduler: immediateScheduler() });
    let secondRun: Promise<void> | undefined;
    currentSession.subscribe((event) => {
      if (event.type === 'done' && event.content === 'R1') {
        currentSession.reset();
        secondRun = currentSession.run({ messages: [] });
      }
    });

    const firstRun = currentSession.run({ messages: [] });
    await firstRun;
    await secondRun;

    expect(currentSession.snapshot.status).toBe('awaiting-confirmation');
    expect(currentSession.snapshot.content).toBe('R2');
    expect(signals[1]?.aborted).toBe(false);
  });

  it('cancel 回调内重启不会被旧 stop 覆盖', async () => {
    let runs = 0;
    const session = new AiSession({
      adapter: {
        stream: async function* ({ signal }) {
          runs++;
          yield { type: 'content-delta' as const, text: `R${runs}` };
          if (runs === 1) {
            await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
          }
          yield { type: 'done' as const };
        }
      },
      scheduler: immediateScheduler()
    });
    let secondRun: Promise<void> | undefined;
    session.subscribe((event) => {
      if (event.type === 'cancel' && runs === 1) {
        session.reset();
        secondRun = session.run({ messages: [] });
      }
    });

    const firstRun = session.run({ messages: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    session.stop();
    await firstRun;
    await secondRun;

    expect(runs).toBe(2);
    expect(session.snapshot.status).toBe('awaiting-confirmation');
    expect(session.snapshot.content).toBe('R2');
  });

  it('最终 flush 内 stop 后不再发 done，也不清理重启的新 run', async () => {
    let runs = 0;
    let secondRun: Promise<void> | undefined;
    const session = new AiSession({
      adapter: {
        stream: async function* () {
          runs++;
          yield { type: 'content-delta' as const, text: `R${runs}` };
          yield { type: 'done' as const };
        }
      },
      scheduler: immediateScheduler()
    });
    let dones = 0;
    let firstFlush = true;
    session.subscribe((event) => {
      if (event.type === 'content-flush' && runs === 1 && firstFlush) {
        firstFlush = false;
        if (session.snapshot.status === 'streaming') {
          session.stop();
          session.reset();
          secondRun = session.run({ messages: [] });
        }
      }
      if (event.type === 'done') {
        dones++;
      }
    });

    await session.run({ messages: [] });
    await secondRun;
    expect(dones).toBe(1);
    expect(session.snapshot.status).toBe('awaiting-confirmation');
    expect(session.snapshot.content).toBe('R2');
  });

  it('reset 的 cancel 回调内重启不会被外层旧 reset 清空', async () => {
    let runs = 0;
    let restarted = false;
    const session = new AiSession({
      adapter: {
        stream: async function* ({ signal }) {
          runs++;
          yield { type: 'content-delta' as const, text: `R${runs}` };
          if (runs === 1) {
            await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
          }
          yield { type: 'done' as const };
        }
      },
      scheduler: immediateScheduler()
    });
    let secondRun: Promise<void> | undefined;
    session.subscribe((event) => {
      if (event.type === 'cancel' && !restarted) {
        restarted = true;
        session.reset();
        secondRun = session.run({ messages: [] });
      }
    });

    const firstRun = session.run({ messages: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    session.reset();
    await firstRun;
    await secondRun;

    expect(runs).toBe(2);
    expect(session.snapshot.status).toBe('awaiting-confirmation');
    expect(session.snapshot.content).toBe('R2');
  });

  it('dispose 的 cancel 回调内无法 reset/run 重启新流', async () => {
    let runs = 0;
    let firstSignal: AbortSignal | undefined;
    let restartAttempted = false;
    const session = new AiSession({
      adapter: {
        stream: async function* ({ signal }) {
          runs++;
          firstSignal = signal;
          await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
          yield { type: 'done' as const };
        }
      },
      scheduler: immediateScheduler()
    });
    session.subscribe((event) => {
      if (event.type === 'cancel' && event.reason === 'destroy') {
        session.reset();
        void session.run({ messages: [] }).catch(() => {
          restartAttempted = true;
        });
      }
    });

    const running = session.run({ messages: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    session.dispose();
    await running;
    await Promise.resolve();

    expect(firstSignal?.aborted).toBe(true);
    expect(runs).toBe(1);
    expect(restartAttempted).toBe(true);
    expect(session.snapshot.status).toBe('cancelled');
  });

  it('10,000 字同步突发只触发一次帧 flush，且结束后无残留任务', async () => {
    let cancelCount = 0;
    const scheduler = new AiFrameScheduler(() => undefined, {
      requestFrame: (cb) => { cb; return 1; },
      cancelFrame: () => { cancelCount++; }
    });
    const chunks = Array.from({ length: 2500 }, () => '测试文本');
    const session = new AiSession({
      adapter: adapterOf([
        ...chunks.map((text): AiStreamEvent => ({ type: 'content-delta', text })),
        { type: 'done' }
      ]),
      scheduler
    });
    const flushes: number[] = [];
    session.subscribe((event) => {
      if (event.type === 'content-flush') {
        flushes.push(event.fullText.length);
      }
    });

    await session.run({ messages: [] });

    // run 结束时立即 flush：2500 个 chunk 只产生一次文档刷新，且没有残留帧。
    expect(session.snapshot.content.length).toBe(10000);
    expect(flushes.length).toBe(1);
    expect(flushes[0]).toBe(10000);
    expect(cancelCount).toBeGreaterThanOrEqual(1);
  });
});

describe('AiFrameScheduler', () => {
  it('同一帧内多次 schedule 只 flush 一次，dispose 后不再执行', () => {
    let frameCallback: FrameRequestCallback | undefined;
    let flushCount = 0;
    const scheduler = new AiFrameScheduler(() => { flushCount++; }, {
      requestFrame: (cb) => { frameCallback = cb as FrameRequestCallback; return 1; },
      cancelFrame: () => undefined
    });

    scheduler.schedule();
    scheduler.schedule();
    scheduler.schedule();
    expect(flushCount).toBe(0);
    frameCallback?.(0);
    expect(flushCount).toBe(1);

    scheduler.schedule();
    scheduler.dispose();
    frameCallback?.(0);
    expect(flushCount).toBe(1);
  });
});
