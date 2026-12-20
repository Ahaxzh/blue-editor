import { afterEach, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { insertMermaid, MERMAID_EXAMPLE } from '../mermaidInsert';
import { SlashMenuController } from '../slash';
import { initFindAndCmd, openCmdPalette, type FindCmdDeps } from '../../ui/findAndCmd';

vi.mock('../../ui/skinEngine', () => ({
  closeSkinPopover: vi.fn(), captureAppearanceSnapshot: () => ({}), getThemeMode: () => 'light',
  getLightSkin: () => 'porcelain', getDarkSkin: () => 'midnight', getCustomThemes: () => [],
}));
vi.mock('../../ui/fileTree', () => ({ closeTreeContextMenu: vi.fn(), getWorkspaceFilesFlat: () => [] }));
let editor: Editor;
function setup(content: string) {
  editor = new Editor({ element: document.body.appendChild(document.createElement('div')), extensions: [StarterKit], content });
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 });
  return editor;
}
afterEach(() => {
  editor?.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it.each([[1, [MERMAID_EXAMPLE, '左右']], [2, ['左', MERMAID_EXAMPLE, '右']], [3, ['左右', MERMAID_EXAMPLE]]] as const)(
  '段落位置 %i 保留两侧内容，撤销恢复原文', (pos, expected) => {
    setup('<p>左右</p>');
    editor.commands.setTextSelection(pos);
    expect(insertMermaid(editor)).toBe(true);
    expect(editor.state.doc.content.content.map(n => n.textContent)).toEqual(expected);
    expect(editor.state.selection.$from.parent.attrs.language).toBe('mermaid');
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getHTML()).toBe('<p>左右</p>');
  });
it('空段直接替换，代码块内插在整块后', () => {
  setup('<pre><code>原代码</code></pre><p></p>');
  editor.commands.setTextSelection(2);
  expect(insertMermaid(editor)).toBe(true);
  expect(editor.state.doc.child(0).textContent).toBe('原代码');
  expect(editor.state.doc.child(1).textContent).toBe(MERMAID_EXAMPLE);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  expect(insertMermaid(editor)).toBe(true);
  expect(editor.state.doc.childCount).toBe(3);
  expect(editor.state.doc.lastChild.textContent).toBe(MERMAID_EXAMPLE);
});
it('斜杠关键词只发一次内容事务，撤销恢复整个命令', () => {
  setup('<p></p>');
  editor.commands.insertContent('/liuchengtu');
  const menu = document.createElement('div');
  const slash = new SlashMenuController(menu, editor);
  slash.update();
  expect(menu.textContent).toContain('Mermaid 流程图');
  const changed = vi.fn();
  editor.on('update', changed);
  slash.handleKeyDown(new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(changed).toHaveBeenCalledTimes(1);
  expect(editor.state.doc.childCount).toBe(1);
  expect(editor.state.doc.firstChild.textContent).toBe(MERMAID_EXAMPLE);
  editor.commands.undo();
  expect(editor.state.doc.textContent).toBe('/liuchengtu');
});
function palette(id?: string, value = '', pos = 0) {
  setup('<p>前中后</p>');
  editor.commands.setTextSelection({ from: 1, to: 3 });
  document.body.insertAdjacentHTML('beforeend', '<dialog id="cmd-dialog"><input id="cmd-input"><ul id="cmd-list"></ul></dialog>');
  const dialog = document.querySelector('dialog')!;
  dialog.showModal = dialog.close = vi.fn();
  const src = document.body.appendChild(document.createElement('textarea'));
  src.id = id ?? '';
  src.value = value;
  src.setSelectionRange(0, pos);
  const input = vi.fn(), showToast = vi.fn();
  src.addEventListener('input', input);
  initFindAndCmd({ isSourceMode: () => id === 'source-editor', getActiveSourceInput: () => id ? src : null,
    getEditorHost: () => ({ editor, getHeadings: () => [] }), getSettings: () => ({}), showToast } as unknown as FindCmdDeps);
  openCmdPalette('mermaid');
  const item = dialog.querySelector<HTMLElement>('.cmd-item')!;
  expect(item.textContent).toContain('插入 Mermaid 流程图');
  return { src, input, showToast, run: () => item.click() };
}
it('命令面板在非空选区末尾插入，不删除选中文字', () => {
  palette().run();
  expect(editor.state.doc.content.content.map(n => n.textContent)).toEqual(['前中', MERMAID_EXAMPLE, '后']);
});
it.each(['source-editor', 'split-source'])('%s 补空行，只发一次输入事件', id => {
  const { src, input, run } = palette(id, '前\n后', 2);
  run();
  expect(src.value).toBe('前\n\n```mermaid\n' + MERMAID_EXAMPLE + '```\n\n后');
  expect(input).toHaveBeenCalledTimes(1);
  expect(editor.state.doc.textContent).toBe('前中后');
});
it('进入波浪线围栏时插到匹配的长围栏后', () => {
  const { src, run } = palette('source-editor', '~~~~js\n代码\n~~~\n~~~~\n尾', 8);
  run();
  expect(src.value).toContain('~~~~\n\n```mermaid');
});
it.each([
  ['source-editor', '> ```js\n> const answer = 42;\n> ```'],
  ['split-source', '1. 列表\n\n    ```js\n    const answer = 42;\n    ```'],
  ['source-editor', '```js\nconst answer = 42;\n```'],
  ['split-source', '> - ~~~js\n>   const answer = 42;\n>   ~~~~'],
])('%s 在完整闭围栏后插图 %s', (id, block) => {
  const { src, run, input } = palette(id, block + '\n\n尾', block.indexOf('wer'));
  run();
  expect(src.value).toBe(block + '\n\n```mermaid\n' + MERMAID_EXAMPLE + '```\n\n尾');
  expect(input).toHaveBeenCalledTimes(1);
});
it.each(['> ```js\n> 代码\n\n尾', '1. 列表\n\n    ~~~js\n    代码\n        ~~~', '> ```js\n> 代码\n> > ```'])(
  '容器中无法确认结尾时保留源码 %s', value => {
    const { src, run, input, showToast } = palette('split-source', value, value.indexOf('代码') + 1);
    run();
    expect(src.value).toBe(value);
    expect(input).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('请先补上代码块结尾');
  });
for (const id of ['source-editor', 'split-source']) {
  it.each([0, 1, 2])(`${id} 未闭合围栏末尾有 %i 个换行时保留原文`, count => {
    const value = '```js\n代码' + '\n'.repeat(count);
    const { src, run, showToast, input } = palette(id, value, value.length);
    run();
    expect(src.value).toBe(value);
    expect(input).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('请先补上代码块结尾');
  });
  it(`${id} 闭围栏后空行可正常插图`, () => {
    const value = '```js\n代码\n```\n';
    const { src, run, showToast, input } = palette(id, value, value.length);
    run();
    expect(src.value).toBe(value + '\n```mermaid\n' + MERMAID_EXAMPLE + '```');
    expect(input).toHaveBeenCalledOnce();
    expect(showToast).not.toHaveBeenCalled();
  });
}
