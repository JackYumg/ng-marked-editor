import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgMarkedEditorComponent } from './ng-marked-editor.component';

describe('NgMarkedEditorComponent AI 文档适配', () => {
  let fixture: ComponentFixture<NgMarkedEditorComponent>;
  let component: NgMarkedEditorComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [NgMarkedEditorComponent]
    }).compileComponents();
    fixture = TestBed.createComponent(NgMarkedEditorComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  function setDocument(value: string, start: number, end = start): HTMLTextAreaElement {
    component.writeValue(value);
    fixture.detectChanges();
    const textarea = component.textareaRef!.nativeElement;
    textarea.value = value;
    textarea.setSelectionRange(start, end);
    return textarea;
  }

  it('流式更新同步表单回调与编辑器值', () => {
    const onChange = vi.fn();
    component.registerOnChange(onChange);
    setDocument('ABC', 1);

    const session = component.createAiSession();
    session.update('AI');

    expect(component.value).toBe('AAIBC');
    expect(onChange).toHaveBeenLastCalledWith('AAIBC');
  });

  it('只读与表单禁用时不能创建会话', () => {
    setDocument('ABC', 1);
    component.readonly = true;
    expect(() => component.createAiSession()).toThrowError(/只读或禁用/);

    component.readonly = false;
    component.setDisabledState(true);
    expect(() => component.createAiSession()).toThrowError(/只读或禁用/);
  });

  it('生成期间外部 writeValue 会触发冲突且不覆盖新值', () => {
    setDocument('ABC', 1);
    const session = component.createAiSession();
    session.update('X');

    component.writeValue('外部新值');
    expect(() => session.update('XY')).toThrowError(/外部修改/);
    expect(component.value).toBe('外部新值');
  });

  it('接受后撤销一次恢复生成前文档，拒绝恢复原选区，并可重做', () => {
    const textarea = setDocument('A旧C', 1, 2);
    const session = component.createAiSession();
    session.update('新');
    session.commit();
    expect(component.value).toBe('A新C');

    (component as any).undo();
    expect(component.value).toBe('A旧C');
    (component as any).redo();
    expect(component.value).toBe('A新C');
    (component as any).undo();

    const second = component.createAiSession();
    second.update('临时');
    second.restore();
    expect(component.value).toBe('A旧C');
    // 选区恢复通过 setTimeout 延迟执行
    return new Promise((resolve) => setTimeout(resolve, 10)).then(() => {
      expect(textarea.selectionStart).toBe(1);
      expect(textarea.selectionEnd).toBe(2);
    });
  });

  it('空文档插入、选区替换和生成中外部表单赋值均符合事务边界', () => {
    setDocument('', 0);
    const emptySession = component.createAiSession();
    emptySession.update('# 标题');
    expect(component.value).toBe('# 标题');
    emptySession.restore();
    expect(component.value).toBe('');

    setDocument('A旧C', 1, 2);
    const replaceSession = component.createAiSession();
    replaceSession.update('新内容');
    expect(component.value).toBe('A新内容C');
    replaceSession.restore();
    expect(component.value).toBe('A旧C');

    const conflictSession = component.createAiSession();
    conflictSession.update('临时');
    component.writeValue('表单外部值');
    expect(() => conflictSession.commit()).toThrowError(/外部修改/);
    expect(component.value).toBe('表单外部值');
    conflictSession.restore();
    expect(component.value).toBe('表单外部值');
  });

  it('销毁未确认会话时若已有外部修改，保留用户新值', () => {
    setDocument('ABC', 1);
    const session = component.createAiSession();
    session.update('临时');
    component.writeValue('用户新输入');

    expect(() => fixture.destroy()).not.toThrow();
    expect(component.value).toBe('用户新输入');
  });

  it('宿主传入的 autoSave 配置不会在初始化时被默认值覆盖', async () => {
    // 重建以覆盖完整初始化生命周期。
    fixture = TestBed.createComponent(NgMarkedEditorComponent);
    component = fixture.componentInstance;
    const storage = (component as any).editorStorageService;
    const start = vi.spyOn(storage, 'start');
    component.option = { saveOption: { autoSave: true, appKey: 'auto-save-test', interval: 20 }, customUpload: true };
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.option.saveOption.autoSave).toBe(true);
    expect(component.getAppkey()).toBe('auto-save-test');
    expect(start).toHaveBeenCalled();
    const saved = vi.spyOn(storage as any, 'save');
    storage.saveEvent.next('自动保存内容');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(saved).toHaveBeenCalledWith('自动保存内容');
    storage.destory();
    expect(localStorage.getItem('savePath_auto-save-test')).toBe('自动保存内容');
    localStorage.removeItem('savePath_auto-save-test');
  });
});
