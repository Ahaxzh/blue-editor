import { describe, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import {
  decodeRawHtmlB64,
  editorJsonToMarkdown,
  encodeRawHtml,
  markdownToCleanHtml,
  markdownToEditorHtml,
  renderRawHtmlPreview,
} from '../markdown';

function parseFragment(html: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content;
}

describe('base64 原始 HTML 编解码', () => {
  it('保留中文、换行和引号尖括号', () => {
    const raw = '<details open><summary>标题\n"引号"</summary>\n内容 & <em>斜体</em></details>';
    expect(decodeRawHtmlB64(encodeRawHtml(raw))).toBe(raw);
  });

  it('非法 base64 返回空串', () => {
    expect(decodeRawHtmlB64('不是base64!')).toBe('');
  });
});

describe('markdownToEditorHtml', () => {
  it('转换常见语法为 TipTap 语义节点', () => {
    const markdown = [
      '# 标题',
      '',
      '**粗体** *斜体* ~~删除线~~',
      '',
      '> 普通引用',
      '',
      '> [!NOTE]',
      '> 提示内容',
      '',
      '- 项目一',
      '  - 嵌套项',
      '',
      '1. 第一',
      '2. 第二',
      '',
      '- [ ] 待办',
      '- [x] 完成',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '```ts',
      'const count = 1;',
      '```',
      '',
      '行内 $x^2$ 与块级公式：',
      '',
      '$$',
      'a+b',
      '$$',
      '',
      '![图片](https://example.com/a.png)',
      '',
      '[链接](https://example.com)',
    ].join('\n');

    const root = parseFragment(markdownToEditorHtml(markdown));

    expect(root.querySelector('h1')?.textContent).toBe('标题');
    expect(root.querySelector('strong')?.textContent).toBe('粗体');
    expect(root.querySelector('em')?.textContent).toBe('斜体');
    expect(root.querySelector('s')?.textContent).toBe('删除线');
    expect(root.querySelector('blockquote')?.textContent).toContain('普通引用');

    const callout = root.querySelector('div[data-type="callout"]');
    expect(callout?.getAttribute('data-kind')).toBe('note');
    expect(callout?.textContent).toContain('提示内容');

    expect(root.querySelector('ul li ul li')?.textContent).toBe('嵌套项');
    expect(root.querySelectorAll('ol > li')).toHaveLength(2);

    const taskList = root.querySelector('ul[data-type="taskList"]');
    expect(taskList).not.toBeNull();
    expect(taskList?.querySelectorAll('li[data-type="taskItem"]')).toHaveLength(2);
    expect(taskList?.querySelector('li[data-checked="true"]')?.textContent).toBe('完成');
    expect(taskList?.querySelector('li[data-checked="false"]')?.textContent).toBe('待办');

    expect(root.querySelectorAll('table th')).toHaveLength(2);
    expect(root.querySelector('table td')?.textContent).toBe('1');
    expect(root.querySelector('pre code')?.textContent).toContain('const count = 1;');

    expect(root.querySelector('span[data-type="math-inline"]')?.getAttribute('data-latex')).toBe('x^2');
    expect(root.querySelector('div[data-type="math-block"]')?.getAttribute('data-latex')).toBe('a+b');
    expect(root.querySelector('img')?.getAttribute('src')).toBe('https://example.com/a.png');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
  });

  it('代码块和行内代码里的美元符号不会识别成公式', () => {
    const markdown = [
      '```js',
      'const price = $5; // <tag> & "quote"',
      '```',
      '',
      '`a $b$ c`',
    ].join('\n');

    const root = parseFragment(markdownToEditorHtml(markdown));
    expect(root.querySelector('pre code')?.textContent).toContain('const price = $5; // <tag> & "quote"');
    expect(root.textContent).toContain('a $b$ c');
    expect(root.querySelector('[data-type="math-inline"]')).toBeNull();
    expect(root.querySelector('[data-type="math-block"]')).toBeNull();
  });

  it.each([
    ['价格 $5，执行 `$HOME`', 'code', '$HOME'],
    ['价格 $5，执行 ``a`$HOME``', 'code', 'a`$HOME'],
    ['价格 $5 和 [链接](docs/$x$.md)', 'a', '链接'],
    ['价格 $5 和 [链接](a.md "$标题$")', 'a', '链接'],
    ['价格 $5 和 <https://example.org/$x$.md>', 'a', 'https://example.org/$x$.md'],
    ['价格 $5 和 ![图片](images/$x$.png)', 'img', ''],
    ['价格 $5，执行 `echo`，再看 $a+b$', 'code', 'echo'],
  ])('价格不能越过代码、链接或图片与其他美元符号配对 %s', (source, tag, text) => {
    const root = parseFragment(markdownToEditorHtml(source));
    expect(root.textContent).toContain('价格 $5');
    expect(root.querySelector(tag)?.textContent).toBe(text);
    if (tag === 'img') expect(root.querySelector('img')?.getAttribute('src')).toBe('images/$x$.png');
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex')))
      .toEqual(source.includes('$a+b$') ? ['a+b'] : []);
  });

  it('链接内的价格不与地址配对，普通方括号不影响公式', () => {
    const root = parseFragment(markdownToEditorHtml('[$5](docs/$x$.md) 和 $a[0]+b$'));
    expect(root.querySelector('a')?.textContent).toBe('$5');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('docs/$x$.md');
    expect(root.querySelector('[data-latex]')?.getAttribute('data-latex')).toBe('a[0]+b');
  });

  it('HTML 块里的多行美元符号、图片地址和说明都按原文保留', () => {
    const raw = '<div>\n$$\n价格 $x$\n$$\n</div>';
    const markdown = `${raw}\n\n![价格 $a_b$](img/$x$.png)\n\n[链接](docs/$x$.md)\n\n$z_1 < z_2$`;
    const root = parseFragment(markdownToEditorHtml(markdown));
    expect(decodeRawHtmlB64(root.querySelector('[data-raw-b64]')!.getAttribute('data-raw-b64')!).trimEnd()).toBe(raw);
    expect(root.querySelector('img')?.alt).toBe('价格 $a_b$');
    expect(root.querySelector('img')?.getAttribute('src')).toBe('img/$x$.png');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('docs/$x$.md');
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual(['z_1 < z_2']);
  });

  it('行内原始 HTML 被转义，空串保持为空', () => {
    expect(markdownToEditorHtml('')).toBe('');

    const root = parseFragment(markdownToEditorHtml('文本 <span onclick="alert(1)">原始</span>'));
    expect(root.querySelector('span')).toBeNull();
    expect(root.textContent).toContain('<span onclick="alert(1)">原始</span>');
  });
});

describe('editorJsonToMarkdown', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '小节' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '中文 ' },
          { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' 与 ' },
          {
            type: 'text',
            text: '文档',
            marks: [{ type: 'link', attrs: { href: 'https://example.com/guide' } }],
          },
        ],
      },
      {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: true },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '已完成' }] }],
          },
        ],
      },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '名称' }] }] },
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '值' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] },
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '1' }] }] },
            ],
          },
        ],
      },
      { type: 'mathBlock', attrs: { latex: 'x=1' } },
    ],
  };

  it('序列化 ProseMirror JSON 为 Markdown 并可再次解析', () => {
    const markdown = editorJsonToMarkdown(doc);

    expect(markdown).toBe(
      [
        '## 小节',
        '',
        '中文 **加粗** 与 [文档](https://example.com/guide)',
        '',
        '- [x] 已完成',
        '',
        '| 名称 | 值 |',
        '| --- | --- |',
        '| A | 1 |',
        '',
        '$$',
        'x=1',
        '$$',
        '',
      ].join('\n')
    );

    const root = parseFragment(markdownToCleanHtml(markdown));
    expect(root.querySelector('h2')?.textContent).toBe('小节');
    expect(root.querySelector('strong')?.textContent).toBe('加粗');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com/guide');
    expect(root.querySelector('table')?.textContent).toContain('名称');
  });

  it('换行后的行首和相邻的格式符号单独判断，普通变量和乘法保持原样', () => {
    const saved = editorJsonToMarkdown({ content: [{ type: 'paragraph', content: [
      { type: 'text', text: '*' },
      { type: 'text', text: '粗体', marks: [{ type: 'bold' }] },
      { type: 'text', text: '，foo_bar_baz 和 2 * 3' },
      { type: 'hardBreak' },
      { type: 'text', text: '# 正文，_foo_bar_，C:\\work\\doc' },
    ] }] });
    expect(saved).toBe('\\***粗体**，foo_bar_baz 和 2 * 3  \n\\# 正文，\\_foo_bar\\_，C:\\work\\doc\n');
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('strong')?.textContent).toBe('粗体');
    expect(root.querySelector('h1,em')).toBeNull();
  });

  it('旧节点的数字和布尔属性仍能按原值写出', () => {
    const saved = editorJsonToMarkdown({ content: [
      { type: 'image', attrs: { alt: 0, src: false, title: true } },
      { type: 'image', attrs: { alt: false, src: 123, title: 0 } },
      { type: 'paragraph', content: [
        { type: 'text', text: '链接', marks: [{ type: 'link', attrs: { href: 0, title: false } }] },
      ] },
    ] });
    expect(saved).toBe('![0](false "true")\n\n![false](123 "0")\n\n[链接](0 "false")\n');
  });

  it('带空格和括号的原始链接及图片地址都能重新解析', () => {
    const saved = editorJsonToMarkdown({ content: [
      { type: 'paragraph', content: [{ type: 'text', text: '文档', marks: [{ type: 'link', attrs: { href: 'docs/a b(.md' } }] }] },
      { type: 'image', attrs: { alt: '图', src: 'img/a b).png' } },
    ] });
    expect(saved).toBe('[文档](<docs/a b(.md>)\n\n![图](<img/a b).png>)\n');
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('a')!.getAttribute('href')).toBe('docs/a b(.md');
    expect(root.querySelector('img')!.getAttribute('src')).toBe('img/a b).png');
  });

  it('任务前缀后保留数字和井号', () => {
    const saved = editorJsonToMarkdown({ content: [{ type: 'taskList', content: ['1. 测试', '# 文档'].map(text => ({
      type: 'taskItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    })) }] });
    expect(saved).toBe('- [ ] 1. 测试\n- [ ] # 文档\n');
    const root = parseFragment(markdownToEditorHtml(saved));
    expect([...root.querySelectorAll('li')].map(item => item.textContent)).toEqual(['1. 测试', '# 文档']);
  });

  it('空文档返回空串，图片宽度属性不影响 Markdown 输出', () => {
    expect(editorJsonToMarkdown({ type: 'doc', content: [] })).toBe('');
    expect(
      editorJsonToMarkdown({
        type: 'doc',
        content: [
          {
            type: 'image',
            attrs: { src: 'https://example.com/p.png', alt: '图', width: 320 },
          },
        ],
      })
    ).toBe('![图](https://example.com/p.png)\n');
  });
});

describe('markdownToCleanHtml 与原始 HTML 预览', () => {
  it('仅按需渲染行内与块级公式，保留代码里的美元符号', () => {
    const md = '行内 $x$ 和 `$y$`\n\n$$a^2$$\n\n$$\nb^2\n$$\n\n```\n$z$\n```';
    expect(markdownToCleanHtml(md)).not.toContain('katex');
    const root = parseFragment(markdownToCleanHtml(md, { renderMath: true }));
    expect(root.querySelectorAll('.katex')).toHaveLength(3);
    expect(root.querySelectorAll('.katex-display')).toHaveLength(2);
    expect(root.querySelector('code')?.textContent).toBe('$y$');
    expect(root.querySelector('pre')?.textContent).toContain('$z$');
  });
  it('details 内的 Markdown 正文会渲染且整体经过消毒', () => {
    const root = parseFragment(
      markdownToCleanHtml('<details open><summary>标题</summary>\n\n**加粗正文**\n</details>')
    );
    const details = root.querySelector('details');
    expect(details?.hasAttribute('open')).toBe(true);
    expect(details?.querySelector('summary')?.textContent).toBe('标题');
    expect(details?.querySelector('strong')?.textContent).toBe('加粗正文');
  });

  it('原始 HTML 预览拦截危险属性', () => {
    const html = renderRawHtmlPreview(
      '<details><summary>标题</summary>\n\n![图](x.png "onerror=alert(1)")\n</details>'
    );
    expect(html).toContain('raw-details-body');
    expect(html).toContain('<img');
  });

  it('支持图片地址解析回调，空串保持为空', () => {
    expect(markdownToCleanHtml('')).toBe('');
    const html = markdownToCleanHtml('<img src="images/a.png" alt="图">', {
      resolveImgSrc: (src) => `asset:///docs/${src}`,
    });
    expect(html).toContain('src="asset:///docs/images/a.png"');
  });
});
