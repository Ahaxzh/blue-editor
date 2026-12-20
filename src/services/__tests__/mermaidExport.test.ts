import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import * as mermaid from '../mermaid';
import * as png from '../mermaidPng';
import { paperDiagramTheme } from '../mermaidTheme';
import { buildPlatformArticle, buildPlatformHtml, buildPrintHtml, buildStandaloneHtml, exportDocxBytes } from '../publish';
import { createDiagramPngBatch } from '../mermaidExport';

const valid = '```mermaid\nflowchart LR\nA-->B\n```';
const bad = '```mermaid\n错误 <正文>\n```';
const mixed = `${valid}\n\n${bad}`;
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='), c => c.charCodeAt(0));
const frame = {
  width: 1200, height: 600, diagramType: 'flowchart',
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 600"><text>新图</text></svg>',
};

beforeEach(() => {
  vi.spyOn(mermaid, 'renderMermaid').mockImplementation(async source => source.includes('错误')
    ? { ok: false, reason: 'syntax', message: '语法错误' } : { ok: true, frame });
  vi.spyOn(png, 'diagramPng').mockResolvedValue({ bytes, width: 1, height: 1 });
});
afterEach(() => { vi.restoreAllMocks(); });

it('独立 HTML 保留自然尺寸、中文标题、打印样式和错误源码', async () => {
  const doc = parse(await buildStandaloneHtml('标题', mixed, null));
  const svg = doc.querySelector('figure.blue-diagram > svg')!;
  expect(svg.getAttribute('width')).toBe('1200');
  expect(svg.getAttribute('viewBox')).toBe('0 0 1200 600');
  expect(svg.querySelector('title')?.textContent).toBe('流程图');
  expect(doc.querySelector('script, img, link')).toBeNull();
  expect(doc.querySelector('style')?.textContent).toContain('@media print');
  expect(doc.querySelector('pre')?.textContent).toContain('错误 <正文>');
  const calls = vi.mocked(mermaid.renderMermaid).mock.calls;
  expect(calls[0][1]).toMatchObject({ theme: paperDiagramTheme(), priority: 'export', now: calls[1][1].now });
});

it('打印只读复制件的直接源码，去掉旧图、查找标记和按钮', async () => {
  const editor = document.createElement('div');
  editor.innerHTML = '<div class="code-block-wrap" data-blue-diagram="mermaid"><button>编辑</button><pre hidden><code>当前<span class="find-match">内容</span></code></pre><svg>旧图</svg><small>旧提示</small></div>';
  const doc = parse(await buildPrintHtml('稿件', bad, null, editor));
  expect(mermaid.renderMermaid).toHaveBeenCalledWith('当前内容', expect.anything());
  expect(doc.querySelector('.doc')?.textContent).toBe('流程图新图');
  expect(doc.querySelector('button, .find-match, pre, small')).toBeNull();
  expect(editor.querySelector('button')).not.toBeNull();
  const svg = doc.querySelector('svg')!;
  expect(Number(svg.getAttribute('width'))).toBeCloseTo(174 * 96 / 25.4);
  expect(Number(svg.getAttribute('height'))).toBeCloseTo(87 * 96 / 25.4);
  expect(doc.querySelector('style')?.textContent).toContain('page-break-inside: avoid');
});

it('源码和残缺外壳都从 Markdown 打印，长图按高度缩放', async () => {
  const shell = document.createElement('div');
  shell.innerHTML = '<div class="code-block-wrap" data-blue-diagram="mermaid">不能打印</div>';
  for (const editor of [null, shell]) {
    vi.mocked(mermaid.renderMermaid).mockResolvedValueOnce({ ok: true, frame: { ...frame, height: 4000 } });
    const doc = parse(await buildPrintHtml('稿件', mixed, null, editor));
    expect(doc.body.textContent).not.toContain('不能打印');
    expect(doc.querySelector('pre')?.textContent).toContain('错误');
    expect(Number(doc.querySelector('svg')?.getAttribute('height'))).toBeCloseTo(245 * 96 / 25.4);
  }
});

it('旧接口始终同步，无图新接口保持原四字段', () => {
  expect(buildPlatformHtml(valid, 'wechat', 'blue').html).toContain('<pre');
  expect(buildPlatformArticle('正文', 'wechat', 'blue')).toEqual(buildPlatformHtml('正文', 'wechat', 'blue'));
  expect(mermaid.renderMermaid).not.toHaveBeenCalled();
});

it.each(['wechat', 'zhihu', 'juejin'] as const)('%s 仅过滤用户图片，纯文本保留完整图表', async platform => {
  const pending = buildPlatformArticle(`![图片](./local.png)\n\n${mixed}`, platform, 'tech');
  expect(pending).toBeInstanceOf(Promise);
  const article = await pending;
  expect(article.localImgCount).toBe(1);
  expect(article.diagramFallbackCount).toBe(1);
  expect(article.plain).toContain('flowchart LR\nA-->B');
  const doc = parse(article.html);
  expect(doc.querySelector('img[src="./local.png"]') !== null).toBe(platform !== 'wechat');
  expect(doc.querySelector<HTMLImageElement>('img[src^="data:image/png;base64,"]')?.style.maxWidth).toBe('1080px');
  expect(doc.querySelector('pre')?.textContent).toContain('错误 <正文>');
});

it('公众号成功图与失败图混排，纯文本保留两份源码，网页保留换行和缩进', async () => {
  const source = 'flowchart LR\n  A[错误\n  B-->C';
  const article = await buildPlatformArticle(`${valid}\n\n\`\`\`mermaid\n${source}\n\`\`\``, 'wechat', 'blue');
  expect(article.plain).toContain('flowchart LR\nA-->B');
  expect(article.plain).toContain(source);
  const doc = parse(article.html);
  expect(doc.querySelectorAll('img')).toHaveLength(1);
  expect(doc.querySelectorAll('pre')).toHaveLength(1);
  expect(doc.querySelector('pre code').innerHTML).toContain('flowchart LR<br> &nbsp;A[错误<br> &nbsp;B');
});

it('PNG 编码失败不影响下一张，同一批最多 16 MiB', async () => {
  const generate = createDiagramPngBatch('word');
  vi.mocked(png.diagramPng).mockRejectedValueOnce(new Error()).mockResolvedValue({ bytes: new Uint8Array(4 * 1024 * 1024), width: 1, height: 1 });
  expect(await generate(valid)).toBeUndefined();
  for (let i = 0; i < 4; i++) expect(await generate(valid)).toBeDefined();
  expect(await generate(valid)).toBeUndefined();
});

it('Word 嵌入真实 PNG、按比例限制宽度，重复图各有引用，错误保留代码', async () => {
  const files = unzipSync(await exportDocxBytes(`${mixed}\n\n${valid}`));
  const path = Object.keys(files).find(name => /^word\/media\/.+\.png$/.test(name))!;
  expect([...files[path].slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const xml = strFromU8(files['word/document.xml']);
  const rels = strFromU8(files['word/_rels/document.xml.rels']);
  const refs = [...xml.matchAll(/r:embed="([^"]+)"/g)];
  expect(refs).toHaveLength(2);
  for (const ref of refs) expect(rels).toContain(`Id="${ref[1]}"`);
  expect(rels).toContain(path.slice(5));
  expect(xml).toContain(`wp:extent cx="${601 * 9525}" cy="${300 * 9525}"`);
  expect(xml).toContain('错误 &lt;正文&gt;');
  expect(xml).not.toContain('flowchart');
});

it('Word 引用、列表和两列表格分别扣除缩进、标识和内边距', async () => {
  const code = { type: 'codeBlock', attrs: { language: 'Mermaid' }, content: [{ type: 'text', text: '图' }] };
  const files = unzipSync(await exportDocxBytes({ type: 'doc', content: [
    { type: 'blockquote', content: [code] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [code] }] },
    { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [code] }, { type: 'tableCell' }] }] },
  ] }));
  const xml = strFromU8(files['word/document.xml']);
  for (const width of [577, 541, 284]) expect(xml).toContain(`wp:extent cx="${width * 9525}"`);
});
