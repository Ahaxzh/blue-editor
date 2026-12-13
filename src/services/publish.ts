// 王牌「一稿多发」直出引擎：公众号/知乎/掘金全内联复制 + 2x 金句分享卡片 + 免 Pandoc Word(.docx) + 单文件 HTML

import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import type { JSONContent } from '@tiptap/core';
import { markdownToCleanHtml } from './markdown';
import { bridge, resolveLocalFilePath } from './bridge';
import { migrateSkinId, type SkinId } from '../styles/skins';

export type PublishPlatform = 'wechat' | 'zhihu' | 'juejin';
export type PublishThemeKey = 'blue' | 'simple' | 'tech';

interface StyleRule {
  s: string;
  c: string;
}

const PUBLISH_THEMES: Record<PublishThemeKey, { name: string; rules: StyleRule[] }> = {
  blue: {
    name: '极简蓝调',
    rules: [
      { s: 'h1', c: 'font-size:22px;font-weight:700;color:#1d4ed8;border-bottom:2px solid #dbeafe;padding-bottom:6px;margin:22px 0 12px;line-height:1.35' },
      { s: 'h2', c: 'font-size:18px;font-weight:700;color:#1e40af;border-left:4px solid #3b82f6;padding-left:10px;margin:20px 0 10px;line-height:1.4' },
      { s: 'h3', c: 'font-size:16px;font-weight:700;color:#1f2937;margin:16px 0 8px' },
      { s: 'p', c: 'font-size:15px;line-height:1.85;color:#27272a;margin:12px 0' },
      { s: 'blockquote', c: 'border-left:4px solid #3b82f6;background:#eff6ff;color:#475569;padding:10px 14px;margin:14px 0;border-radius:0 6px 6px 0' },
      { s: 'pre', c: 'background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;overflow-x:auto;font-family:Consolas,Menlo,monospace;font-size:13px;line-height:1.6;margin:14px 0' },
      { s: 'code', c: 'background:#eef2ff;color:#1d4ed8;padding:2px 5px;border-radius:4px;font-family:Consolas,Menlo,monospace;font-size:13.5px' },
      { s: 'pre code', c: 'background:transparent;color:#1e293b;padding:0' },
      { s: 'table', c: 'border-collapse:collapse;width:100%;margin:14px 0;font-size:14px' },
      { s: 'th', c: 'border:1px solid #cbd5e1;background:#eff6ff;padding:8px 10px;text-align:left;font-weight:600' },
      { s: 'td', c: 'border:1px solid #e2e8f0;padding:8px 10px' },
      { s: 'ul,ol', c: 'padding-left:22px;margin:10px 0;line-height:1.8;font-size:15px;color:#27272a' },
      { s: 'hr', c: 'border:0;border-top:1px solid #e2e8f0;margin:20px 0' },
    ],
  },
  simple: {
    name: '素雅黑灰',
    rules: [
      { s: 'h1', c: 'font-size:22px;font-weight:700;color:#111827;border-bottom:1px solid #d1d5db;padding-bottom:6px;margin:22px 0 12px' },
      { s: 'h2', c: 'font-size:18px;font-weight:700;color:#111827;margin:20px 0 10px' },
      { s: 'h3', c: 'font-size:16px;font-weight:600;color:#374151;margin:16px 0 8px' },
      { s: 'p', c: 'font-size:15px;line-height:1.88;color:#1f2937;margin:12px 0' },
      { s: 'blockquote', c: 'border-left:3px solid #6b7280;background:#f9fafb;color:#4b5563;padding:10px 14px;margin:14px 0' },
      { s: 'pre', c: 'background:#f3f4f6;border-radius:6px;padding:12px 14px;font-family:Consolas,monospace;font-size:13px;line-height:1.6;margin:14px 0' },
      { s: 'code', c: 'background:#f3f4f6;color:#111827;padding:2px 5px;border-radius:3px;font-family:Consolas,monospace;font-size:13.5px' },
      { s: 'pre code', c: 'background:transparent;padding:0' },
      { s: 'table', c: 'border-collapse:collapse;width:100%;margin:14px 0;font-size:14px' },
      { s: 'th', c: 'border:1px solid #d1d5db;background:#f3f4f6;padding:8px 10px;text-align:left' },
      { s: 'td', c: 'border:1px solid #e5e7eb;padding:8px 10px' },
      { s: 'ul,ol', c: 'padding-left:22px;margin:10px 0;line-height:1.85;font-size:15px' },
    ],
  },
  tech: {
    name: '极客青墨',
    rules: [
      { s: 'h1', c: 'font-size:22px;font-weight:700;color:#0f766e;border-bottom:2px solid #ccfbf1;padding-bottom:6px;margin:22px 0 12px' },
      { s: 'h2', c: 'font-size:18px;font-weight:700;color:#115e59;border-left:4px solid #14b8a6;padding-left:10px;margin:20px 0 10px' },
      { s: 'h3', c: 'font-size:16px;font-weight:700;color:#134e4a;margin:16px 0 8px' },
      { s: 'p', c: 'font-size:15px;line-height:1.85;color:#1e293b;margin:12px 0' },
      { s: 'blockquote', c: 'border-left:4px solid #14b8a6;background:#f0fdfa;color:#334155;padding:10px 14px;margin:14px 0' },
      { s: 'pre', c: 'background:#0f172a;color:#e2e8f0;border-radius:8px;padding:14px 16px;font-family:Consolas,monospace;font-size:13px;line-height:1.65;margin:14px 0' },
      { s: 'code', c: 'background:#ccfbf1;color:#0f766e;padding:2px 5px;border-radius:4px;font-family:Consolas,monospace;font-size:13.5px' },
      { s: 'pre code', c: 'background:transparent;color:#e2e8f0;padding:0' },
      { s: 'table', c: 'border-collapse:collapse;width:100%;margin:14px 0;font-size:14px' },
      { s: 'th', c: 'border:1px solid #99f6e4;background:#f0fdfa;padding:8px 10px;text-align:left' },
      { s: 'td', c: 'border:1px solid #cbd5e1;padding:8px 10px' },
      { s: 'ul,ol', c: 'padding-left:22px;margin:10px 0;line-height:1.85;font-size:15px' },
    ],
  },
};

export function buildPlatformHtml(
  markdown: string,
  platform: PublishPlatform,
  themeKey: PublishThemeKey
): { html: string; plain: string; localImgCount: number; refCount: number } {
  const host = document.createElement('div');
  host.innerHTML = markdownToCleanHtml(markdown);

  let localImgCount = 0;
  host.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') || '';
    if (!/^https?:/i.test(src)) {
      localImgCount++;
      if (platform === 'wechat') {
        img.replaceWith(document.createTextNode('[本地图片，请在后台重新上传]'));
      }
    }
  });

  // 公众号外链自动转为文末参考资料脚注；知乎/掘金保留原链接
  const refs: string[] = [];
  if (platform === 'wechat') {
    host.querySelectorAll('a').forEach((a) => {
      const href = a.getAttribute('href') || '';
      const txt = document.createTextNode(a.textContent || '');
      if (!/^https?:/i.test(href)) {
        a.replaceWith(txt);
        return;
      }
      refs.push(href);
      const sup = document.createElement('sup');
      sup.textContent = `[${refs.length}]`;
      sup.style.cssText = 'color:#3b82f6;margin-left:2px;font-size:11px';
      a.replaceWith(txt, sup);
    });
  }

  // 公众号代码块保留空白换行，避免后台剥离 white-space
  if (platform === 'wechat') {
    host.querySelectorAll('pre code').forEach((c) => {
      c.innerHTML = c.innerHTML.replace(/\n/g, '<br>').replace(/ {2}/g, ' &nbsp;');
    });
  }

  if (refs.length) {
    const sec = document.createElement('section');
    sec.innerHTML =
      '<h3 style="font-size:15px;margin:20px 0 8px;color:#475569">参考资料</h3>' +
      refs
        .map(
          (u, i) =>
            `<p style="font-size:13px;line-height:1.6;color:#64748b;margin:4px 0;word-break:break-all">[${i + 1}] ${u}</p>`
        )
        .join('');
    host.appendChild(sec);
  }

  const theme = PUBLISH_THEMES[themeKey] || PUBLISH_THEMES.blue;
  for (const rule of theme.rules) {
    host.querySelectorAll(rule.s).forEach((el) => {
      (el as HTMLElement).style.cssText += ';' + rule.c;
    });
  }

  host.querySelectorAll('*').forEach((el) => {
    el.removeAttribute('class');
    el.removeAttribute('id');
  });

  const html =
    '<section style="font-family:-apple-system,BlinkMacSystemFont,PingFang SC,Microsoft YaHei,sans-serif;padding:4px 2px">' +
    host.innerHTML +
    '</section>';
  return { html, plain: host.textContent || '', localImgCount, refCount: refs.length };
}

export async function copyRichHtml(html: string, plain: string): Promise<boolean> {
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}

// ---------- 小红书 / 朋友圈「金句卡片」2x 高清 Canvas 渲染器 ----------

interface CardPalette {
  bg: string;
  cardBg: string;
  cardGradient?: [string, string];
  border: string;
  divider: string;
  accent: string;
  text: string;
  muted: string;
  shadow: string;
  radius: number;
  borderWidth: number;
  font: string;
  paperDots?: boolean;
}

const CARD_PALETTES: Record<SkinId, CardPalette> = {
  porcelain: {
    bg: '#E1EEF2',
    cardBg: '#FCFEFF',
    border: '#C9DBE3',
    divider: '#9EB9CA',
    accent: '#1954BC',
    text: '#20354A',
    muted: '#526880',
    shadow: 'rgba(20, 60, 91, 0.15)',
    radius: 18,
    borderWidth: 2,
    font: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  paper: {
    bg: '#EDDBBA',
    cardBg: '#FFF4DB',
    border: '#D8C3A1',
    divider: '#B59975',
    accent: '#9F3021',
    text: '#443126',
    muted: '#715741',
    shadow: 'rgba(87, 55, 21, 0.16)',
    radius: 14,
    borderWidth: 2,
    font: '"LXGW WenKai", "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", Georgia, serif',
    paperDots: true,
  },
  editorial: {
    bg: '#D8E2D6',
    cardBg: '#F5F6EC',
    border: '#C0CEBD',
    divider: '#8EA38F',
    accent: '#005B40',
    text: '#242F29',
    muted: '#4F6256',
    shadow: 'rgba(25, 49, 32, 0.09)',
    radius: 4,
    borderWidth: 2,
    font: '"Helvetica Neue", "Inter", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  midnight: {
    bg: '#0D172C',
    cardBg: '#182740',
    cardGradient: ['#203150', '#101C32'],
    border: '#304562',
    divider: '#4D6687',
    accent: '#7DCFFF',
    text: '#D6E3F8',
    muted: '#93ABCF',
    shadow: 'rgba(2, 5, 18, 0.62)',
    radius: 18,
    borderWidth: 2,
    font: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  obsidian: {
    bg: '#10110F',
    cardBg: '#1C1E1B',
    border: '#373B33',
    divider: '#53594C',
    accent: '#B7D77D',
    text: '#E0E3D9',
    muted: '#9EA593',
    shadow: 'rgba(0, 0, 0, 0.56)',
    radius: 16,
    borderWidth: 2,
    font: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  dusk: {
    bg: '#211A25',
    cardBg: '#322733',
    border: '#503F50',
    divider: '#74596B',
    accent: '#F3A8B4',
    text: '#EADBD7',
    muted: '#B597A6',
    shadow: 'rgba(16, 6, 16, 0.58)',
    radius: 16,
    borderWidth: 2,
    font: '"LXGW WenKai", "Source Han Serif SC", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
};

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

const NO_LINE_START = new Set([...'，。、！？；：）》】”’,.!?;:)']);

function wrapCanvasLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!para.trim()) {
      out.push('');
      continue;
    }
    // 英文单词/数字整体作为一个 token，中文和标点逐字切分，防止英文从中间截断
    const tokens = para.match(/[A-Za-z0-9._-]+|\s+|./gu) || [];
    let line = '';
    for (const tk of tokens) {
      const next = line + tk;
      if (ctx.measureText(next).width > maxWidth && line) {
        if (tk.length === 1 && NO_LINE_START.has(tk)) {
          out.push(next);
          line = '';
        } else {
          out.push(line.trimEnd());
          line = tk.trimStart();
        }
      } else {
        line = next;
      }
    }
    if (line.trim()) out.push(line.trimEnd());
  }
  return out;
}

export function renderQuoteCard(
  canvas: HTMLCanvasElement,
  quote: string,
  author: string,
  skinKey: string
): void {
  const resolvedSkin = migrateSkinId(skinKey);
  const pal = CARD_PALETTES[resolvedSkin];
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const W = 900;
  const H = 1200;
  canvas.width = W;
  canvas.height = H;

  // 外背景
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  if (pal.paperDots) {
    ctx.fillStyle = 'rgba(130, 114, 86, 0.14)';
    for (let x = 24; x < W; x += 28) {
      for (let y = 24; y < H; y += 28) {
        ctx.fillRect(x, y, 2, 2);
      }
    }
  }

  const pad = 74;
  const cx = pad;
  const cy = pad;
  const cw = W - pad * 2;
  const ch = H - pad * 2;

  // 柔和外投影
  ctx.save();
  ctx.shadowColor = pal.shadow;
  ctx.shadowBlur = 36;
  ctx.shadowOffsetY = 16;
  traceRoundedRect(ctx, cx, cy, cw, ch, pal.radius);
  ctx.fillStyle = pal.cardBg;
  ctx.fill();
  ctx.restore();

  // 卡片主体底色（深靛皮肤支持陶瓷渐变）
  traceRoundedRect(ctx, cx, cy, cw, ch, pal.radius);
  if (pal.cardGradient) {
    const grad = ctx.createLinearGradient(cx, cy, cx + cw, cy + ch);
    grad.addColorStop(0, pal.cardGradient[0]);
    grad.addColorStop(1, pal.cardGradient[1]);
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = pal.cardBg;
  }
  ctx.fill();

  ctx.strokeStyle = pal.border;
  ctx.lineWidth = pal.borderWidth;
  ctx.stroke();

  // 顶部引线标尺与引号
  ctx.fillStyle = pal.accent;
  ctx.fillRect(cx + 68, cy + 72, 64, 6);

  ctx.font = '700 84px Georgia, serif';
  ctx.fillStyle = pal.accent;
  ctx.fillText('“', cx + 62, cy + 188);

  // 自动适配字号排版正文
  const cleanQuote = quote.trim() || '写作本该轻快而专注。';
  const fontSize = cleanQuote.length > 160 ? 34 : cleanQuote.length > 90 ? 40 : 48;
  const lineHeight = Math.round(fontSize * 1.72);
  ctx.font = `500 ${fontSize}px ${pal.font}`;
  ctx.fillStyle = pal.text;
  const lines = wrapCanvasLines(ctx, cleanQuote, cw - 140).slice(0, 14);

  let y = cy + 250;
  for (const l of lines) {
    if (l) ctx.fillText(l, cx + 68, y);
    y += lineHeight;
  }

  // 底部署名与日期
  ctx.strokeStyle = pal.divider;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cx + 68, cy + ch - 132);
  ctx.lineTo(cx + cw - 68, cy + ch - 132);
  ctx.stroke();

  ctx.font = `600 26px ${pal.font}`;
  ctx.fillStyle = pal.muted;
  ctx.fillText(author.trim() || 'Blue Editor', cx + 68, cy + ch - 82);

  const dateStr = new Date().toLocaleDateString('zh-CN');
  ctx.font = `500 22px ${pal.font}`;
  const dw = ctx.measureText(dateStr).width;
  ctx.fillText(dateStr, cx + cw - 68 - dw, cy + ch - 82);
}

// ---------- 免 Pandoc 纯前端 Word (.docx) 生成器 ----------

function runsFromInline(nodes?: JSONContent[]): TextRun[] {
  if (!nodes || !nodes.length) return [new TextRun('')];
  const runs: TextRun[] = [];
  for (const n of nodes) {
    if (n.type === 'hardBreak') {
      runs.push(new TextRun({ break: 1 }));
      continue;
    }
    if (n.type === 'mathInline') {
      runs.push(new TextRun({ text: n.attrs?.latex || '', italics: true, font: 'Cambria Math' }));
      continue;
    }
    if (n.type !== 'text') continue;
    const marks = n.marks || [];
    const bold = marks.some((m) => m.type === 'bold');
    const italics = marks.some((m) => m.type === 'italic');
    const strike = marks.some((m) => m.type === 'strike');
    const isCode = marks.some((m) => m.type === 'code');
    runs.push(
      new TextRun({
        text: n.text || '',
        bold,
        italics,
        strike,
        font: isCode ? 'Consolas' : 'Microsoft YaHei',
        shading: isCode ? { type: ShadingType.CLEAR, fill: 'EEF2FF' } : undefined,
      })
    );
  }
  return runs;
}

const HEADING_LEVELS: Record<number, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
  4: HeadingLevel.HEADING_4,
  5: HeadingLevel.HEADING_5,
  6: HeadingLevel.HEADING_6,
};

export async function exportDocxBytes(docJson: JSONContent): Promise<Uint8Array> {
  const children: Array<Paragraph | Table> = [];

  for (const n of docJson.content || []) {
    if (n.type === 'heading') {
      const lv = Math.min(6, Math.max(1, Number(n.attrs?.level || 1)));
      children.push(
        new Paragraph({
          heading: HEADING_LEVELS[lv],
          children: runsFromInline(n.content),
          spacing: { before: 240, after: 120 },
        })
      );
    } else if (n.type === 'paragraph') {
      children.push(
        new Paragraph({
          children: runsFromInline(n.content),
          spacing: { after: 140, line: 340 },
        })
      );
    } else if (n.type === 'codeBlock') {
      const raw = (n.content || []).map((c) => c.text || '').join('');
      const lines = raw.replace(/\n$/, '').split('\n');
      children.push(
        new Paragraph({
          shading: { type: ShadingType.CLEAR, fill: 'F4F6FA' },
          border: {
            left: { style: BorderStyle.SINGLE, size: 12, color: '3B5BF5' },
          },
          spacing: { before: 120, after: 160, line: 280 },
          children: lines.flatMap((line, i) => [
            new TextRun({ text: line, font: 'Consolas', size: 20 }),
            ...(i < lines.length - 1 ? [new TextRun({ break: 1 })] : []),
          ]),
        })
      );
    } else if (n.type === 'blockquote' || n.type === 'callout') {
      const text = (n.content || [])
        .map((c) => (c.content || []).map((t) => t.text || '').join(''))
        .join('\n');
      children.push(
        new Paragraph({
          indent: { left: 360 },
          shading: { type: ShadingType.CLEAR, fill: 'F8FAFC' },
          border: { left: { style: BorderStyle.SINGLE, size: 16, color: '64748B' } },
          spacing: { before: 100, after: 140 },
          children: [new TextRun({ text, color: '475569', font: 'Microsoft YaHei' })],
        })
      );
    } else if (n.type === 'bulletList' || n.type === 'orderedList' || n.type === 'taskList') {
      (n.content || []).forEach((li, idx) => {
        const prefix =
          n.type === 'orderedList'
            ? `${idx + 1}. `
            : n.type === 'taskList'
              ? li.attrs?.checked
                ? '☑ '
                : '☐ '
              : '• ';
        const firstP = (li.content || []).find((c) => c.type === 'paragraph');
        children.push(
          new Paragraph({
            indent: { left: 360 },
            spacing: { after: 80 },
            children: [new TextRun({ text: prefix, font: 'Microsoft YaHei' }), ...runsFromInline(firstP?.content)],
          })
        );
      });
    } else if (n.type === 'table') {
      const rows = (n.content || []).map(
        (row, rIdx) =>
          new TableRow({
            children: (row.content || []).map((cell) => {
              const p = (cell.content || [])[0];
              return new TableCell({
                shading: rIdx === 0 ? { type: ShadingType.CLEAR, fill: 'EFF6FF' } : undefined,
                children: [
                  new Paragraph({
                    alignment: AlignmentType.LEFT,
                    children: runsFromInline(p?.content),
                  }),
                ],
              });
            }),
          })
      );
      if (rows.length) {
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows,
          })
        );
      }
    } else if (n.type === 'mathBlock') {
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 120, after: 120 },
          children: [new TextRun({ text: n.attrs?.latex || '', italics: true, font: 'Cambria Math' })],
        })
      );
    }
  }

  const doc = new Document({
    sections: [{ children }],
  });
  const blob = await Packer.toBlob(doc);
  return new Uint8Array(await blob.arrayBuffer());
}

// ---------- 单文件自包含 HTML 导出 ----------

export async function buildStandaloneHtml(
  title: string,
  markdown: string,
  docPath: string | null
): Promise<string> {
  const host = document.createElement('div');
  host.innerHTML = markdownToCleanHtml(markdown);

  // 本地图片内嵌为 data URI
  const imgs = [...host.querySelectorAll('img')];
  await Promise.all(
    imgs.map(async (img) => {
      const local = resolveLocalFilePath(img.getAttribute('src') || '', docPath);
      if (!local) return;
      try {
        const res = await bridge.readImageBase64(local);
        img.setAttribute('src', `data:${res.mime};base64,${res.base64}`);
      } catch {
        // 读取不到保留原引用
      }
    })
  );

  const safeTitle = title.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c] || c));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  body { max-width: 780px; margin: 40px auto; padding: 0 24px; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; color: #181d27; line-height: 1.85; font-size: 15.5px; }
  h1,h2,h3 { line-height: 1.35; }
  pre { background: #f6f8fb; border: 1px solid #e5e9f0; border-radius: 8px; padding: 14px 16px; overflow-x: auto; font-family: Consolas, Menlo, monospace; font-size: 13.5px; }
  code { background: #f3f5fa; padding: 2px 5px; border-radius: 4px; font-family: Consolas, Menlo, monospace; font-size: 0.9em; }
  pre code { background: transparent; padding: 0; }
  /* 普通引用：书刊式灰线 + 透明底，与编辑器一致 */
  blockquote { border-left: 2.5px solid #d4dbe4; background: transparent; margin: 14px 0; padding: 0.45em 1.05em; color: #535862; }
  /* Callout：与编辑器一致的细框柔底 + 圆点标签 */
  .callout-box { --callout-tone: #4a6485; margin: 14px 0; padding: 12px 16px; border: 1px solid color-mix(in srgb, var(--callout-tone) 20%, #e8ecf1); border-radius: 8px; background: color-mix(in srgb, var(--callout-tone) 5%, #f7f8fa); }
  .callout-box[data-kind="note"] { --callout-tone: #4a6485; }
  .callout-box[data-kind="tip"] { --callout-tone: #3c7361; }
  .callout-box[data-kind="warning"] { --callout-tone: #9c6c2d; }
  .callout-box[data-kind="important"] { --callout-tone: #74568c; }
  .callout-head { display: flex; align-items: center; gap: 6px; font-size: 0.8em; font-weight: 600; letter-spacing: 0.04em; color: color-mix(in srgb, var(--callout-tone) 78%, #181d27); margin-bottom: 6px; }
  .callout-head::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--callout-tone); opacity: 0.85; flex-shrink: 0; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0; }
  th, td { border: 1px solid #dce2ec; padding: 8px 12px; text-align: left; }
  th { background: #f6f8fb; }
  img { max-width: 100%; border-radius: 6px; }
</style>
</head>
<body>${host.innerHTML}</body>
</html>`;
}

// ---------- 无页眉页脚离屏 PDF 印刷版 HTML（白底 + 代码高亮 + KaTeX 字体内联 + 本地图片内嵌） ----------

let cachedKatexCss: string | null = null;

async function collectInlineKatexCss(): Promise<string> {
  if (cachedKatexCss !== null) return cachedKatexCss;
  const rules: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let cssRules: CSSRuleList;
    try {
      cssRules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(cssRules)) {
      const txt = rule.cssText;
      if (txt.includes('KaTeX') || txt.includes('.katex')) {
        rules.push(txt);
      }
    }
  }
  let css = rules.join('\n');
  // 仅内联 woff2 字体（WebView2 原生完整支持），剔除多余 ttf/woff 保持打印临时页轻量快速
  const urlMatches = [...css.matchAll(/url\(["']?([^"')]+?\.woff2)["']?\)/gi)];
  const cache = new Map<string, string>();
  await Promise.all(
    urlMatches.map(async (m) => {
      const u = m[1];
      if (cache.has(u) || u.startsWith('data:')) return;
      try {
        const res = await fetch(u);
        if (!res.ok) return;
        const buf = new Uint8Array(await res.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) {
          bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        }
        cache.set(u, `data:font/woff2;base64,${btoa(bin)}`);
      } catch {
        // 字体读取失败保留原声明
      }
    })
  );
  css = css.replace(/url\(["']?([^"')]+?\.woff2)["']?\)/gi, (full, u) =>
    cache.has(u) ? `url("${cache.get(u)}")` : full
  );
  cachedKatexCss = css;
  return css;
}

export async function buildPrintHtml(
  title: string,
  markdown: string,
  docPath: string | null,
  editorDom?: HTMLElement | null
): Promise<string> {
  const host = document.createElement('div');
  if (editorDom) {
    host.innerHTML = editorDom.innerHTML;
    // 移除编辑态 UI 控件（代码语言下拉、复制按钮、图片拖拽缩放手柄）
    host.querySelectorAll('.code-block-head, .img-resize-handle').forEach((el) => el.remove());
    host.querySelectorAll('[contenteditable]').forEach((el) => el.removeAttribute('contenteditable'));
  } else {
    host.innerHTML = markdownToCleanHtml(markdown);
  }

  // 把图片内嵌成 data URI（兼容原始相对路径与 asset:// URL）
  const imgs = [...host.querySelectorAll('img')];
  await Promise.all(
    imgs.map(async (img) => {
      const src = img.getAttribute('src') || '';
      if (!src || /^data:/i.test(src)) return;
      const local = resolveLocalFilePath(src, docPath);
      if (local) {
        try {
          const res = await bridge.readImageBase64(local);
          img.setAttribute('src', `data:${res.mime};base64,${res.base64}`);
          return;
        } catch {
          // 继续尝试从当前 WebView 拉取
        }
      }
      if (/^https?:\/\/asset\.localhost|^asset:/i.test(src)) {
        try {
          const r = await fetch(src);
          if (!r.ok) return;
          const blob = await r.blob();
          const dataUrl = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.readAsDataURL(blob);
          });
          if (dataUrl) img.setAttribute('src', dataUrl);
        } catch {
          // 忽略无法内联的图片
        }
      }
    })
  );

  const hasMath = Boolean(host.querySelector('.katex'));
  const katexCss = hasMath ? await collectInlineKatexCss() : '';
  const safeTitle = title.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c] || c));

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  @page { size: A4; margin: 18mm 18mm; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #181d27;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif;
    font-size: 14.5px;
    line-height: 1.82;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .doc { width: 100%; }
  .doc > * + * { margin-top: 0.7em; }
  h1 { font-size: 1.9em; line-height: 1.3; margin: 0 0 0.55em; border-bottom: 1.5px solid #e5e9f0; padding-bottom: 0.25em; }
  h2 { font-size: 1.42em; line-height: 1.35; margin: 1.2em 0 0.45em; }
  h3 { font-size: 1.16em; line-height: 1.4; margin: 1em 0 0.35em; }
  h4 { font-size: 1.02em; font-weight: 700; margin: 0.85em 0 0.3em; }
  h1, h2, h3, h4, h5, h6 { break-after: avoid; page-break-after: avoid; }
  p { margin: 0.55em 0; }
  a { color: #2563eb; text-decoration: none; }
  code { font-family: "JetBrains Mono", Consolas, Menlo, monospace; font-size: 0.88em; background: #f3f5fa; padding: 0.14em 0.4em; border-radius: 4px; color: #1e293b; }
  .code-block-wrap { margin: 0.9em 0; border: 1px solid #e2e8f0; border-radius: 6px; background: #f8fafc; overflow: hidden; break-inside: avoid; page-break-inside: avoid; }
  pre { margin: 0; padding: 12px 14px; font-family: "JetBrains Mono", Consolas, Menlo, monospace; font-size: 12.5px; line-height: 1.62; white-space: pre-wrap; word-break: break-word; background: #f8fafc; }
  pre code { background: transparent; padding: 0; font-size: inherit; }
  /* 普通引用：书刊式灰线 + 透明底，与编辑器一致 */
  blockquote { margin: 0.9em 0; padding: 0.45em 1.05em; border-left: 2.5px solid #d4dbe4; background: transparent; color: #535862; border-radius: 0; break-inside: avoid; }
  blockquote p { margin: 0.2em 0; }
  /* Callout：四边等宽细框 + 低饱和柔底 + 柔和圆点标签，与编辑器审美统一 */
  .callout-box { --callout-tone: #4a6485; margin: 0.9em 0; padding: 12px 16px; border: 1px solid color-mix(in srgb, var(--callout-tone) 20%, #e8ecf1); border-radius: 6px; background: color-mix(in srgb, var(--callout-tone) 5%, #f7f8fa); break-inside: avoid; }
  .callout-box[data-kind="note"] { --callout-tone: #4a6485; }
  .callout-box[data-kind="tip"] { --callout-tone: #3c7361; }
  .callout-box[data-kind="warning"] { --callout-tone: #9c6c2d; }
  .callout-box[data-kind="important"] { --callout-tone: #74568c; }
  .callout-head { display: flex; align-items: center; gap: 6px; font-size: 0.8em; font-weight: 600; letter-spacing: 0.04em; color: color-mix(in srgb, var(--callout-tone) 78%, #181d27); margin-bottom: 6px; }
  .callout-head::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--callout-tone); opacity: 0.85; flex-shrink: 0; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 13.5px; break-inside: avoid; page-break-inside: avoid; }
  th, td { border: 1px solid #d4dbe4; padding: 7px 10px; text-align: left; vertical-align: top; }
  th { background: #f3f6fb; font-weight: 600; }
  ul, ol { padding-left: 1.55em; margin: 0.5em 0; }
  li { margin: 0.22em 0; }
  li > p { margin: 0.15em 0; }
  ul[data-type="taskList"] { list-style: none; padding-left: 0.2em; }
  ul[data-type="taskList"] li { display: flex; align-items: flex-start; gap: 7px; }
  ul[data-type="taskList"] li > div > p { margin: 0; }
  hr { border: 0; border-top: 1px solid #d4dbe4; margin: 1.4em 0; }
  img { max-width: 100%; height: auto; border-radius: 6px; break-inside: avoid; }
  .math-block { margin: 0.9em 0; padding: 10px 14px; background: #f8fafc; border-radius: 6px; text-align: center; break-inside: avoid; }
  /* 浅色语法高亮 */
  .hljs-comment, .hljs-quote { color: #6a737d; font-style: italic; }
  .hljs-keyword, .hljs-selector-tag, .hljs-subst { color: #cf222e; font-weight: 500; }
  .hljs-string, .hljs-doctag, .hljs-regexp { color: #0a3069; }
  .hljs-title, .hljs-section { color: #8250df; }
  .hljs-number, .hljs-literal, .hljs-variable, .hljs-attr { color: #0550ae; }
  .hljs-built_in, .hljs-type { color: #953800; }
  ${katexCss}
</style>
</head>
<body><div class="doc">${host.innerHTML}</div></body>
</html>`;
}
