import { ComponentFixture, TestBed } from '@angular/core/testing';
import { AiStreamEvent, AiStreamRequest } from '@ng-marked-editor/ai-core';
import { NgMarkedEditorComponent } from 'ng-marked-editor';
import { AiEditorBarComponent } from './ai-editor-bar.component';
import { AiEditorEvent, AiEditorOptions } from './ai-editor.types';

/** 按固定事件数组生成异步流 */
function optionsOf(events: AiStreamEvent[], overrides: Partial<AiEditorOptions> = {}): AiEditorOptions {
  return {
    adapter: {
      stream: async function* () {
        for (const event of events) {
          yield event;
        }
      }
    },
    prepareRequest: () => ({ messages: [{ role: 'user', content: 'test' }] }),
    animation: false,
    ...overrides
  };
}

describe('AiEditorBarComponent 集成', () => {
  let editorFixture: ComponentFixture<NgMarkedEditorComponent>;
  let barFixture: ComponentFixture<AiEditorBarComponent>;
  let bar: AiEditorBarComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [NgMarkedEditorComponent, AiEditorBarComponent]
    }).compileComponents();

    editorFixture = TestBed.createComponent(NgMarkedEditorComponent);
    editorFixture.detectChanges();
    editorFixture.componentInstance.writeValue('ABC');
    editorFixture.detectChanges();
    await editorFixture.whenStable();
    const textarea = editorFixture.componentInstance.textareaRef!.nativeElement;
    textarea.setSelectionRange(1, 1);

    barFixture = TestBed.createComponent(AiEditorBarComponent);
    bar = barFixture.componentInstance;
    bar.editor = editorFixture.componentInstance;
    bar.options = optionsOf([
      { type: 'reasoning-delta', text: '内部思考' },
      { type: 'content-delta', text: 'AI' },
      { type: 'done' }
    ]);
    barFixture.detectChanges();
  });

  it('生成后写入文档，思考内容只出现在独立区域，接受后保留结果', async () => {
    const events: AiEditorEvent[] = [];
    bar.aiEvent.subscribe((event) => events.push(event));
    bar.instruction = '续写';
    await bar.start();
    barFixture.detectChanges();

    expect(editorFixture.componentInstance.value).toBe('AAIBC');
    expect(bar.reasoning).toBe('内部思考');
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining([
      'status', 'reasoning-delta', 'content-delta', 'content-flush', 'done'
    ]));
    expect(events.every((event) => !('messages' in event))).toBe(true);
    const host: HTMLElement = barFixture.nativeElement;
    expect(host.querySelector('.ai-bar__reasoning')?.textContent).toContain('内部思考');
    expect(host.querySelector('.ai-bar__input')?.textContent).not.toContain('内部思考');

    bar.accept();
    expect(editorFixture.componentInstance.value).toBe('AAIBC');
    expect(bar.status).toBe('idle');
  });

  it('拒绝后恢复原文与选区，不保留生成内容', async () => {
    bar.instruction = '改写';
    await bar.start();
    expect(editorFixture.componentInstance.value).toBe('AAIBC');

    bar.reject();
    expect(editorFixture.componentInstance.value).toBe('ABC');
    expect(bar.reasoning).toBe('');
  });

  it('拒绝后可立即再次生成，调度器仍正常刷新文档', async () => {
    bar.instruction = '第一次';
    await bar.start();
    expect(editorFixture.componentInstance.value).toBe('AAIBC');
    bar.reject();
    expect(editorFixture.componentInstance.value).toBe('ABC');

    bar.instruction = '第二次';
    await bar.start();
    expect(editorFixture.componentInstance.value).toBe('AAIBC');
    expect(bar.status).toBe('awaiting-confirmation');
  });

  it('showReasoning=false 时不渲染思考区', async () => {
    bar.options = optionsOf(
      [
        { type: 'reasoning-delta', text: '隐藏思考' },
        { type: 'content-delta', text: 'X' },
        { type: 'done' }
      ],
      { showReasoning: false }
    );
    bar.instruction = '测试';
    await bar.start();
    barFixture.detectChanges();
    expect(barFixture.nativeElement.querySelector('.ai-bar__reasoning')).toBeNull();
  });

  it('只读编辑器禁止开始生成', async () => {
    editorFixture.componentInstance.readonly = true;
    bar.instruction = '测试';
    expect(bar.canStart).toBe(false);
    await bar.start();
    expect(editorFixture.componentInstance.value).toBe('ABC');
  });

  it('请求构造失败时保留原文并显示错误', async () => {
    bar.options = optionsOf([], {
      prepareRequest: () => { throw new Error('缺少上下文'); }
    });
    bar.instruction = '测试';
    await bar.start();
    expect(editorFixture.componentInstance.value).toBe('ABC');
    expect(bar.errorMessage).toContain('缺少上下文');

    bar.reject();
    expect(bar.status).toBe('idle');
    expect(bar.errorMessage).toBe('');
  });

  it('流出错时保留已生成正文，可接受也可拒绝', async () => {
    bar.options = optionsOf([
      { type: 'content-delta', text: '部分结果' },
      { type: 'error', error: new Error('network interrupted') }
    ]);
    bar.instruction = '测试';
    await bar.start();

    expect(bar.status).toBe('error');
    expect(bar.content).toBe('部分结果');
    expect(editorFixture.componentInstance.value).toBe('A部分结果BC');
    expect(bar.canConfirm).toBe(true);

    bar.accept();
    expect(editorFixture.componentInstance.value).toBe('A部分结果BC');
    expect(bar.status).toBe('idle');
  });

  it('异常保留的部分正文可拒绝并恢复原文', async () => {
    bar.options = optionsOf([
      { type: 'content-delta', text: '部分结果' },
      { type: 'error', error: new Error('network interrupted') }
    ]);
    bar.instruction = '测试';
    await bar.start();
    expect(editorFixture.componentInstance.value).toBe('A部分结果BC');

    bar.reject();
    expect(editorFixture.componentInstance.value).toBe('ABC');
    expect(bar.status).toBe('idle');
  });

  it('停止后拒绝恢复原文；销毁未确认会话时也还原文档', async () => {
    let releaseStream!: () => void;
    const blocked = new Promise<void>((resolve) => { releaseStream = resolve; });
    bar.options = {
      ...optionsOf([]),
      adapter: {
        stream: async function* () {
          yield { type: 'content-delta' as const, text: '停止前' };
          await blocked;
          yield { type: 'content-delta' as const, text: '迟到内容' };
        }
      }
    };
    bar.instruction = '测试';
    const starting = bar.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editorFixture.componentInstance.value).toBe('A停止前BC');

    bar.stop();
    bar.reject();
    expect(editorFixture.componentInstance.value).toBe('ABC');
    releaseStream();
    await starting;

    bar.instruction = '再次测试';
    await bar.start();
    expect(editorFixture.componentInstance.value).toContain('迟到内容');
    barFixture.destroy();
    expect(editorFixture.componentInstance.value).toBe('ABC');
  });

  it('请求构造尚未完成时停止，迟到的请求不会启动流', async () => {
    let resolveRequest!: (request: AiStreamRequest) => void;
    let adapterCalled = false;
    bar.options = {
      ...optionsOf([]),
      prepareRequest: () => new Promise((resolve) => { resolveRequest = resolve; }),
      adapter: {
        stream: () => {
          adapterCalled = true;
          return (async function* () { yield { type: 'done' as const }; })();
        }
      }
    };
    bar.instruction = '测试';
    const starting = bar.start();
    await Promise.resolve();
    bar.stop();
    expect(bar.status).toBe('cancelled');
    expect(editorFixture.componentInstance.value).toBe('ABC');

    resolveRequest({ messages: [] });
    await starting;
    expect(adapterCalled).toBe(false);
    expect(editorFixture.componentInstance.value).toBe('ABC');
  });

  it('关闭动画和减少动态效果偏好都使用同步调度器', () => {
    bar.options = optionsOf([], { animation: false });
    expect((bar as any).animationEnabled).toBe(false);

    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as any;
    bar.options = optionsOf([], { animation: true });
    expect((bar as any).animationEnabled).toBe(false);
    window.matchMedia = originalMatchMedia;
  });

  it('拒绝时发现外部修改会保留新文档并显示冲突，不覆盖用户输入', async () => {
    bar.instruction = '测试';
    await bar.start();
    expect(editorFixture.componentInstance.value).toBe('AAIBC');

    editorFixture.componentInstance.writeValue('用户的新内容');
    bar.reject();
    expect(editorFixture.componentInstance.value).toBe('用户的新内容');
    expect(bar.status).toBe('error');
    expect(bar.errorMessage).toContain('外部修改');
  });

  it('冲突拒绝后 undo/redo 不复活 AI 临时历史', async () => {
    const editor = editorFixture.componentInstance;
    const textarea = editor.textareaRef!.nativeElement;
    bar.instruction = '测试';
    await bar.start();
    expect(editor.value).toBe('AAIBC');

    // 模拟真实 keydown：先把 AI 临时值压栈，再把用户输入作为新值写入。
    textarea.value = 'AAI用户输入BC';
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', bubbles: true, cancelable: true }));
    editor.onTextChange(textarea.value);
    bar.reject();
    expect(editor.value).toBe('AAI用户输入BC');

    (editor as any).undo();
    expect(editor.value).toBe('ABC');
    (editor as any).redo();
    expect(editor.value).toBe('AAI用户输入BC');
    expect(editor.value).not.toBe('AAIBC');
  });

  it('外部修改后重试显示冲突且不产生未处理拒绝', async () => {
    bar.instruction = '第一次';
    await bar.start();
    editorFixture.componentInstance.writeValue('外部新值');
    bar.instruction = '重试';

    await expect(bar.start()).resolves.toBeUndefined();
    expect(editorFixture.componentInstance.value).toBe('外部新值');
    expect(bar.errorMessage).toContain('外部修改');
  });

  it('生成中变为只读后不能接受或继续写入', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    bar.options = {
      ...optionsOf([]),
      adapter: {
        stream: async function* () {
          yield { type: 'content-delta' as const, text: 'A' };
          await blocked;
          yield { type: 'content-delta' as const, text: 'B' };
          yield { type: 'done' as const };
        }
      }
    };
    bar.instruction = '测试';
    const starting = bar.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    editorFixture.componentInstance.readonly = true;
    expect(bar.canConfirm).toBe(false);
    bar.accept();
    expect(editorFixture.componentInstance.value).toBe('AABC');
    expect(bar.errorMessage).toContain('只读');
    release();
    await starting;
  });

  it('拒绝后不能再次接受同一结果', async () => {
    bar.instruction = '测试';
    await bar.start();
    bar.reject();
    expect(bar.canConfirm).toBe(false);
    expect(() => (bar as any).session.accept('AAIBC')).toThrowError(/不能接受/);
  });

  it('生成中方向键不入栈，接受后一次 undo 回基线且 redo 回最终值', async () => {
    const editor = editorFixture.componentInstance;
    const textarea = editor.textareaRef!.nativeElement;
    bar.instruction = '测试';
    await bar.start();
    expect(editor.value).toBe('AAIBC');

    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    bar.accept();
    expect(editor.value).toBe('AAIBC');

    (editor as any).undo();
    expect(editor.value).toBe('ABC');
    (editor as any).redo();
    expect(editor.value).toBe('AAIBC');
  });

  it('直接事务提交会清理检查点后的临时历史', () => {
    const editor = editorFixture.componentInstance;
    const session = editor.createAiSession();
    session.update('AI');
    (editor as any).editorStateManageService.pushState({ value: 'AAIBC' });
    (editor as any).editorStateManageService.pushState({ value: '临时方向键状态' });
    session.commit();

    (editor as any).undo();
    expect(editor.value).toBe('ABC');
    (editor as any).redo();
    expect(editor.value).toBe('AAIBC');
  });

  it('冲突后公开 update 立即关闭预览节流', () => {
    const editor = editorFixture.componentInstance;
    const session = editor.createAiSession();
    session.update('AI');
    editor.writeValue('外部修改');
    expect(editor.aiPreviewActive).toBe(true);
    expect(() => session.update('AI2')).toThrowError(/外部修改/);
    expect(editor.aiPreviewActive).toBe(false);
  });

  it('CVA 等值回流不压栈，拒绝后 redo 不复活 AI', () => {
    const editor = editorFixture.componentInstance;
    editor.writeValue('ABC');
    const session = editor.createAiSession();
    session.update('AI');
    editor.writeValue('AAIBC');
    session.restore();

    expect(editor.value).toBe('ABC');
    (editor as any).redo();
    expect(editor.value).toBe('ABC');
    expect((editor as any).editorStateManageService.yStacks.length).toBe(0);
  });

  it('拒绝保留会话前已有的真实 redo 分支', () => {
    const editor = editorFixture.componentInstance;
    const history = (editor as any).editorStateManageService;
    editor.writeValue('A');
    editor.writeValue('B');
    editor.writeValue('C');
    (editor as any).undo();
    expect(editor.value).toBe('B');
    expect(history.yStacks.map((state: any) => state.value)).toEqual(['C']);

    const session = editor.createAiSession();
    session.update('AI');
    session.restore();

    expect(editor.value).toBe('B');
    expect(history.yStacks.map((state: any) => state.value)).toEqual(['C']);
    (editor as any).redo();
    expect(editor.value).toBe('C');
  });

  it('临时基线为新压栈时也保留会话前 redo 快照', () => {
    const editor = editorFixture.componentInstance;
    const history = (editor as any).editorStateManageService;
    editor.writeValue('A');
    editor.writeValue('B');
    editor.writeValue('C');
    (editor as any).undo();
    (editor as any).undo();
    (editor as any).undo();
    (editor as any).undo();
    expect(history.stateStacks.length).toBe(0);
    const redoCount = history.yStacks.length;
    expect(redoCount).toBeGreaterThan(0);

    const session = editor.createAiSession();
    expect((session as any).checkpoint?.pushed).toBe(true);
    session.update('AI');
    session.restore();

    expect(history.yStacks.length).toBe(redoCount);
    while (history.yStacks.length > 0) {
      (editor as any).redo();
    }
    expect(editor.value).toBe('C');
  });

  it('生成结果与原文相同的接受也清空 redo，但不新增重复历史', () => {
    const editor = editorFixture.componentInstance;
    const history = (editor as any).editorStateManageService;
    editor.writeValue('A');
    editor.writeValue('B');
    editor.writeValue('C');
    (editor as any).undo();
    expect(editor.value).toBe('B');
    expect(history.yStacks.length).toBe(1);
    const stackLength = history.stateStacks.length;
    editor.textareaRef!.nativeElement.setSelectionRange(0, 1);

    const session = editor.createAiSession();
    session.update('B');
    session.commit();

    expect(editor.value).toBe('B');
    expect(history.stateStacks.length).toBe(stackLength);
    expect(history.yStacks.length).toBe(0);
  });

  it('pushed=true 的 no-op 接受移除临时基线且清空 redo', () => {
    const editor = editorFixture.componentInstance;
    const history = (editor as any).editorStateManageService;
    editor.writeValue('A');
    editor.writeValue('B');
    editor.writeValue('C');
    for (let i = 0; i < 4; i++) {
      (editor as any).undo();
    }
    expect(history.stateStacks.length).toBe(0);
    expect(history.yStacks.length).toBeGreaterThan(0);

    const session = editor.createAiSession({ replaceSelection: true });
    expect((session as any).checkpoint?.pushed).toBe(true);
    session.commit();

    expect(history.stateStacks.length).toBe(0);
    expect(history.yStacks.length).toBe(0);
  });

  it('销毁还原仍同步 Angular FormControl 的最终基线', () => {
    const editor = editorFixture.componentInstance;
    const onChange = vi.fn();
    editor.registerOnChange(onChange);
    editor.writeValue('ABC');
    const session = editor.createAiSession();
    session.update('AI');
    onChange.mockClear();

    editor.ngOnDestroy();
    expect(editor.value).toBe('ABC');
    expect(onChange).toHaveBeenLastCalledWith('ABC');
  });

  it('主题输入驱动明暗样式', async () => {
    barFixture.componentRef.setInput('theme', 'dark');
    barFixture.detectChanges();
    expect(bar.dark).toBe(true);
    expect(barFixture.nativeElement.querySelector('.ai-bar--dark')).not.toBeNull();

    barFixture.componentRef.setInput('theme', 'default');
    barFixture.detectChanges();
    await barFixture.whenStable();
    expect(bar.dark).toBe(false);
    expect(barFixture.nativeElement.querySelector('.ai-bar--dark')).toBeNull();
  });
});
