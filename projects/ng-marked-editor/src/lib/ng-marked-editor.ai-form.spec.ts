import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { NgMarkedEditorComponent } from './ng-marked-editor.component';
import { NgMarkedPreviewComponent } from './preview/ng-marked-preview.component';

@Component({
  standalone: true,
  imports: [FormsModule, NgMarkedEditorComponent, NgMarkedPreviewComponent],
  template: `
    <ng-marked-editor [(ngModel)]="document"></ng-marked-editor>
    <lib-ng-marked-preview [context]="document"></lib-ng-marked-preview>
  `
})
class FormHostComponent {
  document = 'ABC';
}

describe('AI 文档事务与 ngModel/预览集成', () => {
  let fixture: ComponentFixture<FormHostComponent>;
  let host: FormHostComponent;
  let editor: NgMarkedEditorComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [FormHostComponent]
    }).compileComponents();
    fixture = TestBed.createComponent(FormHostComponent);
    host = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    editor = fixture.debugElement.query(predicate => predicate.componentInstance instanceof NgMarkedEditorComponent)
      .componentInstance as NgMarkedEditorComponent;
    const textarea = editor.textareaRef!.nativeElement;
    textarea.value = host.document;
    textarea.focus();
    textarea.setSelectionRange(1, 1);
    expect(editor.getSelectionRange()).toEqual({ start: 1, end: 1 });
  });

  it('流式预览、接受、拒绝都会同步 ngModel，且预览输入随文档变化', async () => {
    const preview = fixture.debugElement.query(predicate => predicate.componentInstance instanceof NgMarkedPreviewComponent)
      .componentInstance as NgMarkedPreviewComponent;
    const session = editor.createAiSession();
    session.update('AI');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(editor.value).toBe('AAIBC');
    expect(host.document).toBe('AAIBC');
    expect(preview.context).toBe('AAIBC');

    session.commit();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(host.document).toBe('AAIBC');

    const second = editor.createAiSession();
    second.update('临时');
    second.restore();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(host.document).toBe('AAIBC');
  });

  it('AI 接受后 undo/redo 同步 ngModel 和预览，且不新增历史', async () => {
    const preview = fixture.debugElement.query(predicate => predicate.componentInstance instanceof NgMarkedPreviewComponent)
      .componentInstance as NgMarkedPreviewComponent;
    const session = editor.createAiSession();
    session.update('AI');
    session.commit();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(host.document).toBe('AAIBC');

    (editor as any).undo();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(editor.value).toBe('ABC');
    expect(host.document).toBe('ABC');
    expect(preview.context).toBe('ABC');

    (editor as any).redo();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(editor.value).toBe('AAIBC');
    expect(host.document).toBe('AAIBC');
    expect(preview.context).toBe('AAIBC');

    (editor as any).undo();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(host.document).toBe('ABC');
  });
});
