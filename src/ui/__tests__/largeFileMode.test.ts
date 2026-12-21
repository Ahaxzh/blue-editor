import { AllSelection, TextSelection } from '@tiptap/pm/state';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { bridge } from '../../services/bridge';
import { checkedFile, errorCode, isLargeDocument, outputBytes, utf8Bytes } from '../largeFile';

it('按磁盘与正文两者较大值判定，换行和表情按实际字节计', () => {
  expect(utf8Bytes('蓝😀')).toBe(7);
  expect(isLargeDocument('中'.repeat(666666) + 'a')).toBe(false);
  expect(isLargeDocument('😀'.repeat(500000))).toBe(true);
  expect(isLargeDocument('a', 2000000)).toBe(true);
  expect(outputBytes('a'.repeat(1999998) + '\r\n', 'CRLF')).toBe(2000000);
  expect(outputBytes('a'.repeat(9999998) + '\n', 'CRLF')).toBe(10000000);
  expect(() => outputBytes('a'.repeat(9999999) + '\n', 'CRLF')).toThrow('OUTPUT_TOO_LARGE');
  expect(checkedFile({ content: '', diskBytes: 10000000 }).diskBytes).toBe(10000000);
  expect(() => checkedFile({ content: '', diskBytes: 10000001 }, true)).toThrow('TOO_LARGE');
  expect(errorCode(new Error('[LARGE_FILE] 大文件'))).toBe('LARGE_FILE');
  expect(errorCode('原文 [MISSING]')).toBeUndefined();
});

it('真实入口隔离保护标签、单次查找替换和三篇文档树，越限不新增标签', async () => {
  const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  document.body.replaceChildren(...html.body.childNodes);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoCheckUpdate: false, autoSave: false });
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue(['/a.md']);
  vi.spyOn(bridge, 'readTextFile').mockImplementation(async path => ({ path, name: path.slice(1), content: path + ' abc abc', eol: 'LF', encoding: 'utf8',
    diskBytes: path === '/big.md' ? 2000000 : path === '/huge.md' ? 10000001 : 14 }));
  const el = (id: string) => document.getElementById(id)!;
  const src = el('source-editor') as HTMLTextAreaElement;
  const win = window as unknown as { __blueV1: { openFileByPath(path: string): Promise<unknown>; editor: ReturnType<typeof import('../../editor/createEditor').createBlueEditor> } };
  await import('../../main');
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const { openFileByPath: open, editor: host } = win.__blueV1;
  const first = host.editor.state;
  const load = vi.spyOn(host, 'setMarkdown');
  el('btn-split').click();
  await open('/big.md');
  expect(load).not.toHaveBeenCalled();
  expect(el('stat-words').textContent).toContain('手动保存');
  expect(el('stat-read').classList.contains('hidden')).toBe(true);
  for (const id of ['btn-source', 'btn-split', 'btn-publish', 'btn-history']) el(id).click();
  expect(el('split-pane').classList.contains('hidden')).toBe(true);
  expect(src.value).toBe('/big.md abc abc');
  const term = el('find-input') as HTMLInputElement;
  term.value = 'abc';
  term.dispatchEvent(new Event('input'));
  const replace = vi.spyOn(src, 'setRangeText');
  el('replace-all').click();
  expect(replace).not.toHaveBeenCalled();
  el('find-prev').click();
  expect(src.selectionStart).toBe(12);
  el('find-next').click();
  expect(src.selectionStart).toBe(8);
  (el('replace-input') as HTMLInputElement).value = '新';
  el('replace-one').click();
  expect(src.value).toBe('/big.md 新 abc');
  expect(replace).toHaveBeenCalledOnce();
  await open('/b.md');
  expect(el('split-pane').classList.contains('hidden')).toBe(false);
  await open('/big.md');
  expect(src.value).toBe('/big.md 新 abc');
  await open('/a.md');
  expect(host.editor.state.doc).toBe(first.doc);
  expect(host.editor.state).not.toBe(first);
  expect(load.mock.calls.at(-1)?.[2]).toBe(first.doc);
  for (const name of ['b', 'c', 'd', 'e', 'a']) await open(`/${name}.md`);
  expect(host.editor.state.doc).not.toBe(first.doc);
  expect(await open('/huge.md')).toBeNull();
  expect(document.querySelectorAll('.tab-item')).toHaveLength(6);
  const old = host.editor.state.doc;
  await open('/b.md');
  el('btn-soft-line-breaks').click();
  await open('/a.md');
  expect(host.editor.state.doc).not.toBe(old);
  el('btn-source').click();
  await open('/big.md');
  await open('/a.md');
  expect(src.value).toBe('/a.md abc abc');
  expect(el('split-pane').classList.contains('hidden')).toBe(false);
  // 单块文档第一次全选只选源码，第二次全选才能替换整篇。
  el('btn-source').click();
  el('btn-split').click();
  const { editor } = host;
  const text = 'z'.repeat(2_000_000);
  const selectAll = () => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'a', ctrlKey: true, bubbles: true, cancelable: true,
  }));
  const paste = () => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
    editor.view.dom.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  };
  for (const language of ['js', 'mermaid']) {
    const content = `\`\`\`${language}\ngraph LR\nA-->B\n\`\`\`\n`;
    const path = `/${language}.md`;
    vi.mocked(bridge.readTextFile).mockResolvedValueOnce({ path, name: path.slice(1), content,
      eol: 'LF', encoding: 'utf8', diskBytes: utf8Bytes(content) });
    await open(path);
    editor.commands.setTextSelection(2);
    expect(editor.view.dom.querySelector('pre')!.hidden).toBe(false);
    selectAll();
    expect(editor.state.selection).toBeInstanceOf(TextSelection);
    expect(editor.state.selection).toMatchObject({ from: 1, to: editor.state.doc.content.size - 1 });
    paste();
    expect(el('toast').textContent).toContain('这次粘贴内容较大，请切到源码，选好位置后再粘贴');
    expect(host.getMarkdown()).toBe(content);
    selectAll();
    expect(editor.state.selection).toBeInstanceOf(AllSelection);
    paste();
    expect(src.value).toBe(text);
  }
  host.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
