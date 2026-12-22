import { afterEach, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { loadEngine, renderDiagram } from '../../services/mermaid.worker';
import { cleanDiagram } from '../../services/mermaidSvg';
import { exportDocxBytes } from '../../services/publish';
import * as png from '../../services/mermaidPng';
import { closeHistory, undoDepth } from '@tiptap/pm/history';
import { createBlueEditor } from '../createEditor';
import { lowlight } from '../extensions';
import { insertMermaid, MERMAID_EXAMPLE } from '../mermaidInsert';
import * as markdownService from '../../services/markdown';
import * as engine from '../../services/mermaid';
import * as colors from '../../services/mermaidTheme';

const md = '```MeRmAiD\nflowchart LR\n A-->B\n```';
const frame = { svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>测试帧</text></svg>', width: 20, height: 10, diagramType: 'flowchart' };
let host: ReturnType<typeof createBlueEditor>;
function setup(text = md) {
  vi.useFakeTimers();
  let tab = '1';
  const onChange = vi.fn(), onToast = vi.fn();
  const render = vi.spyOn(engine, 'renderMermaid').mockResolvedValue({ ok: true, frame });
  const theme = { key: '浅色', variables: {} };
  vi.spyOn(colors, 'readDiagramTheme').mockReturnValue(theme);
  const subscribe = vi.spyOn(colors, 'subscribeDiagramTheme').mockReturnValue(vi.fn());
  const div = () => document.createElement('div');
  const element = document.body.appendChild(div());
  host = createBlueEditor({ element, scrollContainer: div(), slashMenuEl: div(), tableBarEl: div(), bubbleBarEl: div(),
    getDocPath: () => null, getTabId: () => tab, isTypewriter: () => false, isFocusMode: () => false,
    onChange, onSelectionChange: vi.fn(), onOpenCard: vi.fn(), onOpenLink: vi.fn(), onToast });
  host.setMarkdown(text);
  const { editor } = host;
  // jsdom 没有文字布局，记录 ProseMirror 的滚动请求，实际位置在浏览器里验证。
  const scrollToCaret = vi.fn(() => true);
  editor.view.setProps({ handleScrollToSelection: scrollToCaret });
  const dom = editor.view.dom;
  const pre = dom.querySelector('pre')!;
  const toggle = dom.querySelector<HTMLButtonElement>('.blue-diagram-toggle');
  return { dom, pre, toggle, editor, scrollToCaret, onChange, onToast, render, switchTab: () => { tab = '2'; },
    changeTheme: () => subscribe.mock.calls[0][0]({ key: '深色', variables: {} }) };
}
afterEach(() => {
  host?.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function selectText(text: string) {
  const { editor } = host;
  let from = -1;
  editor.state.doc.descendants((node, pos) => { if (node.text === text) from = pos; });
  expect(from).toBeGreaterThan(0);
  editor.commands.setTextSelection(from + text.length);
  return { from, to: from + text.length };
}

it.each(['空格', '非空格', '表头', '跨段复制', '图表标记', '纯文本反引号', '纯文本波浪线',
  'VS Code 空格', 'VS Code 非空格', 'VS Code 表头', 'span 空格'])(
  '%s 粘贴图表时保留选区和表格，保存重开不串行', kind => {
    const { dom, editor, onToast, onChange } = setup(kind === '跨段复制' ? `开头\n\n${md}\n\n结尾` : md);
    const data = new Map<string, string>();
    const clipboardData = {
      files: [], clearData: () => data.clear(), setData: (key: string, value: string) => data.set(key, value),
      getData: (key: string) => data.get(key) ?? '',
    };
    const dispatch = (type: string) => dom.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clipboardData }));
    if (kind.startsWith('VS Code')) {
      data.set('text/plain', MERMAID_EXAMPLE);
      data.set('vscode-editor-data', JSON.stringify({ mode: 'mermaid' }));
    } else if (kind === 'span 空格') {
      data.set('text/html', `<pre><span class="language-mermaid">${MERMAID_EXAMPLE}</span></pre>`);
    } else if (kind.startsWith('纯文本')) data.set('text/plain', kind.endsWith('波浪线') ? md.replaceAll('```', '~~~~') : md);
    else if (kind === '图表标记') data.set('text/html', '<div data-blue-diagram="mermaid">图表</div>');
    else {
      editor.commands.selectAll();
      dispatch('copy');
      expect(data.get('text/html')).toMatch(/language-mermaid/i);
      if (kind === '跨段复制') expect(data.get('text/html')).toMatch(/开头[\s\S]*结尾/);
    }
    const left = kind === '空格' || kind.endsWith(' 空格') ? '' : '前后';
    host.setMarkdown(`| 甲乙 | 丙 |\n| --- | --- |\n| ${left} | 末尾 |`);
    if (!left) {
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'tableCell' && !node.textContent) editor.commands.setTextSelection(pos + 2);
      });
    } else {
      const { from } = selectText(kind.endsWith('表头') ? '甲乙' : left);
      editor.commands.setTextSelection(kind === '跨段复制' ? { from, to: from + 1 } : from + 1);
    }
    const { doc, selection } = editor.state;
    onChange.mockClear();
    expect(dispatch('paste')).toBe(false);
    expect(onToast).toHaveBeenCalledExactlyOnceWith('请把光标移到正文再粘贴图表');
    expect(onChange).not.toHaveBeenCalled();
    expect(editor.state.selection.eq(selection)).toBe(true);
    expect(editor.state.doc).toBe(doc);
    const saved = host.getMarkdown();
    host.setMarkdown(saved);
    expect(editor.state.doc.eq(doc)).toBe(true);
    expect([...dom.querySelectorAll('tr')].map(row => [...row.cells].map(cell => cell.textContent))).toEqual([['甲乙', '丙'], [left, '末尾']]);
    if (kind === 'VS Code 空格' || kind === 'span 空格') {
      host.setMarkdown('');
      expect(dispatch('paste')).toBe(false);
      expect(editor.state.doc.firstChild?.type.name).toBe('codeBlock');
      expect(editor.state.doc.firstChild?.attrs.language).toBe('mermaid');
      expect(editor.state.doc.firstChild?.textContent).toBe(MERMAID_EXAMPLE);
      expect(onToast).toHaveBeenCalledTimes(1);
    }
  });

it.each(['甲乙', '前后'])('直接向 %s 写入图表的事务也会被拒绝', text => {
  const { editor, onChange, onToast } = setup('| 甲乙 | 丙 |\n| --- | --- |\n| 前后 | 末尾 |');
  const { from } = selectText(text);
  editor.commands.setTextSelection(from + 1);
  const { doc, selection, schema, tr } = editor.state;
  const diagram = schema.nodes.codeBlock.create({ language: 'MeRmAiD' }, schema.text(MERMAID_EXAMPLE));
  editor.view.dispatch(tr.replaceSelectionWith(diagram));
  expect(editor.state.doc).toBe(doc);
  expect(editor.state.selection.eq(selection)).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
  expect(onToast).toHaveBeenCalledExactlyOnceWith('请把光标移到正文再粘贴图表');
});

it('载入旧表格内的图表后可编辑、删除、撤销和恢复，但不能再插入相同图表', () => {
  vi.spyOn(markdownService, 'markdownToEditorHtml').mockReturnValueOnce(
    '<table><tbody><tr><td><pre><code class="language-mermaid">原图</code></pre></td></tr></tbody></table>');
  const { editor, onToast } = setup('旧文档');
  const { from } = selectText('原图');
  editor.view.dispatch(editor.state.tr.insertText('改', from));
  expect(editor.state.doc.textContent).toBe('改原图');
  const pos = from - 1;
  const diagram = editor.state.doc.nodeAt(pos)!;
  expect(diagram.type.name).toBe('codeBlock');
  editor.view.dispatch(closeHistory(editor.state.tr).delete(pos, pos + diagram.nodeSize));
  expect(editor.state.doc.textContent).toBe('');
  expect(editor.commands.undo()).toBe(true);
  expect(editor.state.doc.textContent).toBe('改原图');
  expect(editor.commands.redo()).toBe(true);
  expect(editor.state.doc.textContent).toBe('');
  editor.commands.undo();
  expect(onToast).not.toHaveBeenCalled();
  editor.view.dispatch(editor.state.tr.insert(pos, diagram));
  expect(editor.state.doc.textContent).toBe('改原图');
  expect(onToast).toHaveBeenCalledTimes(1);
});

it('单元格普通文字的物理换行保存为换行标签', () => {
  const { editor, dom } = setup('| 甲 | 乙 |\n| --- | --- |\n| 前后 | 末尾 |');
  const { from } = selectText('前后');
  editor.view.dispatch(editor.state.tr.insertText('\n', from + 1));
  const saved = host.getMarkdown();
  expect(saved).toContain('前<br>后');
  host.setMarkdown(saved);
  expect(dom.querySelectorAll('tr')).toHaveLength(2);
  expect([...dom.querySelectorAll('td')].map(cell => cell.textContent)).toEqual(['前后', '末尾']);
  expect(host.getMarkdown()).toBe(saved);
});

it.each(['甲', '前后'])('表格中的 %s 拒绝命令和斜杠插图，重开及 Word 保留原表和正文图', async text => {
  const { editor, dom } = setup('| 甲 | 乙 |\n| --- | --- |\n| 前后 | 末尾 |\n\n' + md);
  const failed = vi.fn();
  dom.addEventListener('blue-diagram-insert-failed', failed);
  const range = selectText(text);
  editor.commands.setTextSelection(range.from + 1);
  expect(insertMermaid(editor)).toBe(false);
  editor.commands.insertContent('/mermaid');
  const { selection, doc } = editor.state;
  expect(insertMermaid(editor, { from: selection.from - 8, to: selection.to })).toBe(false);
  expect(failed).toHaveBeenCalledTimes(2);
  expect(editor.state.selection.eq(selection)).toBe(true);
  expect(editor.state.doc).toBe(doc);
  const markdown = host.getMarkdown();
  expect(markdown).toContain('/mermaid');
  host.setMarkdown(markdown);
  expect(dom.querySelectorAll('tr')).toHaveLength(2);
  expect(dom.querySelectorAll('table pre')).toHaveLength(0);
  expect(dom.querySelectorAll('[data-blue-diagram]')).toHaveLength(1);
  expect(host.getMarkdown()).toBe(markdown);
  vi.useRealTimers();
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='), c => c.charCodeAt(0));
  vi.spyOn(png, 'diagramPng').mockResolvedValue({ bytes, width: 1, height: 1 });
  const xml = strFromU8(unzipSync(await exportDocxBytes(host.getMarkdown(), null))['word/document.xml']);
  expect(xml.match(/<w:tr>/g)).toHaveLength(2);
  expect(xml).toContain('/mermaid');
  expect(xml).toContain('w:drawing');
});

it.each(['```mermaid', '~~~MeRmAiD'])('表格中手写 %s 和语言下拉都不能建图', fence => {
  const { editor, dom } = setup('| 甲 | 乙 |\n| --- | --- |\n| 前后 | 末尾 |');
  selectText('前后');
  editor.commands.setTextSelection({ from: editor.state.selection.from - 2, to: editor.state.selection.from });
  editor.commands.insertContent(fence);
  const pos = editor.state.selection.from;
  editor.view.someProp('handleTextInput', fn => fn(editor.view, pos, pos, ' ', () => editor.state.tr));
  expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
  expect(editor.state.selection.$from.parent.textContent).toBe(fence);
  editor.commands.setCodeBlock({ language: 'js' });
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    dom.querySelector<HTMLButtonElement>('td .code-lang-btn').click();
    const opt = [...dom.querySelectorAll('.code-lang-opt')].find(el => el.textContent.includes('Mermaid'));
    opt.dispatchEvent(new MouseEvent('mousedown'));
    expect(editor.state.selection.$from.parent.attrs.language).toBe('js');
    expect(dom.querySelector('[data-blue-diagram]')).toBeNull();
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});

it.each([true, false])('整篇恢复及撤销重做只显示当前版本的图，初始有效 %s', async valid => {
  const real = await loadEngine();
  // 先等真实引擎加载插件并绘制完两版，再用虚拟时钟控制编辑器的防抖。
  const draw = async (source: string): Promise<engine.DiagramResult> => {
    const result = await renderDiagram(real, source, colors.paperDiagramTheme(), Date.now());
    if (result.ok === false) return result;
    const { svg, width, height, diagramType } = result.frame;
    return { ok: true, frame: { ...cleanDiagram(svg, width, height), diagramType } };
  };
  const broken = md.replace('A-->B', 'X[未核对');
  const goodResult = await draw('flowchart LR\n A-->B');
  const badResult = await draw('flowchart LR\n X[未核对');
  expect(badResult).toMatchObject({ ok: false, reason: 'syntax' });
  const { editor, dom, render } = setup('开始');
  render.mockImplementation(async source => source.includes('未核对') ? badResult : goodResult);
  const check = async (ok: boolean) => {
    await vi.advanceTimersByTimeAsync(300);
    expect(host.getMarkdown()).toContain(ok ? 'A-->B' : '未核对');
    expect(!!dom.querySelector('.blue-diagram svg')).toBe(ok);
    if (!ok) {
      expect(dom.querySelector('pre').hidden).toBe(false);
      if (badResult.ok === false) expect(dom.querySelector('.blue-diagram-status').textContent).toBe(badResult.message);
    }
  };
  host.setMarkdown(valid ? md : broken);
  await check(valid);
  host.replaceMarkdownUndoable(valid ? broken : md);
  await check(!valid);
  expect(editor.commands.undo()).toBe(true);
  await check(valid);
  expect(editor.commands.redo()).toBe(true);
  await check(!valid);
});

it('只认完整语言名，大小写均为纯文本', () => {
  for (const lang of ['mermaid', 'MeRmAiD', 'MERMAID']) {
    expect(engine.isMermaidLanguage(lang)).toBe(true);
    expect(lowlight.registered(lang)).toBe(true);
    expect(lowlight.highlight(lang, 'A{color:red}').children).toEqual([{ type: 'text', value: 'A{color:red}' }]);
  }
  for (const lang of ['mmd', 'mermaid2', 'mermaid-js', null]) expect(engine.isMermaidLanguage(lang)).toBe(false);
});
it('首块默认看图，点图编辑，完成时选中唯一的块，换肤不写入历史', async () => {
  const { editor, dom, pre, toggle, onChange, changeTheme, render } = setup();
  await vi.advanceTimersByTimeAsync(0);
  expect(pre.hidden).toBe(true);
  expect(dom.querySelector('[data-blue-diagram="mermaid"] > pre > code')).toBe(pre.firstChild);
  dom.querySelector<HTMLElement>('.blue-diagram')!.click();
  expect(pre.hidden).toBe(false);
  toggle.click();
  expect(pre.hidden).toBe(true);
  expect(editor.state.selection.from).toBe(0);
  expect(document.activeElement).toBe(toggle);
  changeTheme();
  await vi.advanceTimersByTimeAsync(0);
  expect(render.mock.calls.at(-1)[1].theme.key).toBe('深色');
  expect(dom.querySelector('.blue-diagram svg')).toBeTruthy();
  expect(host.getMarkdown()).not.toContain('测试帧');
  expect(undoDepth(editor.state)).toBe(0);
  expect(onChange).not.toHaveBeenCalled();
});
it.each(['点图', '编辑按钮'])('%s 和重复进入先聚焦，再把插入点放到可见的源码里', async entry => {
  const { editor, dom, pre, toggle, scrollToCaret } = setup('前言\n\n' + md);
  await vi.advanceTimersByTimeAsync(0);
  const code = pre.querySelector('code')!;
  const preview = dom.querySelector<HTMLElement>('.blue-diagram')!;
  const target = entry === '点图' ? preview : toggle;
  const focused: boolean[] = [];
  editor.on('transaction', ({ transaction }) => {
    if (transaction.selectionSet && !pre.hidden) focused.push(editor.view.hasFocus());
  });
  for (let i = 0; i < 2; i++) {
    expect(pre.hidden).toBe(true);
    target.focus();
    target.click();
    expect(pre.hidden).toBe(false);
    expect(document.activeElement).toBe(dom);
    expect(editor.view.hasFocus()).toBe(true);
    const sel = window.getSelection()!;
    expect(sel.rangeCount).toBe(1);
    expect(sel.isCollapsed).toBe(true);
    expect(code.contains(sel.anchorNode)).toBe(true);
    expect(code.contains(sel.focusNode)).toBe(true);
    expect(sel.anchorOffset).toBe(0);
    expect(scrollToCaret).toHaveBeenCalledTimes(i + 1);
    toggle.click();
  }
  expect(focused).toEqual([true, true]);
  expect(undoDepth(editor.state)).toBe(0);
});

it.each(['.blue-diagram', '.blue-diagram-toggle'])('通过 %s 切到第二张图，先折叠第一张的长源码再滚到光标', entry => {
  const long = md.replace(' A-->B', ' %% 注释\n'.repeat(38) + ' A-->B');
  const { dom, editor, scrollToCaret } = setup(`${long}\n\n${md}`);
  const [first, second] = dom.querySelectorAll('pre');
  const [open, next] = dom.querySelectorAll<HTMLElement>(entry);
  open.click();
  expect(first.hidden).toBe(false);
  expect(second.hidden).toBe(true);
  const atScroll: boolean[][] = [];
  scrollToCaret.mockImplementation(() => {
    atScroll.push([first.hidden, second.hidden, second.contains(window.getSelection()!.anchorNode)]);
    return true;
  });
  next.click();
  expect(atScroll).toEqual([[true, false, true]]);
  expect(editor.state.selection.from).toBe(editor.state.doc.firstChild.nodeSize + 1);
  expect(undoDepth(editor.state)).toBe(0);
});

it('重复点图时保留源码中的插入点，选中文字时收起到选区活动端', () => {
  const { editor, dom, pre, scrollToCaret } = setup();
  const preview = dom.querySelector<HTMLElement>('.blue-diagram')!;
  preview.click();
  editor.commands.setTextSelection(5);
  preview.click();
  expect(window.getSelection()!.anchorOffset).toBe(4);
  editor.commands.setTextSelection({ from: 3, to: 8 });
  preview.click();
  const sel = window.getSelection()!;
  expect(sel.isCollapsed).toBe(true);
  expect(sel.anchorNode).toBe(pre.querySelector('code')!.firstChild);
  expect(sel.anchorOffset).toBe(7);
  expect(editor.state.selection.from).toBe(8);
  expect(scrollToCaret).toHaveBeenCalledTimes(3);
});

it('点图不抢焦点，拖动预览或横向滚动条不展开源码', () => {
  const { dom, pre } = setup();
  const preview = dom.querySelector<HTMLElement>('.blue-diagram')!;
  Object.defineProperties(preview, { clientWidth: { value: 200 }, clientHeight: { value: 100 } });
  const press = (y: number) => {
    preview.dispatchEvent(new PointerEvent('pointerdown', { clientX: 10, clientY: y }));
    return preview.dispatchEvent(new MouseEvent('mousedown', { clientX: 10, clientY: y, cancelable: true }));
  };
  const click = (y: number) => preview.dispatchEvent(new MouseEvent('click', { clientX: 10, clientY: y }));
  expect(press(102)).toBe(true);
  click(102);
  expect(pre.hidden).toBe(true);
  expect(press(20)).toBe(false);
  preview.dispatchEvent(new PointerEvent('pointermove', { clientX: 25, clientY: 20 }));
  click(20);
  expect(pre.hidden).toBe(true);
  expect(press(20)).toBe(false);
  click(20);
  expect(pre.hidden).toBe(false);
});

it('查找切换和关闭只清除临时展开，移出光标折叠', () => {
  const { editor, dom, pre, toggle } = setup(md + '\n\n' + md + '\n\n结尾');
  const next = editor.state.doc.firstChild.nodeSize + 1;
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    host.showFindMatch({ from: 1, to: 4 });
    expect(pre.hidden).toBe(false);
    host.showFindMatch({ from: next, to: next + 3 });
    expect(pre.hidden).toBe(true);
    expect(dom.querySelectorAll('pre')[1].hidden).toBe(false);
    toggle.click();
    host.showFindMatch(null);
    expect(pre.hidden).toBe(false);
    expect(dom.querySelectorAll('pre')[1].hidden).toBe(true);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(pre.hidden).toBe(true);
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});
it('中文组合输入先展开，结束后等待 260ms，保存和撤销只含源码', async () => {
  const { editor, dom, pre, render } = setup();
  await vi.advanceTimersByTimeAsync(0);
  dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  expect(pre.hidden).toBe(false);
  editor.commands.insertContent('中文');
  await vi.advanceTimersByTimeAsync(500);
  expect(render).toHaveBeenCalledTimes(1);
  dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(259);
  expect(render).toHaveBeenCalledTimes(1);
  expect(host.getMarkdown()).toContain('中文');
  await vi.advanceTimersByTimeAsync(1);
  expect(render).toHaveBeenCalledTimes(2);
  editor.commands.undo();
  expect(host.getMarkdown()).not.toMatch(/中文|svg|测试帧/);
});
it('180ms 后才显示等待提示，暂停后不回写，恢复时重新绘制', async () => {
  const { render, dom, pre } = setup();
  render.mockImplementationOnce(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(179);
  const status = dom.querySelector('.blue-diagram-status');
  expect(status.textContent).toBe('');
  await vi.advanceTimersByTimeAsync(1);
  expect(status.textContent).toBe('正在绘图…');
  host.pauseDiagrams();
  expect(render.mock.calls[0][1].signal.aborted).toBe(true);
  host.setMarkdown(md);
  await vi.advanceTimersByTimeAsync(0);
  expect(dom.querySelector('.blue-diagram svg')).toBeTruthy();
  expect(pre.hidden).toBe(true);
});
it('跨块选区只临时显示源码，恢复历史后不复用旧帧', async ({ onTestFinished }) => {
  if (!Range.prototype.getBoundingClientRect) {
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true, value: () => new DOMRect(),
    });
    onTestFinished(() => { Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect'); });
  }
  const { editor, dom, pre, render } = setup(md + '\n\n结尾');
  await vi.advanceTimersByTimeAsync(0);
  // jsdom 不实现文字范围的布局测量，跨段选区会触发浮动工具栏定位。
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 });
  editor.commands.setTextSelection({ from: 2, to: editor.state.doc.content.size - 1 });
  expect(pre.hidden).toBe(false);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  expect(pre.hidden).toBe(true);
  render.mockResolvedValue({ ok: false, reason: 'syntax', message: '请检查' });
  host.replaceMarkdownUndoable(md.replace('A-->B', '错误'));
  await vi.advanceTimersByTimeAsync(0);
  expect(dom.querySelector('.blue-diagram svg')).toBeNull();
  expect(dom.querySelector('pre').hidden).toBe(false);
});
it('从长图源码首行插图，先折叠旧源码再定位新图一次', () => {
  const source = md.replace(' A-->B', ' A-->B\n'.repeat(39).trimEnd());
  const { editor, dom, pre, toggle } = setup(source + '\n\n正文'.repeat(45));
  toggle.click();
  expect(pre.hidden).toBe(false);
  expect(editor.state.selection.from).toBe(1);
  const scroll = HTMLElement.prototype.scrollIntoView;
  const calls: unknown[] = [];
  HTMLElement.prototype.scrollIntoView = function (options) {
    calls.push([this, pre.hidden, this.hidden, options]);
  };
  try {
    expect(insertMermaid(editor)).toBe(true);
    const next = dom.querySelectorAll('pre')[1];
    expect(calls).toEqual([[next, true, false, { block: 'nearest', inline: 'nearest' }]]);
    expect(next.querySelector('code')!.contains(window.getSelection()!.anchorNode)).toBe(true);
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});
it('空段插入后即使光标坐标没有变化也展开源码，再滚到插入点', () => {
  const { editor, dom } = setup('');
  const scroll = HTMLElement.prototype.scrollIntoView;
  const revealed: HTMLElement[] = [];
  HTMLElement.prototype.scrollIntoView = function () {
    if (!this.hidden) revealed.push(this);
  };
  try {
    expect(insertMermaid(editor)).toBe(true);
    const pre = dom.querySelector('pre')!;
    expect(revealed).toContain(pre);
    expect(pre.hidden).toBe(false);
    // 图标化后状态语义在 aria-label 上（编辑中 = 完成）。
    expect(dom.querySelector('.blue-diagram-toggle').getAttribute('aria-label')).toBe('完成');
    expect(editor.view.hasFocus()).toBe(true);
    expect(pre.querySelector('code')!.contains(window.getSelection()!.anchorNode)).toBe(true);
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});
it.each(['```MeRmAiD', '~~~MERMAID'])('手写 %s 保留拼写并展开', fence => {
  const { editor, dom } = setup('');
  editor.commands.insertContent(fence);
  const pos = editor.state.selection.from;
  editor.view.someProp('handleTextInput', fn => fn(editor.view, pos, pos, ' ', () => editor.state.tr));
  expect(editor.state.doc.firstChild.attrs.language).toBe(fence.slice(3));
  expect(dom.querySelector('.blue-diagram-toggle').getAttribute('aria-label')).toBe('完成');
});
it('中文搜索不追加自定义语言，重复选择保持混写和原文', () => {
  const { dom, onChange } = setup();
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    dom.querySelector<HTMLButtonElement>('.code-lang-btn').click();
    const input = dom.querySelector('input');
    input.value = '流程图';
    input.dispatchEvent(new Event('input'));
    const options = dom.querySelectorAll('.code-lang-opt');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toBe('Mermaid 流程图');
    options[0].dispatchEvent(new MouseEvent('mousedown'));
    expect(onChange).not.toHaveBeenCalled();
    expect(host.editor.state.doc.firstChild.attrs.language).toBe('MeRmAiD');
  } finally { HTMLElement.prototype.scrollIntoView = scroll; }
});
it('普通语言互转保留正文，切回时移除所有图表控件', () => {
  const { editor, dom, pre } = setup(md.replace('MeRmAiD', 'text'));
  const text = pre.textContent;
  editor.commands.updateAttributes('codeBlock', { language: 'mermaid' });
  expect(dom.querySelector('.blue-diagram-toggle')?.getAttribute('aria-label')).toBe('完成');
  editor.commands.updateAttributes('codeBlock', { language: 'plaintext' });
  expect(dom.querySelector('[data-blue-diagram], .blue-diagram')).toBeNull();
  expect(pre.hidden).toBe(false);
  expect(pre.textContent).toBe(text);
});
it('出错保留同块旧图，换标签后清空，迟到的结果不覆盖新文档', async () => {
  const { editor, dom, render, switchTab } = setup();
  await vi.advanceTimersByTimeAsync(0);
  render.mockResolvedValue({ ok: false, reason: 'syntax', message: '第 2 行附近的写法有误，请检查' });
  editor.commands.insertContent('错');
  await vi.advanceTimersByTimeAsync(260);
  expect(dom.querySelector('.blue-diagram svg')).toBeTruthy();
  expect(dom.querySelector('.blue-diagram-status').textContent).toContain('图表还没更新');
  let resolve: (result: engine.DiagramResult) => void;
  render.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  editor.commands.insertContent('旧');
  await vi.advanceTimersByTimeAsync(260);
  switchTab();
  host.setMarkdown(md);
  resolve({ ok: true, frame });
  await vi.advanceTimersByTimeAsync(0);
  expect(dom.querySelector('.blue-diagram svg')).toBeNull();
  expect(dom.querySelector('pre').hidden).toBe(false);
  expect(dom.querySelector('.blue-diagram-status').textContent).toContain('第 2 行');
});
