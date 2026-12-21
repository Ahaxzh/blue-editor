import { createBlueEditor } from '../../editor/createEditor';
import { describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import {
  decodeRawHtmlB64,
  editorJsonToMarkdown,
  encodeRawHtml,
  markdownToCleanHtml,
  markdownToEditorHtml,
  renderRawHtmlPreview,
  renderSplitPreview,
  serializeWithLines,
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

describe('Issue #12 括号公式', () => {
  function createMathEditor() {
    const div = () => document.createElement('div');
    return createBlueEditor({
      element: div(), scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
      getDocPath: () => null, isTypewriter: () => false, isFocusMode: () => false, getSoftLineBreaks: () => true,
      onChange: vi.fn(), onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast: vi.fn(),
    });
  }

  it('未闭合方括号遇到单行公式就停止查找结束符', () => {
    const root = parseFragment(markdownToEditorHtml('\\[\n正文\n\n\\[x\\]\n\n后文\n\\]'));
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual(['x']);
    expect(root.textContent).toContain('正文');
    expect(root.textContent).toContain('后文');
  });

  it('多行不等式按完整公式解析并渲染', () => {
    const latex = '0\n<x\n<1';
    const md = `\\[\n${latex}\n\\]`;
    expect(parseFragment(markdownToEditorHtml(md)).querySelector('[data-latex]')?.getAttribute('data-latex')).toBe(latex);
    const rendered = parseFragment(markdownToCleanHtml(md, { renderMath: true }));
    expect(rendered.querySelector('.katex-display annotation')?.textContent).toBe(latex);
  });

  it('原文加载、点击修改块级和行内公式，两轮保存重开保留原界定符', () => {
    const source = String.raw`建议将动作分解为两层策略。

\[
e\sim\pi_\theta(e\mid s)
\]

选择化学键操作。

\[
R\sim\pi_\phi(R\mid s,e)
\]`;
    const popup = document.createElement('div');
    popup.innerHTML = '<div id="math-popover"><span id="math-pop-title"></span><textarea id="math-input"></textarea><div id="math-preview"></div><button id="math-save"></button><button id="math-cancel"></button></div>';
    document.body.append(popup);
    const host = createMathEditor();
    try {
      host.setMarkdown(source);
      expect(host.getMarkdown().trim()).toBe(source);
      const dom = host.editor.view.dom;
      expect(dom.querySelectorAll('.math-block .katex')).toHaveLength(2);
      const edit = (selector: string, value: string) => {
        dom.querySelector<HTMLElement>(selector)!.click();
        popup.querySelector('textarea')!.value = value;
        popup.querySelector<HTMLButtonElement>('#math-save')!.click();
        expect(dom.querySelector(`${selector} annotation`)?.textContent).toBe(value);
      };
      edit('.math-block', 'f(x)');
      const changed = source.replace(String.raw`e\sim\pi_\theta(e\mid s)`, 'f(x)');
      expect(host.getMarkdown().trim()).toBe(changed);
      host.setMarkdown(changed + '\n\n行内 \\(x\\) 和 $y$');
      edit('.math-inline', 'x^2');
      for (let i = 0; i < 2; i++) {
        const saved = host.getMarkdown();
        expect(saved.trim()).toBe(changed + '\n\n行内 \\(x^2\\) 和 $y$');
        host.setMarkdown(saved);
        expect(dom.querySelectorAll('.katex')).toHaveLength(4);
      }
    } finally {
      host.destroy();
      popup.remove();
    }
  });

  it('引用、列表、单行内嵌结束符、行内命令、转义、链接和图片描述', () => {
    const root = parseFragment(markdownToEditorHtml(String.raw`> \[
> a+b
> \]

- 文本
  \[
  a-b
  \]

   \[ x + y \]

\(\left(f(x)\right) < b > c \\) + d\) [\(x\)](url) ![\(y\) $z$](a.png)`));
    expect(root.querySelector('blockquote [data-delim="bracket"]')?.getAttribute('data-latex')).toBe('a+b');
    expect(root.querySelector('li [data-delim="bracket"]')?.getAttribute('data-latex')).toBe('a-b');
    expect(root.querySelector('a [data-delim="paren"]')?.getAttribute('data-latex')).toBe('x');
    expect(root.querySelector('img')?.alt).toBe(String.raw`\(y\) $z$`);
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual([
      'a+b', 'a-b', 'x + y', String.raw`\left(f(x)\right) < b > c \\) + d`, 'x',
    ]);
  });

  it('同一行的多对方括号保留中间链接，内部多余界定符不构成公式', () => {
    const root = parseFragment(markdownToEditorHtml(String.raw`\[a\] [正文](url) \[b\]

\[ x\] + y \]

\[a\[b\]`));
    expect(root.querySelector('[data-latex]')).toBeNull();
    expect(root.querySelector('a[href="url"]')?.textContent).toBe('正文');
  });

  it.each(['```js\n\\]\n```', '~~~\n\\]\n~~~', '<div>\n\\]\n</div>', '<!--\n\\]\n-->'])('未闭合公式不跨越 %s', block => {
    const root = parseFragment(markdownToEditorHtml(`\\[\n正文\n\n# 标题\n\n${block}`));
    expect(root.querySelector('[data-latex]')).toBeNull();
    expect(root.querySelector('h1')?.textContent).toBe('标题');
    expect(root.textContent).toContain('正文');
    if (!block.startsWith('<')) expect(root.querySelector('pre code')?.textContent?.trim()).toBe('\\]');
  });

  it('旧段落续行保留字面方括号，独立单行和紧接正文的多行公式仍可识别', () => {
    const root = parseFragment(markdownToEditorHtml(String.raw`第一行
\[foo\]

\[x\]

正文
\[
a < b \\
c < d
\]`));
    expect(root.querySelector('p')?.textContent).toContain('[foo]');
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual(['x', 'a < b \\\\\nc < d']);
  });

  it.each([
    ['a\\)+b', '$a\\)+b$'], [String.raw`\verb|\)|+b`, String.raw`$\verb|\)|+b$`],
    ['a\r\n+b', '\\(a +b\\)'], [String.raw`a\\)+b`, String.raw`\(a\\)+b\)`],
    [String.raw`a\$+\)`, String.raw`$a\$+\)$`],
  ])('行内公式编辑后保存重开不截断 %s', (latex, expected) => {
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'mathInline', attrs: { delim: 'paren', latex } },
    ] }] });
    expect(saved.trim()).toBe(expected);
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('[data-latex]')?.getAttribute('data-latex')).toBe(latex.replace('\r\n', ' '));
  });

  it.each([
    ['a% comment\n+b', 'a +b'], ['50\\%\n+1', '50\\% +1'], ['a\\\\% comment\r\n+b', 'a\\\\ +b'],
  ])('行内公式合并换行时只删除未转义的注释 %s', (latex, expected) => {
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'mathInline', attrs: { delim: 'paren', latex } },
    ] }] });
    expect(parseFragment(markdownToEditorHtml(saved)).querySelector('[data-latex]')?.getAttribute('data-latex')).toBe(expected);
  });

  it('两种行内界定符都冲突时保留字面源码', () => {
    const latex = String.raw`a\)+$x$+[b](url)`;
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'mathInline', attrs: { delim: 'paren', latex } },
    ] }] });
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('a, [data-latex]')).toBeNull();
    expect(root.querySelector('p')?.textContent).toBe(latex);
  });

  it('双美元冲突时改用方括号', () => {
    const latex = 'a\n$$\nb';
    expect(editorJsonToMarkdown({ type: 'doc', content: [{ type: 'mathBlock', attrs: { latex } }] }).trim())
      .toBe(`\\[\n${latex}\n\\]`);
  });

  it('两种结束符同时冲突时连续保存重开两次都保留正文和下一条公式', () => {
    const host = createMathEditor();
    try {
      host.editor.commands.setContent({ type: 'doc', content: [
        { type: 'mathBlock', attrs: { delim: 'bracket', latex: 'a\n\\]\n$$\nb' } },
        { type: 'paragraph', content: [{ type: 'text', text: '后续正文' }] },
        { type: 'mathBlock', attrs: { latex: 'z' } },
      ] });
      for (let i = 0; i < 2; i++) {
        host.setMarkdown(host.getMarkdown());
        expect(host.editor.getJSON().content?.slice(0, 3)).toMatchObject([
          { type: 'mathBlock', attrs: { latex: 'a\n\\]\n    $$\nb' } },
          { type: 'paragraph', content: [{ text: '后续正文' }] },
          { type: 'mathBlock', attrs: { latex: 'z' } },
        ]);
      }
    } finally {
      host.destroy();
    }
  });

  it('块公式内部单独一行结束符改用双美元，重开保留全文', () => {
    const latex = 'a\n  \\]  \nb';
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'mathBlock', attrs: { delim: 'bracket', latex } }] });
    expect(saved.trim()).toBe(`$$\n${latex}\n$$`);
    expect(parseFragment(markdownToEditorHtml(saved)).querySelector('[data-latex]')?.getAttribute('data-latex')).toBe(latex);
  });

  it('代码、HTML、链接地址、双反斜杠、空公式和未闭合公式不吞正文', () => {
    const root = parseFragment(markdownToEditorHtml([
      '```\n\\[x\\] \\(x\\)\n```', '`\\[x\\] \\(x\\)`', '<div>\\(x\\)</div>',
      String.raw`\\(x\)`, String.raw`[\(a](url\))`, String.raw`[文字](a\(x\))`,
      String.raw`\(  \)`, String.raw`\[ \]`, '    \\[x\\]', '\\(跨行\n正文\\)', '\\[\n仍是正文', '# 标题',
    ].join('\n\n')));
    expect(root.querySelector('[data-latex]')).toBeNull();
    expect(root.textContent).toContain('仍是正文');
    expect(root.querySelector('h1')?.textContent).toBe('标题');
    expect(root.querySelectorAll('code')).toHaveLength(3);
  });

  it('未闭合的起始符不抢走后续公式的结束符', () => {
    const root = parseFragment(markdownToEditorHtml(String.raw`\(未闭合 \(x\)

\[
正文

\[
y
\]`));
    expect(root.textContent).toContain('正文');
    expect([...root.querySelectorAll('[data-latex]')].map(el => el.getAttribute('data-latex'))).toEqual(['x', 'y']);
  });

  it('普通段落的字面反斜杠和续行方括号不会变成块公式', () => {
    const lines = [String.raw`\[foo\]`, '[文本](地址) [尾]', String.raw`\[`, '正文', String.raw`\]`];
    const content = lines.flatMap((text, i) => [
      ...(i ? [{ type: 'hardBreak', attrs: { soft: true } }] : []), { type: 'text', text },
    ]);
    const saved = editorJsonToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content }] });
    const root = parseFragment(markdownToEditorHtml(saved));
    expect(root.querySelector('[data-latex]')).toBeNull();
    root.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
    expect(root.querySelector('p')?.textContent).toBe(lines.join('\n'));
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

describe('文档软换行', () => {
  const soft = { type: 'hardBreak', attrs: { soft: true } };
  const text = (text: string) => ({ type: 'text', text });
  it('只处理段内换行，旧调用保留原始 LF 和提示标签', () => {
    const md = '甲\n乙<br/>\n丙<br><br>丁  \n戊';
    expect(markdownToCleanHtml(md)).toBe('<p>甲\n乙<br>\n丙<br><br>丁<br>\n戊</p>\n');
    expect(markdownToCleanHtml('> [!TIP]\n> 正文')).toContain('[!TIP]\n正文');
    expect(markdownToCleanHtml(md, { softLineBreaks: true })).toContain('甲<br>乙<br>丙<br><br>丁<br>\n戊');
    expect(markdownToCleanHtml(md, { softLineBreaks: false })).toContain('甲 乙<br>丙<br><br>丁<br>\n戊');
    const html = parseFragment(markdownToEditorHtml(md));
    expect(html.querySelectorAll('br')).toHaveLength(5);
    expect(html.querySelectorAll('br[data-blue-soft="1"]')).toHaveLength(1);
  });

  it.each(['# 题', '- 项', '1. 项', '2) 项', '> 引', '--', '===', '```js', '  ~~~', '   ---', '   # 题', '  1. 项', ' > 引', '   - 项'])('续行 %s 不改变段落结构', line => {
    const doc = { content: [{ type: 'paragraph', content: [text('甲'), soft, text(line)] }] };
    const markdown = editorJsonToMarkdown(doc);
    expect(markdown).toContain('\\');
    expect(serializeWithLines(doc).markdown).toBe(markdown);
    const parsed = parseFragment(markdownToEditorHtml(markdown));
    expect(parsed.firstElementChild?.tagName).toBe('P');
    expect(parsed.childElementCount).toBe(1);
    expect(parsed.querySelector('p')?.textContent).toBe(`甲${line}`);
    expect(parsed.querySelectorAll('br[data-blue-soft]')).toHaveLength(1);
  });

  it('换行实体仅在行内生效，转义、代码、公式和地址仍保留原意', () => {
    const md = '甲<br>&#10;乙\\&#10; `&#10;` $&#10;$ [链接](https://a.cn/\\&#10;)\n\n```txt\n&#10;\n```';
    const rich = parseFragment(markdownToEditorHtml(md));
    expect(rich.querySelectorAll('br')).toHaveLength(2);
    expect(rich.querySelectorAll('br[data-blue-soft]')).toHaveLength(1);
    expect(rich.querySelector('p')?.textContent).toContain('甲乙&#10; &#10;');
    expect(rich.querySelector('[data-latex]')?.getAttribute('data-latex')).toBe('&#10;');
    expect(rich.querySelector('a')?.getAttribute('href')).toBe('https://a.cn/&#10;');
    expect(rich.querySelector('pre')?.textContent).toBe('&#10;\n');
  });

  it('跨行链接、粗体中的行首按实际包装符转义，尾空格和反斜线不生成硬换行', () => {
    for (const marks of [[{ type: 'bold' }], [{ type: 'link', attrs: { href: 'https://a.cn' } }]]) {
      const content = [text('甲  '), soft, text('1. 乙\\'), soft, text('# 题')].map(n => ({ ...n, marks }));
      const saved = editorJsonToMarkdown({ content: [{ type: 'paragraph', content }] });
      expect(saved).toContain('甲&#32;&#32;\n1\\. 乙\\\\\n\\# 题');
      expect(parseFragment(markdownToEditorHtml(saved)).querySelectorAll('br[data-blue-soft]')).toHaveLength(2);
    }
  });

  it('R2-H3 段首段尾、连续硬换行和单元格内分段用 BR，单元格软换行用实体', () => {
    const br = { type: 'hardBreak' };
    const p = { type: 'paragraph', content: [br, text('甲'), br, br, text('乙'), br] };
    expect(editorJsonToMarkdown({ content: [p] })).toBe('<br>甲<br><br>乙<br>\n');
    const cell = { type: 'tableCell', content: [
      { type: 'paragraph', content: [text('甲'), soft, text('乙'), br, text('丙')] },
      { type: 'paragraph', content: [text('丁')] },
    ] };
    const table = { type: 'table', content: [{ type: 'tableRow', content: [cell] }] };
    expect(editorJsonToMarkdown({ content: [table] })).toBe('| 甲&#10;乙<br>丙<br>丁 |\n| --- |\n');
  });

  it.each([['NOTE', '说明'], ['TIP', '提示'], ['WARNING', '注意'], ['IMPORTANT', '重点']])('识别嵌套 %s，保留正文换行，锚点仍指向原行', (kind, label) => {
    const md = `> [!${kind}]\n> 甲\n> 乙\n>\n> > [!TIP]  \n> > 内文\n\n末段`;
    const rich = parseFragment(markdownToEditorHtml(md));
    expect(rich.querySelectorAll('[data-type="callout"]')).toHaveLength(2);
    expect(rich.querySelector('p')?.innerHTML).toBe('甲<br data-blue-soft="1">乙');
    for (const on of [true, false]) {
      const { fragment, anchors } = renderSplitPreview(md, undefined, on);
      expect(anchors.map(a => a.line)).toEqual([0, 7]);
      expect(anchors[0].element).toBe(fragment.firstElementChild);
      expect(fragment.querySelector('.callout-head')?.textContent).toBe(label);
      expect(fragment.querySelectorAll('.callout-head')).toHaveLength(2);
      expect(fragment.querySelector('p')?.innerHTML).toBe(on ? '甲<br>乙' : '甲 乙');
      expect(fragment.querySelector('.callout-box .callout-box p')?.innerHTML).toBe('内文');
    }
  });

  it('折叠正文随偏好刷新，公式、图表和代码的源码不变', () => {
    const raw = '<details><summary>详情</summary>甲\n乙</details>';
    expect(renderRawHtmlPreview(raw, undefined, false)).toContain('甲 乙');
    expect(renderRawHtmlPreview(raw, undefined, true)).toContain('甲<br>乙');
    const md = '```mermaid\ngraph TD\nA-->B\n```\n\n$$\nx\n+y\n$$\n\n`甲` $x$';
    expect(markdownToCleanHtml(md, { renderMath: true, softLineBreaks: true })).toBe(markdownToCleanHtml(md, { renderMath: true, softLineBreaks: false }));
  });

  it('行内公式含 \\verb 内字面百分号与换行时不截断内容', () => {
    for (const delim of ['paren', 'dollar'] as const) {
      const attrs = delim === 'paren' ? { latex: '\\verb|50%|+x\n+1', delim: 'paren' } : { latex: '\\verb*+50%++x\n+1' };
      const saved = editorJsonToMarkdown({ content: [{ type: 'paragraph', content: [{ type: 'mathInline', attrs }] }] });
      const expectedLatex = delim === 'paren' ? '\\verb|50%|+x +1' : '\\verb*+50%++x +1';
      expect(saved).toBe(delim === 'paren' ? `\\(${expectedLatex}\\)\n` : `$${expectedLatex}$\n`);
      const parsed = parseFragment(markdownToEditorHtml(saved));
      const node = parsed.querySelector('[data-type="math-inline"]');
      expect(node?.getAttribute('data-latex')).toBe(expectedLatex);
    }
  });
});
