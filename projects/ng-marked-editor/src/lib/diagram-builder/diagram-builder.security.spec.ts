import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DiagramBuilderComponent } from './diagram-builder.component';

describe('DiagramBuilderComponent 安全预览', () => {
  let fixture: ComponentFixture<DiagramBuilderComponent>;
  let component: DiagramBuilderComponent;

  beforeEach(async () => {
    // jsdom 未实现 SVG 文本布局，Mermaid 只需要一个有限包围盒完成渲染。
    (SVGElement.prototype as any).getBBox = function () {
      return { x: 0, y: 0, width: 120, height: 40, top: 0, right: 120, bottom: 40, left: 0 };
    };
    (SVGElement.prototype as any).getComputedTextLength = () => 80;

    await TestBed.configureTestingModule({
      imports: [DiagramBuilderComponent]
    }).compileComponents();
    fixture = TestBed.createComponent(DiagramBuilderComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('保留 Mermaid 节点文字与安全样式，且不保留脚本与事件属性', async () => {
    component.source = 'graph TD;A[开始]-->B[是否支持 SSR];';
    if ((component as any).renderTimer) {
      clearTimeout((component as any).renderTimer);
      (component as any).renderTimer = undefined;
    }
    (component as any).previewEl = { nativeElement: document.createElement('div') };
    await (component as any).renderPreview();
    fixture.detectChanges();

    const html = String(component.previewHtml);
    expect(component.renderError).toBe('');
    expect(html).toContain('<svg');
    expect(html).toContain('开始');
    expect(html).toContain('是否支持 SSR');
    expect(html).toContain('<style');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onclick');
  }, 20000);
});
