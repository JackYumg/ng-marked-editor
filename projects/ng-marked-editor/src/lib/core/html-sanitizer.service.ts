import { inject, Injectable, SecurityContext } from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { PlatformService } from './platform.service';

const blockedElements = new Set([
  'script', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'style', 'form',
  'template', 'portal', 'frame', 'frameset', 'applet', 'noscript',
  'foreignobject', 'animate', 'animatemotion', 'animatetransform', 'set'
]);

const urlAttributes = new Set(['href', 'xlink:href', 'formaction', 'action', 'src', 'poster', 'data']);
const cssUrlAttributes = new Set(['fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end']);
const svgNamespace = 'http://www.w3.org/2000/svg';
export type HtmlSanitizeContext = 'markdown' | 'mermaid';

/**
 * 统一处理 Markdown、KaTeX 与 Mermaid 生成的 HTML/SVG。
 * 浏览器端在惰性文档中解析，脚本不会执行；随后按标签、事件属性和 URL 协议清理。
 * SSR 没有 DOM，使用 Angular 默认 HTML 消毒，避免任何浏览器全局访问。
 */
@Injectable({ providedIn: 'root' })
export class HtmlSanitizerService {
  private readonly platform = inject(PlatformService);
  private readonly sanitizer = inject(DomSanitizer);

  sanitize(html: string, context: HtmlSanitizeContext = 'markdown'): SafeHtml {
    return this.sanitizedHtml(html, context).safeHtml;
  }

  /** 同时提供字符串形式，供既有 valueChange 输出与宿主预览同步 */
  sanitizedHtml(html: string, context: HtmlSanitizeContext = 'markdown'): { safeHtml: SafeHtml; html: string } {
    if (!html) {
      return { safeHtml: '', html: '' };
    }
    if (!this.platform.isBrowser) {
      const sanitized = this.sanitizer.sanitize(SecurityContext.HTML, html) || '';
      return { safeHtml: sanitized, html: sanitized };
    }

    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    doc.querySelectorAll('*').forEach((element) => {
      const tag = element.tagName.toLowerCase();
      const isSvgElement = element.namespaceURI === svgNamespace;
      if (tag === 'foreignobject') {
        // Mermaid 的 HTML 标签依赖 foreignObject；普通模型 HTML 不开放此容器。
        if (context !== 'mermaid' || !isSvgElement) {
          element.remove();
          return;
        }
      } else if (tag === 'style') {
        // 仅允许 Mermaid SVG 命名空间内的 CSS；HTML style 与外部导入仍然移除。
        if (context !== 'mermaid' || !isSvgElement || this.hasUnsafeCss(element.textContent || '')) {
          element.remove();
          return;
        }
      } else if (blockedElements.has(tag)) {
        element.remove();
        return;
      }
      if (tag === 'annotation-xml') {
        const encoding = (element.getAttribute('encoding') || '').toLowerCase();
        if (encoding.includes('html') || encoding.includes('svg')) {
          element.remove();
          return;
        }
      }

      for (const attr of Array.from(element.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || name === 'srcdoc' || name === 'srcset') {
          element.removeAttribute(attr.name);
          continue;
        }
        if (name === 'style') {
          const style = attr.value;
          if (this.hasUnsafeCss(style)) {
            element.removeAttribute(attr.name);
          }
          continue;
        }
        if (cssUrlAttributes.has(name) && this.hasUnsafeCss(attr.value)) {
          element.removeAttribute(attr.name);
          continue;
        }
        if (urlAttributes.has(name) && !this.isAllowedUrl(attr.value, tag, name)) {
          element.removeAttribute(attr.name);
        }
      }

      if (tag === 'a' && element.getAttribute('target') === '_blank') {
        element.setAttribute('rel', 'noopener noreferrer');
      }
      if (tag === 'input') {
        // 保留 GFM 任务列表的只读勾选状态，不允许模型插入可提交控件。
        if ((element.getAttribute('type') || '').toLowerCase() !== 'checkbox') {
          element.remove();
          return;
        }
        element.setAttribute('disabled', 'disabled');
      }
    });

    // 输入已经在惰性 DOM 中按白名单清理，可安全交给 Angular 作为 HTML 渲染。
    const sanitized = doc.body.innerHTML;
    return { safeHtml: this.sanitizer.bypassSecurityTrustHtml(sanitized), html: sanitized };
  }

  private hasUnsafeCss(value: string): boolean {
    // CSS 注释会在 tokenization 时移除，反斜杠可解码出 url/@import 等关键字。
    // 先按 CSS 语义做规范化，避免 u\72 l(...)、@im\70 ort 和注释拆分绕过。
    const withoutComments = value.replace(/\/\*[\s\S]*?\*\//g, '');
    const decoded = withoutComments
      .replace(/\\([0-9a-f]{1,6})(?:\r\n|[\t\n\f\r ])?/gi, (_, hex: string) => {
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint === 0 || codePoint > 0x10ffff
          || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
          return '\ufffd';
        }
        return String.fromCodePoint(codePoint);
      })
      .replace(/\\(?:\r\n|[\n\f\r])/g, '')
      .replace(/\\([\s\S])/g, '$1');
    const normalized = decoded.replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
    if (/@import|expression\s*\(|javascript:|-moz-binding|behavior:|image-set\(/i.test(normalized)) {
      return true;
    }
    // SVG 内部 marker/filter 可引用当前文档 #id；任何外部 URL 都不允许。
    // 浏览器也会接受 EOF 处未闭合的 url(，因此不能要求右括号存在。
    // 逐个检查起点，避免前一个未闭合 URL 吞掉后面的外部地址。
    for (const match of normalized.matchAll(/url\(/g)) {
      const start = (match.index ?? 0) + 4;
      const end = normalized.indexOf(')', start);
      const raw = normalized.slice(start, end === -1 ? undefined : end).replace(/^['"]|['"]$/g, '');
      if (!raw.startsWith('#')) {
        return true;
      }
    }
    return false;
  }

  private isAllowedUrl(value: string, tag: string, attribute: string): boolean {
    const normalized = value.replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
    if (!normalized || normalized.startsWith('#') || normalized.startsWith('/')
      || normalized.startsWith('./') || normalized.startsWith('../') || normalized.startsWith('?')) {
      // SVG use 只能引用当前文档内的符号，避免引入外部文档。
      return tag !== 'use' || normalized.startsWith('#');
    }

    const scheme = /^([a-z][a-z0-9+.-]*):/.exec(normalized)?.[1];
    if (!scheme) {
      return tag !== 'use';
    }
    if (['http', 'https', 'mailto'].includes(scheme)) {
      return tag !== 'use' || normalized.startsWith('#');
    }
    if (scheme === 'blob') {
      return tag === 'img' && attribute === 'src';
    }
    if (scheme === 'data') {
      return tag === 'img' && attribute === 'src'
        && /^data:image\/(png|jpe?g|gif|webp|bmp);/.test(normalized);
    }
    return false;
  }
}
