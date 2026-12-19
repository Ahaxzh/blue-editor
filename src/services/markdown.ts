// 高保真 Markdown ↔ TipTap/ProseMirror 双向转换层（毫秒级解析与序列化）

import MarkdownIt from 'markdown-it';
import katex from 'katex';
import type { JSONContent } from '@tiptap/core';
import { isAllowedImage, sanitizeSafeHtml } from './htmlSanitizer';
export { isAllowedImage };

const mdHtmlParser = new MarkdownIt({
  html: true,
  linkify: false,
  breaks: false,
});

interface RenderEnv {
  rawHtmlBlocks: string[];
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** UTF-8 安全的 base64 编码，保证换行、引号、尖括号在 HTML 属性里 100% 无损 */
export function encodeRawHtml(raw: string): string {
  const bytes = new TextEncoder().encode(raw);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeRawHtmlB64(value: string): string {
  try {
    const bin = atob(value);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

function rawBlockMarker(raw: string): string {
  return `<div data-type="raw-html-block" data-raw-b64="${encodeRawHtml(raw)}"></div>`;
}

// 块级 HTML 走 raw 块；行内 HTML 除 <br> 外一律安全转义，避免吞字与 XSS
mdHtmlParser.renderer.rules.html_block = (tokens, idx, _options, env) => {
  const raw = tokens[idx].content || '';
  if (!raw.trim()) return '';
  const list = (env as RenderEnv | undefined)?.rawHtmlBlocks;
  if (list) list.push(raw);
  return rawBlockMarker(raw);
};

mdHtmlParser.renderer.rules.html_inline = (tokens, idx) => {
  const raw = tokens[idx].content || '';
  if (/^<br\s*\/?>$/i.test(raw.trim())) return '<br>';
  return mdHtmlParser.utils.escapeHtml(raw);
};

// markdown-it 默认把转义符号当作特殊文本，生成图片描述时会漏掉方括号。
const renderImage = mdHtmlParser.renderer.rules.image!;
mdHtmlParser.renderer.rules.image = (tokens, i, options, env, renderer) => {
  for (const child of tokens[i].children ?? []) {
    if (child.type === 'text_special') child.type = 'text';
  }
  // markdown-it 会把 Windows 盘符后的反斜线编码为 %5C。
  const src = tokens[i].attrGet('src') ?? '';
  const path = /^[a-z]:%5c/i.test(src) ? src.replace(/%5c/gi, '/') : src;
  if (!isAllowedImage(path)) return mdHtmlParser.utils.escapeHtml(tokens[i].content);
  if (path !== src) tokens[i].attrSet('src', path);
  return renderImage(tokens, i, options, env, renderer);
};

mdHtmlParser.renderer.rules.split_marker = (tokens, i) => `<!--${tokens[i].content}-->`;

function restoreCodeSlots(text: string, codeSlots: string[]): string {
  return text.replace(/@@BLUE_CODE_(\d+)@@/g, (_m, idx) => codeSlots[Number(idx)] ?? '');
}

function backtickFence(text: string, minLen: number): string {
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  return '`'.repeat(Math.max(minLen, maxRun + 1));
}

/**
 * Markdown 公共渲染管线：提取 raw HTML 块，再用带 html:true 的 markdown-it 解析
 * 数学公式是否转成自定义节点由 mathToNodes 控制，纯净预览保持一致的历史行为
 */
function renderMarkdownCore(markdown: string, mathToNodes: boolean, track = false): string {
  let pre = markdown.replace(/\r\n/g, '\n');
  // 每次替换只扫描一次原串。临时空行归到块首，块后的换行接回原文末行。
  let lines = track ? pre.split('\n').map((_, i) => i) : [];
  function replace(pattern: RegExp, render: (text: string, group?: string) => string, restore = false) {
    if (!track) {
      pre = pre.replace(pattern, render);
      return;
    }
    let cursor = 0, row = 0;
    const next = [0];
    function advance(end: number, copy: boolean) {
      while (cursor < end) {
        if (pre[cursor++] !== '\n') continue;
        row++;
        if (copy) next.push(lines[row]);
      }
    }
    const result = pre.replace(pattern, (text, ...args) => {
      const start = args[args.length - 2];
      advance(start, true);
      const line = lines[row];
      const out = render(text, args[0]);
      advance(start + text.length, false);
      let delta = 0;
      for (const ch of out) if (ch === '\n') next.push(restore ? line + ++delta : line);
      if (!restore && out.endsWith('\n')) next[next.length - 1] = lines[row];
      return out;
    });
    advance(pre.length, true);
    lines = next;
    pre = result;
  }

  // 1. 先提取代码块与行内代码，保护其中的 $ 不被误识别为数学公式
  const codeSlots: string[] = [];
  const stashCode = (m: string) => {
    codeSlots.push(m);
    return `@@BLUE_CODE_${codeSlots.length - 1}@@`;
  };

  replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2(?=\n|$)/g, stashCode);
  replace(/`+[^`\n]+`+/g, stashCode);

  // 2. 步骤 A：代码保护之后，提取成对块级 <details> 与独立空锚点
  const rawHtmlBlocks: string[] = [];
  const stashRaw = (m: string) => {
    rawHtmlBlocks.push(restoreCodeSlots(m, codeSlots));
    return `\n\n@@BLUE_HTML_BLOCK_${rawHtmlBlocks.length - 1}@@\n\n`;
  };
  replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, stashRaw);
  // 单独的 <a id="..."></a> 会被 markdown-it 当行内 HTML，这里升级成轻量 raw 块
  replace(/^[ \t]*<a\b[^>]*>\s*<\/a>[ \t]*$/gim, stashRaw);

  // 3. 提取块级公式 $$...$$ 与行内公式 $...$
  const mathBlocks: string[] = [];
  const mathInlines: string[] = [];
  if (mathToNodes) {
    replace(/^\$\$([^\n$]+|[ \t]*\n[\s\S]*?\n)\$\$[ \t]*$/gm, (_m, expr: string) => {
      mathBlocks.push(expr.trim());
      return `\n\n@@BLUE_MATH_BLOCK_${mathBlocks.length - 1}@@\n\n`;
    });
    replace(/(?<!\\)\$(?!\s)([^\n$]+?)(?<!\s)\$/g, (_m, expr: string) => {
      mathInlines.push(expr.trim());
      return `@@BLUE_MATH_INLINE_${mathInlines.length - 1}@@`;
    });
  }

  // 4. 还原受保护的代码，交给带 white-list HTML 规则的 markdown-it 解析
  replace(/@@BLUE_CODE_(\d+)@@/g, (_m, idx) => codeSlots[Number(idx)] ?? '', true);
  const env: RenderEnv = { rawHtmlBlocks };
  let html: string;
  if (track) {
    const tokens = mdHtmlParser.parse(pre, env);
    // 注释跟在块外面，公式换节点、代码围栏和原始 HTML 都不会吞掉它。
    const marked = tokens.flatMap(token => {
      if (!token.map || token.level || token.hidden || !token.block || token.nesting < 0 || token.type === 'inline') return [token];
      const marker = Object.create(token);
      marker.content = `blue-line:${lines[token.map[0]]}`;
      marker.type = 'split_marker';
      return [marker, token];
    });
    html = mdHtmlParser.renderer.render(marked, mdHtmlParser.options, env);
  } else html = mdHtmlParser.render(pre, env);

  // 5. 只替换文本节点，避免在链接、图片属性或代码里插入标签。
  if (mathBlocks.length || mathInlines.length) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT);
    const texts: Text[] = [];
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    for (const text of texts) {
      const frag = document.createDocumentFragment();
      let cursor = 0;
      for (const match of text.data.matchAll(/@@BLUE_MATH_(BLOCK|INLINE)_(\d+)@@/g)) {
        const block = match[1] === 'BLOCK';
        const latex = (block ? mathBlocks : mathInlines)[Number(match[2])];
        if (latex === undefined) continue;
        frag.append(text.data.slice(cursor, match.index));
        if (text.parentElement?.closest('code, pre')) {
          frag.append(block ? `$$${latex}$$` : `$${latex}$`);
        } else {
          const el = document.createElement(block ? 'div' : 'span');
          el.dataset.type = block ? 'math-block' : 'math-inline';
          el.dataset.latex = latex;
          frag.append(el);
        }
        cursor = match.index + match[0].length;
      }
      if (!cursor) continue;
      frag.append(text.data.slice(cursor));
      const parent = text.parentElement;
      if (parent?.tagName === 'P' && parent.childNodes.length === 1 && frag.firstElementChild?.tagName === 'DIV') {
        parent.replaceWith(frag);
      } else text.replaceWith(frag);
    }
    html = tpl.innerHTML;
  }

  // 6. 步骤 C：还原 details / 空锚点占位符
  html = html.replace(/<p>\s*@@BLUE_HTML_BLOCK_(\d+)@@\s*<\/p>/g, (_m, idx) => {
    return rawBlockMarker(rawHtmlBlocks[Number(idx)] || '');
  });
  html = html.replace(/@@BLUE_HTML_BLOCK_(\d+)@@/g, (_m, idx) => {
    return rawBlockMarker(rawHtmlBlocks[Number(idx)] || '');
  });

  return html;
}

/**
 * 将 Markdown 转为 TipTap 可直接挂载的语义 HTML
 * 支持：GFM 表格、任务列表、行内/块级数学公式、Callout 提示框、语言代码块、安全 raw HTML 块
 */
export function markdownToEditorHtml(markdown: string): string {
  const html = renderMarkdownCore(markdown, true);

  // DOM 后处理：识别任务列表与 GitHub/Obsidian 风格 Callout
  const tpl = document.createElement('template');
  tpl.innerHTML = html;

  // 图片是块节点；单图外再套段落会在每次重载时多出一个空段。
  tpl.content.querySelectorAll('p > img:only-child').forEach(img => {
    if (img.parentElement?.childNodes.length === 1) img.parentElement.replaceWith(img);
  });

  // 升级任务列表 - [ ] / - [x]
  tpl.content.querySelectorAll('ul').forEach((ul) => {
    const items = [...ul.children].filter((c) => c.tagName === 'LI');
    if (!items.length) return;
    const isTask = items.every((li) => /^\s*\[([ xX])\]\s+/.test(li.textContent || ''));
    if (!isTask) return;
    ul.setAttribute('data-type', 'taskList');
    items.forEach((li) => {
      const m = (li.textContent || '').match(/^\s*\[([ xX])\]\s+/);
      const checked = m ? m[1].toLowerCase() === 'x' : false;
      li.setAttribute('data-type', 'taskItem');
      li.setAttribute('data-checked', checked ? 'true' : 'false');
      // 剥离首个文本节点里的 [ ] / [x]
      const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
      const first = walker.nextNode();
      if (first && first.nodeValue) {
        first.nodeValue = first.nodeValue.replace(/^\s*\[[ xX]\]\s+/, '');
      }
    });
  });

  // 升级 Callout：> [!NOTE|TIP|WARNING|IMPORTANT]
  tpl.content.querySelectorAll('blockquote').forEach((bq) => {
    const firstP = bq.firstElementChild;
    if (!firstP || firstP.tagName !== 'P') return;
    const raw = firstP.innerHTML;
    const m = raw.match(/^\[!(NOTE|TIP|WARNING|IMPORTANT)\](?:<br\s*\/?>|\s*\n|\s*)/i);
    if (!m) return;
    const kind = m[1].toLowerCase();
    firstP.innerHTML = raw.slice(m[0].length);
    if (!firstP.innerHTML.trim() && bq.children.length > 1) {
      firstP.remove();
    }
    const callout = document.createElement('div');
    callout.setAttribute('data-type', 'callout');
    callout.setAttribute('data-kind', kind);
    callout.innerHTML = bq.innerHTML;
    bq.replaceWith(callout);
  });

  return tpl.innerHTML;
}

// ---------- ProseMirror JSON → 标准 Markdown ----------

function imageMarkdown(n: JSONContent): string {
  const alt = String(n.attrs?.alt || '').replace(/[\\[\]]/g, '\\$&');
  return `![${alt}](${n.attrs?.src || ''})`;
}

function serializeInline(nodes?: JSONContent[]): string {
  if (!nodes || !nodes.length) return '';
  return nodes
    .map((n) => {
      if (n.type === 'hardBreak') return '  \n';
      if (n.type === 'mathInline') return `$${n.attrs?.latex || ''}$`;
      if (n.type === 'image') return imageMarkdown(n);
      if (n.type !== 'text') return serializeInline(n.content);

      let text = n.text || '';
      const marks = n.marks || [];
      const hasCode = marks.some((m) => m.type === 'code');

      if (hasCode) {
        const fence = backtickFence(text, 1);
        const pad = /^`|`$/.test(text) ? ' ' : '';
        text = `${fence}${pad}${text}${pad}${fence}`;
      }

      for (const mark of marks) {
        if (mark.type === 'code') continue;
        if (mark.type === 'bold') text = `**${text}**`;
        else if (mark.type === 'italic') text = `*${text}*`;
        else if (mark.type === 'strike') text = `~~${text}~~`;
        else if (mark.type === 'link') {
          const href = mark.attrs?.href || '';
          const title = mark.attrs?.title ? ` "${mark.attrs.title}"` : '';
          text = `[${text}](${href}${title})`;
        }
      }
      return text;
    })
    .join('');
}

function serializeTable(node: JSONContent): string {
  const rows = node.content || [];
  if (!rows.length) return '';
  const matrix = rows.map((row) =>
    (row.content || []).map((cell) => {
      const inner = (cell.content || [])
        .map((child) => serializeInline(child.content))
        .join('<br>')
        .replace(/\|/g, '\\|')
        .trim();
      return inner;
    })
  );
  const colCount = Math.max(1, ...matrix.map((r) => r.length));
  const padRow = (r: string[]) => {
    const out = r.slice();
    while (out.length < colCount) out.push('');
    return `| ${out.join(' | ')} |`;
  };
  const header = padRow(matrix[0] || []);
  const divider = `| ${Array(colCount).fill('---').join(' | ')} |`;
  const body = matrix.slice(1).map(padRow);
  return [header, divider, ...body].join('\n');
}

function serializeBlocks(nodes?: JSONContent[], indent = '', blockLines?: BlockLine[]): string {
  if (!nodes || !nodes.length) return '';
  const parts: string[] = [];

  let line = 0;
  for (const [index, n] of nodes.entries()) {
    const before = parts.length;
    switch (n.type) {
      case 'heading': {
        const lv = Math.min(6, Math.max(1, Number(n.attrs?.level || 1)));
        parts.push(`${'#'.repeat(lv)} ${serializeInline(n.content)}`);
        break;
      }
      case 'paragraph': {
        parts.push(serializeInline(n.content));
        break;
      }
      case 'codeBlock': {
        const lang = n.attrs?.language || '';
        const raw = (n.content || []).map((c) => c.text || '').join('');
        const fence = backtickFence(raw, 3);
        const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
        parts.push(`${fence}${lang}\n${body}\n${fence}`);
        break;
      }
      case 'mathBlock': {
        parts.push(`$$\n${n.attrs?.latex || ''}\n$$`);
        break;
      }
      case 'horizontalRule': {
        parts.push('---');
        break;
      }
      case 'image': {
        parts.push(imageMarkdown(n));
        break;
      }
      case 'blockquote': {
        const inner = serializeBlocks(n.content, '').split('\n');
        parts.push(inner.map((line) => (line ? `> ${line}` : '>')).join('\n'));
        break;
      }
      case 'callout': {
        const kind = String(n.attrs?.kind || 'note').toUpperCase();
        const inner = serializeBlocks(n.content, '').split('\n');
        parts.push([`> [!${kind}]`, ...inner.map((line) => (line ? `> ${line}` : '>'))].join('\n'));
        break;
      }
      case 'bulletList': {
        const items = (n.content || []).map((li) => serializeListItem(li, '- ', indent));
        parts.push(items.join('\n'));
        break;
      }
      case 'orderedList': {
        const start = Number(n.attrs?.start || 1);
        const items = (n.content || []).map((li, idx) => serializeListItem(li, `${start + idx}. `, indent));
        parts.push(items.join('\n'));
        break;
      }
      case 'taskList': {
        const items = (n.content || []).map((li) => {
          const mark = li.attrs?.checked ? '- [x] ' : '- [ ] ';
          return serializeListItem(li, mark, indent);
        });
        parts.push(items.join('\n'));
        break;
      }
      case 'table': {
        parts.push(serializeTable(n));
        break;
      }
      case 'rawHtmlBlock': {
        // 原始 HTML 块原样回写，保证打开再保存不丢任何一个字符
        parts.push(String(n.attrs?.raw || '').trimEnd());
        break;
      }
      default: {
        if (n.content) parts.push(serializeBlocks(n.content, indent));
      }
    }
    if (blockLines && parts.length > before) {
      const part = parts[before];
      if (part.trim()) blockLines.push({ index, line });
      line += 2 + (part.match(/\n/g)?.length ?? 0);
    }
  }

  return parts.join('\n\n');
}

function serializeListItem(li: JSONContent, prefix: string, indent: string): string {
  const children = li.content || [];
  if (!children.length) return `${indent}${prefix}`;
  const lines: string[] = [];
  children.forEach((child, idx) => {
    if (child.type === 'paragraph') {
      const text = serializeInline(child.content);
      lines.push(idx === 0 ? `${indent}${prefix}${text}` : `${indent}  ${text}`);
    } else if (child.type === 'bulletList' || child.type === 'orderedList' || child.type === 'taskList') {
      lines.push(serializeBlocks([child], `${indent}  `));
    } else {
      const sub = serializeBlocks([child], '')
        .split('\n')
        .map((l) => `${indent}  ${l}`)
        .join('\n');
      lines.push(idx === 0 ? `${indent}${prefix}\n${sub}` : sub);
    }
  });
  return lines.join('\n');
}

export function editorJsonToMarkdown(doc: JSONContent): string {
  const text = serializeBlocks(doc.content || []);
  return text ? `${text}\n` : '';
}

export interface BlockLine { index: number; line: number }
export interface PreviewAnchor { element: Element; line: number }

export function serializeWithLines(doc: JSONContent) {
  const blockLines: BlockLine[] = [];
  const text = serializeBlocks(doc.content, '', blockLines);
  return { markdown: text ? `${text}\n` : '', blockLines };
}

function takeAnchors(fragment: DocumentFragment): PreviewAnchor[] {
  const anchors: PreviewAnchor[] = [];
  for (const node of [...fragment.childNodes]) {
    if (node.nodeType !== Node.COMMENT_NODE || !node.nodeValue?.startsWith('blue-line:')) continue;
    const element = (node as Comment).nextElementSibling;
    if (element) anchors.push({ element, line: Number(node.nodeValue.slice(10)) });
    node.remove();
  }
  return anchors;
}

export function matchSourceBlocks(markdown: string, doc: JSONContent): BlockLine[] {
  const tpl = document.createElement('template');
  tpl.innerHTML = renderMarkdownCore(markdown, true, true);
  const types: Record<string, string> = { P: 'paragraph', PRE: 'codeBlock', UL: 'bulletList', OL: 'orderedList', BLOCKQUOTE: 'blockquote', TABLE: 'table', HR: 'horizontalRule' };
  const key = (type: string, text: string) => {
    const normalized = text.replace(/\s+/g, '');
    return type && (normalized || type === 'horizontalRule') ? `${type}:${normalized}` : '';
  };
  const blocks = takeAnchors(tpl.content).map(({ element, line }) => {
    const tag = element.tagName;
    let type = /^H[1-6]$/.test(tag) ? 'heading' : types[tag];
    let text = element.textContent || '';
    if (element.matches('[data-type="raw-html-block"]')) {
      type = 'rawHtmlBlock';
      text = decodeRawHtmlB64(element.getAttribute('data-raw-b64') || '');
    } else if (element.matches('[data-type="math-block"]')) {
      type = 'mathBlock';
      text = element.getAttribute('data-latex') || '';
    }
    return { line, id: element.querySelector('img') ? '' : key(type, text) };
  });
  const content = (node: JSONContent): string => node.text ?? node.content?.map(content).join('') ?? '';
  const keys = (doc.content || []).map(n => key(n.type, n.attrs?.raw ?? n.attrs?.latex ?? content(n)));
  // 两边都只出现一次才允许匹配；遇到图片拆段时，在附近重新找下一块。
  function unique(ids: string[]) {
    const seen = new Map<string, number>();
    ids.forEach((id, i) => seen.set(id, seen.has(id) ? -1 : i));
    return seen;
  }
  const source = unique(blocks.map(b => b.id));
  const target = unique(keys);
  const result: BlockLine[] = [];
  let previous = -1, shift = 0;
  blocks.forEach(({ id, line }, i) => {
    const index = target.get(id) ?? -1;
    if (!id || source.get(id) !== i || index <= previous || Math.abs(index - i - shift) > 12) return;
    result.push({ index, line });
    previous = index;
    shift = index - i;
  });
  return result;
}

/** 把 raw HTML 渲染成安全预览：details 内部正文先按 Markdown 渲染，再整体过白名单 */
export function renderRawHtmlPreview(
  rawHtml: string,
  resolveImgSrc?: (src: string) => string
): string {
  const raw = String(rawHtml || '');
  const trimmed = raw.trim();
  const details = trimmed.match(/^<details\b([^>]*)>([\s\S]*)<\/details>$/i);
  if (details) {
    const attrs = details[1];
    const inner = details[2];
    const summaryMatch = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
    const summary = summaryMatch ? summaryMatch[1] : '详情';
    const bodyMarkdown = summaryMatch ? inner.replace(summaryMatch[0], '') : inner;
    const bodyHtml = bodyMarkdown.trim()
      ? markdownToCleanHtml(bodyMarkdown, { resolveImgSrc })
      : '';
    const cleaned = sanitizeSafeHtml(
      `<details${attrs}><summary>${summary}</summary><div class="raw-details-body">${bodyHtml}</div></details>`,
      { resolveImgSrc }
    );
    // 消毒器会剔除 class，这里给自家生成的正文容器补回排版钩子
    const tpl = document.createElement('template');
    tpl.innerHTML = cleaned;
    const body = tpl.content.querySelector('details > div');
    if (body) body.className = 'raw-details-body';
    return tpl.innerHTML;
  }
  return sanitizeSafeHtml(raw, { resolveImgSrc });
}

/** 渲染纯净语义 HTML（供多平台发布/分屏预览/导出 HTML 共用） */
export function markdownToCleanHtml(
  markdown: string,
  opts: { resolveImgSrc?: (src: string) => string; renderMath?: boolean } = {}
): string {
  return cleanTemplate(markdown, opts).innerHTML;
}

export function renderSplitPreview(markdown: string, resolveImgSrc?: (src: string) => string) {
  const anchors: PreviewAnchor[] = [];
  const fragment = cleanTemplate(markdown, { renderMath: true }, anchors).content;
  fragment.querySelectorAll('img[src]').forEach(img => {
    const src = img.getAttribute('src')!;
    if (!isAllowedImage(src)) img.remove();
    else if (resolveImgSrc) img.setAttribute('src', resolveImgSrc(src));
  });
  return { fragment, anchors: anchors.filter(a => fragment.contains(a.element)) };
}

function cleanTemplate(markdown: string, opts: { resolveImgSrc?: (src: string) => string; renderMath?: boolean }, anchors?: PreviewAnchor[]) {
  const html = renderMarkdownCore(markdown, !!opts.renderMath, !!anchors);
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const byElement = new Map<Element, PreviewAnchor>();
  if (anchors) for (const anchor of takeAnchors(tpl.content)) {
    anchors.push(anchor);
    byElement.set(anchor.element, anchor);
  }
  tpl.content.querySelectorAll('div[data-type="raw-html-block"]').forEach((el) => {
    const b64 = el.getAttribute('data-raw-b64');
    const raw = b64 ? decodeRawHtmlB64(b64) : el.getAttribute('data-raw') || '';
    const frag = document.createElement('template');
    frag.innerHTML = renderRawHtmlPreview(raw, opts.resolveImgSrc);
    const anchor = byElement.get(el);
    if (anchor) {
      const visible = [...frag.content.children].find(child => child.textContent?.trim() || child.matches('hr, img, details, table') || child.querySelector('img, hr'));
      if (visible) {
        anchor.element = visible;
        byElement.set(visible, anchor);
      }
    }
    el.replaceWith(frag.content);
  });
  if (opts.renderMath) {
    tpl.content.querySelectorAll<HTMLElement>('[data-latex]').forEach((el) => {
      const displayMode = el.dataset.type === 'math-block';
      el.innerHTML = katex.renderToString(el.dataset.latex || '', {
        displayMode, throwOnError: false, trust: false, maxSize: 100,
      });
    });
    tpl.content.querySelectorAll('table').forEach((table) => {
      const wrap = document.createElement('div');
      wrap.className = 'table-scroll';
      wrap.tabIndex = 0;
      wrap.setAttribute('role', 'region');
      wrap.setAttribute('aria-label', '表格');
      table.replaceWith(wrap);
      wrap.append(table);
      const anchor = byElement.get(table);
      if (anchor) anchor.element = wrap;
    });
  }
  return tpl;
}
