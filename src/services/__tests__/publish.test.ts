import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';

vi.mock('../bridge', () => ({
  resolveLocalFilePath: vi.fn((src: string) => (src === './local.png' ? '/docs/local.png' : null)),
  bridge: { readImageBase64: vi.fn() },
}));

import { bridge } from '../bridge';
import { unzipSync, strFromU8 } from 'fflate';
import {
  buildPlatformHtml,
  buildPrintHtml,
  buildStandaloneHtml,
  exportDocxBytes,
  renderQuoteCard,
} from '../publish';

describe('buildPlatformHtml', () => {
  it('公众号外链转脚注、本地图片移除并注入内联样式', () => {
    const markdown = [
      '# 标题',
      '',
      '正文 [文档](https://example.com) 与 [相对](/docs/guide)。',
      '',
      '![本地](./local.png)，![网络](https://example.com/p.png)',
      '',
      '```js',
      'const a = 1;',
      '  indented',
      '```',
    ].join('\n');

    const result = buildPlatformHtml(markdown, 'wechat', 'blue');

    expect(result.localImgCount).toBe(1);
    expect(result.refCount).toBe(1);
    expect(result.html).toContain('[本地图片，请在后台重新上传]');
    expect(result.html).not.toContain('href="https://example.com"');
    expect(result.html).toContain('[1]');
    expect(result.html).toContain('参考资料');
    expect(result.html).toContain('https://example.com');
    expect(result.html).toContain('font-size: 22px');
    expect(result.html).toContain('rgb(29, 78, 216)');
    expect(result.html).toContain('const a = 1;<br> &nbsp;indented');
    expect(result.html).toContain('<section style="font-family:');
    expect(result.html).not.toContain('class=');
    expect(result.plain).toContain('正文 文档[1] 与 相对。');
  });

  it('知乎与掘金保留原链接且不加公众号主题色', () => {
    const markdown = '# 标题\n\n[文档](https://example.com)';
    for (const platform of ['zhihu', 'juejin'] as const) {
      const result = buildPlatformHtml(markdown, platform, 'simple');
      expect(result.refCount).toBe(0);
      expect(result.html).toContain('href="https://example.com"');
      expect(result.html).not.toContain('参考资料');
      expect(result.html).not.toContain('#1d4ed8');
      expect(result.html).toContain('font-size: 22px');
    }
  });

  it.each(['blue', 'simple', 'tech'] as const)('%s：宽表格和代码块独立滚动，行内代码折行', (theme) => {
    const hash = 'b8539569580771456407a464948cd49685ec75f9cb65b8ed46d4454880e85733';
    const md = [
      '| 层 | 路径 | 说明 |\n| --- | --- | --- |\n| 后端组件 | `yjs-parent/yjs-vue` | 同步文档 |',
      `- SHA：\`${hash}\``,
      '```\n' + hash + '\n```',
      '![网络](https://example.com/p.png)',
    ].join('\n\n');
    for (const platform of ['wechat', 'zhihu', 'juejin'] as const) {
      const host = document.createElement('div');
      host.innerHTML = buildPlatformHtml(md, platform, theme).html;
      const table = host.querySelector('section > section > table')!;
      expect(table.parentElement!.style.overflowX).toBe('auto');
      expect(table.parentElement!.style.maxWidth).toBe('100%');
      expect(table.querySelectorAll('th')).toHaveLength(3);
      expect(table.querySelector('td')!.style.minWidth).toBe('8em');
      const inline = host.querySelector('li code') as HTMLElement;
      expect(inline.style.overflowWrap).toBe('anywhere');
      expect(inline.style.whiteSpace).toBe('normal');
      const pre = host.querySelector('pre')!;
      expect(pre.style.overflowX).toBe('auto');
      expect(pre.style.maxWidth).toBe('100%');
      expect(pre.style.boxSizing).toBe('border-box');
      const block = pre.querySelector('code')!;
      expect(block.style.whiteSpace).toBe('pre');
      expect(block.style.wordBreak).toBe('normal');
      expect(block.style.overflowWrap).toBe('normal');
      expect(host.querySelector('img')!.style.maxWidth).toBe('100%');
      expect(host.querySelector('img')!.style.height).toBe('auto');
    }
  });

  it('空文档只有容器和默认主题样式', () => {
    const result = buildPlatformHtml('', 'zhihu', 'tech');
    expect(result.refCount).toBe(0);
    expect(result.localImgCount).toBe(0);
    expect(result.plain).toBe('');
    expect(result.html).toContain('<section style="font-family:');
    expect(result.html).not.toContain('参考资料');
  });
});

describe('buildStandaloneHtml', () => {
  beforeEach(() => {
    vi.mocked(bridge.readImageBase64).mockReset();
  });

  it('内嵌本地图片并转义标题', async () => {
    vi.mocked(bridge.readImageBase64).mockResolvedValue({ mime: 'image/png', base64: 'AAAA' });
    const html = await buildStandaloneHtml(
      '<测试> & "标题"',
      '![本地](./local.png)',
      '/docs/article.md'
    );

    expect(html).toContain('<title>&lt;测试&gt; &amp; &quot;标题&quot;</title>');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('max-width: 780px');
  });

  it('图片读取失败时保留原引用', async () => {
    vi.mocked(bridge.readImageBase64).mockRejectedValue(new Error('读取失败'));
    const html = await buildStandaloneHtml('标题', '![本地](./local.png)', '/docs/article.md');
    expect(html).toContain('src="./local.png"');
  });
});

it('单文件表格独立滚动，公式按需加载', async () => {
  const html = await buildStandaloneHtml('', '| A | B |\n|---|---|\n| 1 | 2 |', null);
  expect(html).toContain('name="viewport"');
  expect(html).toContain('class="table-scroll"');
  expect(html).toContain('code { overflow-wrap: anywhere');
  expect(html).not.toContain('katex');
  expect(await buildStandaloneHtml('', '$x$', null)).toContain('class="katex"');
});

it('打印保留正文和源码公式，移除 HTML 编辑控件', async () => {
  const el = document.createElement('div');
  el.innerHTML = '<button class="raw-html-edit-btn">HTML</button><textarea class="raw-html-editor"></textarea><p>正文</p>';
  const html = await buildPrintHtml('', '', null, el);
  expect(html).toContain('正文');
  expect(html).not.toContain('raw-html-edit');
  expect(html).toContain('table-layout: auto');
  expect(html).toContain('th, td { overflow-wrap: anywhere');
  expect(await buildPrintHtml('', '$x$', null)).toContain('class="katex"');
});

describe('renderQuoteCard', () => {
  it('长哈希拆行并缩字，超长正文和署名省略且不撞日期', () => {
    const draws: { text: string; x: number; y: number; width: number; size: number }[] = [];
    const ctx = new Proxy({
      font: '',
      measureText(text: string) { return { width: text.length * Number(this.font.match(/(\d+)px/)![1]) }; },
      fillText(text: string, x: number, y: number) {
        draws.push({ text, x, y, ...this.measureText(text), size: Number(this.font.match(/(\d+)px/)![1]) });
      },
    }, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {}) });
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    expect(renderQuoteCard(canvas, 'a'.repeat(180), '作者', 'porcelain').truncated).toBe(false);
    const body = draws.filter(d => d.text.startsWith('a'));
    expect(body.map(d => d.text).join('')).toBe('a'.repeat(180));
    expect(body.every(d => d.width <= 612 && d.size < 48 && d.y < 960)).toBe(true);
    draws.length = 0;
    expect(renderQuoteCard(canvas, 'a'.repeat(1000), '名'.repeat(100), 'porcelain').truncated).toBe(true);
    expect(draws.filter(d => d.text.endsWith('…'))).toHaveLength(2);
    const author = draws.find(d => d.text.startsWith('名'))!;
    expect(author.x + author.width).toBeLessThan(draws.find(d => d.y === author.y && d !== author)!.x);
  });
  it('无 2d 上下文时直接返回', () => {
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(null);
    expect(() => renderQuoteCard(canvas, '金句', '作者', 'porcelain')).not.toThrow();
  });
});

describe('exportDocxBytes', () => {
  it('实时 Markdown 保留多段列表、子列表、图片与缺图提示', async () => {
    vi.mocked(bridge.readImageBase64).mockResolvedValue({ mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' });
    const md = '- 最新正文\n\n  第二段\n\n  - 子列表\n\n![图](./local.png) ![缺图](missing.png)';
    const files = unzipSync(await exportDocxBytes(md, '/docs/a.md'));
    const xml = strFromU8(files['word/document.xml']);
    for (const text of ['最新正文', '第二段', '子列表', 'w:left="720"', '[图片未找到: 缺图]', '<w:drawing>']) expect(xml).toContain(text);
    expect(Object.keys(files).some(name => name.endsWith('.png'))).toBe(true);
  });
  it('从 ProseMirror JSON 生成 DOCX 二进制', async () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '文档标题' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '正文' },
            { type: 'text', text: '需要换行', marks: [{ type: 'hardBreak' }] },
          ],
        },
      ],
    };

    const bytes = await exportDocxBytes(doc);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
  });
});
