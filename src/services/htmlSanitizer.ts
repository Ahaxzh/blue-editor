// 安全 HTML 白名单消毒器：用原生 <template> 做惰性解析，解析阶段不执行脚本、不发请求

const ALLOWED_TAGS = new Set([
  'div', 'p', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'code', 'pre', 'kbd', 'sub', 'sup',
  'mark', 'blockquote', 'ul', 'ol', 'li', 'a', 'img', 'picture', 'source',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'details', 'summary', 'figure', 'figcaption', 'center', 'small',
]);

const DROP_WITH_SUBTREE = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet', 'form', 'input',
  'textarea', 'select', 'button', 'link', 'meta', 'base', 'svg', 'math',
]);

const GLOBAL_ATTRS = new Set(['align', 'title', 'id', 'name', 'dir', 'lang']);

const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'target', 'rel']),
  img: new Set(['src', 'alt', 'width', 'height', 'loading']),
  source: new Set(['src', 'alt', 'width', 'height', 'loading']),
  td: new Set(['colspan', 'rowspan', 'width', 'valign']),
  th: new Set(['colspan', 'rowspan', 'width', 'valign']),
  table: new Set(['width', 'border', 'cellpadding', 'cellspacing']),
  details: new Set(['open']),
};

/** 去掉控制字符与空白，专门对付 `java\nscript:` 这类混淆写法 */
function compactUrl(value: string): string {
  return value.replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
}

function isSafeHref(value: string): boolean {
  const compact = compactUrl(value);
  if (!compact) return false;
  if (/^(javascript|vbscript|data):/.test(compact)) return false;
  if (/^(https?:\/\/|mailto:)/.test(compact)) return true;
  if (compact.startsWith('#')) return true;
  // 其余带协议的值一律拒绝，仅放行安全相对路径
  return !/^[a-z][a-z0-9+.-]*:/.test(compact);
}

// Markdown、粘贴 HTML、原始 HTML 预览和导出使用同一套图片地址规则。
export function isAllowedImage(src: string): boolean {
  if (!src || src.trim() !== src || /[\x00-\x1f\x7f-\x9f]/.test(src)) return false;
  if (/^data:/i.test(src)) {
    const data = /^data:image\/(?:png|jpeg|gif|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(src)?.[1];
    return !!data && (data.endsWith('=') ? data.length % 4 === 0 : data.length % 4 !== 1);
  }
  if (/^(?:https?|asset):\/\//i.test(src)) {
    try {
      const url = new URL(src);
      return !!url.hostname || (url.protocol === 'asset:' && url.pathname.length > 1);
    } catch { return false; }
  }
  // 本地地址只允许盘符带冒号，双斜线开头可能变成网络请求。
  if (/^[a-z]:[\\/]/i.test(src)) return !src.slice(2).includes(':');
  return !/^[\\/]{2}|^[?#]|:/.test(src);
}

function sanitizeAttributes(el: HTMLElement, tag: string, opts: SanitizeSafeHtmlOptions): void {
  const tagAttrs = TAG_ATTRS[tag];
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    const value = attr.value;
    // 事件属性、样式与所有未白名单属性一律剔除
    if (name.startsWith('on') || name === 'style' || name === 'srcdoc' || name === 'formaction') {
      el.removeAttribute(attr.name);
      continue;
    }
    if (!GLOBAL_ATTRS.has(name) && !tagAttrs?.has(name)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (tag === 'a' && name === 'href' && !isSafeHref(value)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (tag === 'a' && name === 'target' && !/^_(blank|self|parent|top)$/.test(value)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if ((tag === 'img' || tag === 'source') && name === 'src') {
      if (!isAllowedImage(value)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (tag === 'img' && opts.resolveImgSrc) {
        const resolved = opts.resolveImgSrc(value);
        if (resolved) el.setAttribute('src', resolved);
      }
    }
  }

  if (tag === 'a') {
    const href = el.getAttribute('href') || '';
    const target = el.getAttribute('target') || '';
    if (/^(https?:\/\/|\/\/)/i.test(href) || target === '_blank') {
      el.setAttribute('rel', 'noopener noreferrer');
    }
  }
}

function sanitizeChildren(parent: ParentNode, opts: SanitizeSafeHtmlOptions): void {
  for (const child of [...parent.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE) {
      child.remove();
      continue;
    }
    const el = child as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (DROP_WITH_SUBTREE.has(tag)) {
      el.remove();
      continue;
    }
    sanitizeChildren(el, opts);
    if (!ALLOWED_TAGS.has(tag)) {
      // 未知但非危险的包裹标签：解包，保留清洗后的子节点与文字
      const frag = document.createDocumentFragment();
      while (el.firstChild) frag.appendChild(el.firstChild);
      el.replaceWith(frag);
      continue;
    }
    sanitizeAttributes(el, tag, opts);
  }
}

export interface SanitizeSafeHtmlOptions {
  /** 把图片相对路径解析为编辑器可显示的地址 */
  resolveImgSrc?: (src: string) => string;
}

/** 严格白名单清洗；未在白名单也非危险子树的元素会被安全解包 */
export function sanitizeSafeHtml(rawHtml: string, opts: SanitizeSafeHtmlOptions = {}): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = rawHtml;
  sanitizeChildren(tpl.content, opts);
  return tpl.innerHTML;
}
