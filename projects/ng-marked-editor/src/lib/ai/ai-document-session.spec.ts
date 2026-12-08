import { AiDocumentSessionHost, AiDocumentSessionImpl, AiHistoryCheckpoint } from './ai-document-session';

/**
 * 构造会话测试用的内存宿主。
 * 仅验证事务算法，不依赖 Angular TestBed。
 */
function createHost(initialValue: string, selectionStart: number, selectionEnd: number) {
  let value = initialValue;
  let editable = true;
  const history: string[] = [initialValue];
  let redo: string[] = [];
  const selections: Array<{ start: number; end: number }> = [];
  const formValues: string[] = [];
  const previewActive: boolean[] = [];

  const host: AiDocumentSessionHost = {
    getValue: () => value,
    getSelectionRange: () => ({ start: selectionStart, end: selectionEnd }),
    isEditable: () => editable,
    applyPreviewValue: (next) => {
      value = next;
      formValues.push(next);
    },
    setAiPreviewActive: (active) => previewActive.push(active),
    prepareBaseHistory: (base): AiHistoryCheckpoint | null => {
      if (history[history.length - 1] === base) {
        return { pushed: false, index: history.length - 1 };
      }
      history.push(base);
      return { pushed: true, index: history.length - 1 };
    },
    commitHistory: (final, push = true) => {
      if (push) {
        history.push(final);
      }
      redo = [];
    },
    rollbackBaseHistory: (checkpoint, base, conflicted = false, currentValue) => {
      if (!checkpoint) {
        return;
      }
      if (conflicted) {
        history.splice(checkpoint.index + 1);
        if (checkpoint.pushed) {
          history.splice(checkpoint.index, 1);
        }
        const nextValue = currentValue ?? value;
        if (history[history.length - 1] !== nextValue) {
          history.push(nextValue);
        }
        redo = [];
      } else if (checkpoint.pushed && history[checkpoint.index] === base) {
        history.splice(checkpoint.index, 1);
      }
    },
    restoreSelection: (range) => selections.push(range)
  };

  return {
    host,
    setEditable: (v: boolean) => { editable = v; },
    setValue: (v: string) => { value = v; },
    get value() { return value; },
    get history() { return history; },
    get redo() { return redo; },
    get selections() { return selections; },
    get formValues() { return formValues; },
    get previewActive() { return previewActive; }
  };
}

describe('AiDocumentSessionImpl', () => {
  it('在选区中间流式替换，并始终使用固定区间拼接', () => {
    const ctx = createHost('A[旧]C', 2, 3);
    const session = new AiDocumentSessionImpl(ctx.host);

    session.update('X');
    session.update('XY');

    expect(ctx.value).toBe('A[XY]C');
    expect(session.generatedText).toBe('XY');
    expect(ctx.formValues).toEqual(['A[X]C', 'A[XY]C']);
    expect(session.isCurrent()).toBe(true);
  });

  it('接受后只增加一条历史，光标移动到生成文本末尾', () => {
    const ctx = createHost('AB', 1, 1);
    const session = new AiDocumentSessionImpl(ctx.host);
    session.update('AI');
    const finalValue = session.commit();

    expect(finalValue).toBe('AAIB');
    expect(ctx.history).toEqual(['AB', 'AAIB']);
    expect(ctx.redo).toEqual([]);
    expect(ctx.selections.at(-1)).toEqual({ start: 3, end: 3 });
    expect(session.active).toBe(false);
  });

  it('拒绝后恢复原文与原选区，且不新增历史', () => {
    const ctx = createHost('A[旧]C', 2, 3);
    const session = new AiDocumentSessionImpl(ctx.host);
    session.update('新内容');
    const restored = session.restore();

    expect(restored).toBe('A[旧]C');
    expect(ctx.value).toBe('A[旧]C');
    expect(ctx.history).toEqual(['A[旧]C']);
    expect(ctx.selections.at(-1)).toEqual({ start: 2, end: 3 });
    expect(session.active).toBe(false);
  });

  it('replaceSelection=false 时只在起点插入', () => {
    const ctx = createHost('A[旧]C', 2, 3);
    const session = new AiDocumentSessionImpl(ctx.host, { replaceSelection: false });
    session.update('X');

    expect(ctx.value).toBe('A[X旧]C');
    expect(session.range).toEqual({ start: 2, end: 2 });
  });

  it('只读或禁用时拒绝创建会话', () => {
    const ctx = createHost('ABC', 0, 0);
    ctx.setEditable(false);
    expect(() => new AiDocumentSessionImpl(ctx.host)).toThrowError(/只读或禁用/);
  });

  it('外部修改文档后拒绝继续写入，避免覆盖新值', () => {
    const ctx = createHost('ABC', 1, 1);
    const session = new AiDocumentSessionImpl(ctx.host);
    session.update('X');
    ctx.setValue('用户手动修改');

    expect(session.isCurrent()).toBe(false);
    expect(() => session.update('XY')).toThrowError(/外部修改/);
    expect(() => session.commit()).toThrowError(/外部修改/);
    // update/commit 已报告冲突；restore 幂等清理，绝不覆盖用户的新内容。
    expect(() => session.restore()).not.toThrow();
    expect(ctx.value).toBe('用户手动修改');
    expect(session.active).toBe(false);
    expect(() => session.restore()).not.toThrow();
    expect(ctx.value).toBe('用户手动修改');
  });

  it('首次 restore 才发现外部修改时报告冲突并保留新值', () => {
    const ctx = createHost('ABC', 1, 2);
    const session = new AiDocumentSessionImpl(ctx.host, { replaceSelection: true });
    session.update('临时');
    ctx.setValue('最后一次 flush 后的用户输入');

    expect(() => session.restore()).toThrowError(/外部修改/);
    expect(ctx.value).toBe('最后一次 flush 后的用户输入');
    expect(session.active).toBe(false);
  });

  it('没有生成内容时接受不会污染历史', () => {
    const ctx = createHost('ABC', 1, 1);
    ctx.redo.push('ABC');
    const session = new AiDocumentSessionImpl(ctx.host);
    session.commit();
    expect(ctx.history).toEqual(['ABC']);
    expect(ctx.redo).toEqual([]);
  });

  it('冲突清理移除 AI 临时值及其后续分支，保留用户当前值', () => {
    const ctx = createHost('ABC', 1, 1);
    const session = new AiDocumentSessionImpl(ctx.host);
    session.update('AI');
    // 模拟用户在 AI 临时值上继续输入：keydown 会把临时值压入历史。
    ctx.history.push('AAIBC');
    ctx.setValue('AAI用户输入BC');
    ctx.history.push('AAI用户输入BC');
    ctx.redo.push('AAIBC');

    expect(() => session.restore()).toThrowError(/外部修改/);
    expect(ctx.value).toBe('AAI用户输入BC');
    expect(ctx.history).toEqual(['ABC', 'AAI用户输入BC']);
    expect(ctx.redo).toEqual([]);
  });

  it('生成中变为只读后禁止继续更新和接受', () => {
    const ctx = createHost('ABC', 1, 1);
    const session = new AiDocumentSessionImpl(ctx.host);
    session.update('AI');
    ctx.setEditable(false);

    expect(() => session.update('AI2')).toThrowError(/只读或禁用/);
    expect(() => session.commit()).toThrowError(/只读或禁用/);
    expect(ctx.value).toBe('AAIBC');
    expect(session.active).toBe(true);
  });
});
