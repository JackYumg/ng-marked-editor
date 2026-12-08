import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgMarkedPreviewComponent } from './ng-marked-preview.component';

describe('NgMarkedPreviewComponent 安全渲染', () => {
  let fixture: ComponentFixture<NgMarkedPreviewComponent>;
  let component: NgMarkedPreviewComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [NgMarkedPreviewComponent]
    }).compileComponents();
    fixture = TestBed.createComponent(NgMarkedPreviewComponent);
    component = fixture.componentInstance;
  });

  it('移除模型 HTML 事件处理器与 javascript: 链接，同时保留安全文本', () => {
    fixture.componentRef.setInput('context', [
      '正常 **Markdown**',
      '<img src=x onerror="window.__aiXss=1">',
      '[危险链接](javascript:window.__aiXss=2)',
      '<script>window.__aiXss=3</script>'
    ].join('\n'));
    fixture.detectChanges();

    const root: HTMLElement = fixture.nativeElement.querySelector('.ng-editor-md-workspace-display');
    expect(root.textContent).toContain('正常');
    expect(window).not.toHaveProperty('__aiXss');
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('img')?.hasAttribute('onerror') ?? false).toBe(false);
    const link = root.querySelector('a');
    expect(link?.getAttribute('href') || '').not.toMatch(/^\s*javascript:/i);
    expect(root.textContent).toContain('正常');
    expect(root.querySelector('strong')?.textContent).toBe('Markdown');
  });

  it('流式期间合并 Markdown 渲染，关闭节流时立即显示最终文本', () => {
    fixture.componentRef.setInput('renderInterval', 60000);
    fixture.componentRef.setInput('context', '初始');
    fixture.detectChanges();

    fixture.componentRef.setInput('context', '第一次增量');
    fixture.detectChanges();
    fixture.componentRef.setInput('context', '最终增量');
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement.querySelector('.ng-editor-md-workspace-display');
    expect(root.textContent).toContain('初始');
    expect(root.textContent).not.toContain('最终增量');

    fixture.componentRef.setInput('renderInterval', 0);
    fixture.detectChanges();
    expect(root.textContent).toContain('最终增量');
    expect(component.previewText).toBeTruthy();
  });

  it('保留 KaTeX 视觉结构和安全 MathML', () => {
    fixture.componentRef.setInput('context', '公式 $x^2 + 1$');
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement.querySelector('.ng-editor-md-workspace-display');
    expect(root.querySelector('.katex')).not.toBeNull();
    expect(root.querySelector('math')).not.toBeNull();
    expect(root.querySelector('mrow')).not.toBeNull();
    expect(root.textContent).toContain('x');
  });

  it('Mermaid 模式保留安全 SVG 样式、foreignObject 与节点文字，但不放开普通 Markdown', () => {
    const svg = [
      '<svg><style>.node text { fill: #333; }</style>',
      '<g class="node"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">开始</div></foreignObject>',
      '<text>是否支持 SSR</text></g>',
      '<script>window.__mermaidXss=1</script>',
      '<img src=x onerror="window.__mermaidXss=2">',
      '</svg>'
    ].join('');
    const sanitizer = component['sanitizer'];
    const mermaid = sanitizer.sanitizedHtml(svg, 'mermaid').html;
    expect(mermaid).toContain('<style');
    expect(mermaid).toContain('foreignObject');
    expect(mermaid).toContain('开始');
    expect(mermaid).toContain('是否支持 SSR');
    expect(mermaid).not.toContain('<script');
    expect(mermaid).not.toContain('onerror');

    const markdown = sanitizer.sanitizedHtml(svg).html;
    expect(markdown).not.toContain('foreignObject');
    expect(markdown).not.toContain('<style');
    expect(window).not.toHaveProperty('__mermaidXss');
  });

  it('CSS 转义、注释与空白不能绕过外部 URL 和 @import 限制', () => {
    const sanitizer = component['sanitizer'];
    const html = [
      '<div style="background-image:u\\72 l(\'https://evil.example/a.png\')">x</div>',
      '<div style="background:url(https://evil.example/b.png)">y</div>',
      '<svg style="@im\\70 ort url(https://evil.example/c.css)"><text>z</text></svg>',
      '<svg><style>.x{fill:u\\72 l(https://evil.example/d.svg#x)}</style></svg>',
      '<div style="background-image:url(https://evil.example/e-unclosed.png">unclosed</div>',
      '<div style="background:u\\72 l(https://evil.example/f-unclosed.png">escaped-unclosed</div>',
      '<svg><rect fill="url(https://evil.example/g-unclosed.svg#x">rect</rect></svg>'
    ].join('');
    const markdown = sanitizer.sanitizedHtml(html).html;
    expect(markdown).not.toContain('evil.example');
    expect(markdown).not.toMatch(/style="[^"]*background/i);

    const mermaid = sanitizer.sanitizedHtml(html, 'mermaid').html;
    expect(mermaid).not.toContain('evil.example');
    expect(mermaid).toContain('x');
    expect(mermaid).toContain('z');

    const safe = sanitizer.sanitizedHtml(
      '<svg><style>.x{fill:url(#safe-filter)}</style><rect fill="url(#safe-gradient)"></rect></svg>',
      'mermaid'
    ).html;
    expect(safe).toContain('#safe-filter');
    expect(safe).toContain('#safe-gradient');
  });

  it('移除危险 SVG 动画、外部 use 与 foreignObject', () => {
    const html = [
      '<svg><script>window.__svgXss=1</script>',
      '<foreignObject><img src=x onerror="window.__svgXss=2"></foreignObject>',
      '<a><animate attributeName="href" values="javascript:window.__svgXss=3"/></a>',
      '<use href="https://evil.example/x.svg#payload"></use>',
      '<use href="#safe-icon"></use></svg>'
    ].join('');
    const sanitized = component['sanitizer'].sanitizedHtml(html).html;
    expect(sanitized).not.toContain('script');
    expect(sanitized).not.toContain('foreignObject');
    expect(sanitized).not.toContain('animate');
    expect(sanitized).not.toContain('evil.example');
    expect(sanitized).toContain('#safe-icon');
  });
});
