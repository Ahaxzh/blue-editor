// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { deferToDialog, hitIndexForLine, sourcePlainText, sourceSelectionText, syncTabSnapshot } from '../tabSafety';
import { bindFindAndCmdEvents, initFindAndCmd, resetFindHits, revealSearchHit, type FindCmdDeps } from '../findAndCmd';
import type { DocTab } from '../types';

it('源码切换文档后只从当前正文提取金句，选区保留原始 Markdown', () => {
  document.body.innerHTML = '<textarea id="source-editor">ALPHA_ONLY_DOC</textarea><textarea id="split-source"></textarea>';
  const source = document.querySelector('textarea')!;
  const split = document.querySelector<HTMLTextAreaElement>('#split-source')!;
  source.select();
  expect(sourceSelectionText()).toBe('ALPHA_ONLY_DOC');
  source.value = '# B\n\n**BETA_ONLY_DOC** [当前文章正文](https://example.org)';
  expect(sourceSelectionText()).toBe('');
  const plain = sourcePlainText(source.value);
  expect(plain.split('\n').find(line => line.trim().length > 8)).toBe('BETA_ONLY_DOC 当前文章正文');
  expect(plain).not.toMatch(/ALPHA_ONLY_DOC|#|\*|https:/);
  source.setSelectionRange(5, 22);
  expect(sourceSelectionText()).toBe('**BETA_ONLY_DOC**');
  split.value = source.value;
  split.focus();
  split.setSelectionRange(7, 11);
  expect(sourceSelectionText()).toBe('BETA');
});

vi.mock('../skinEngine', () => ({}));

it('A1 关掉当前文章后，空 ID 和已删除的 ID 都不能把旧正文及滚动位置写入第一篇', () => {
  const tabs: DocTab[] = ['a', 'b'].map(id => ({ id, content: id, title: id, dirty: false, path: null, eol: 'LF', scrollTop: 10 }));
  const read = vi.fn(() => ({ content: '旧正文', scrollTop: 99 }));
  syncTabSnapshot(tabs, 'b', read);
  expect(tabs.pop()?.content).toBe('旧正文');
  syncTabSnapshot(tabs, '', read);
  syncTabSnapshot(tabs, 'b', read);
  expect(read).toHaveBeenCalledTimes(1);
  expect(tabs[0]).toMatchObject({ content: 'a', scrollTop: 10 });
});

function setupFind() {
  document.body.innerHTML = `<textarea id="source-editor"></textarea><div id="findbar"></div>
    <input id="find-input" value="ABC"><input id="replace-input" value="已替换">
    <dialog id="cmd-dialog"><input id="cmd-input"></dialog>` +
    ['find-count', 'find-next', 'find-prev', 'replace-one', 'replace-all', 'find-close'].map(id => `<button id="${id}"></button>`).join('');
  initFindAndCmd({ isSourceMode: () => true, getEditorHost: () => ({ editor: {}, showFindMatch: vi.fn() }) } as unknown as FindCmdDeps);
  bindFindAndCmdEvents();
  return document.querySelector('textarea')!;
}

it('A3 换文章重新查找，坐标再次过期时只定位不替换', () => {
  const src = setupFind();
  src.value = 'ABC';
  resetFindHits();
  src.value = '新文章 abc';
  resetFindHits();
  expect(src.selectionStart).toBe(4);
  src.value = '新文章 改动后 abc';
  document.getElementById('replace-one')!.click();
  expect(src.value).toBe('新文章 改动后 abc');
  document.getElementById('replace-one')!.click();
  expect(src.value).toBe('新文章 改动后 已替换');
});

it('A10 按行定位第 2、第 4 次命中，同一行出现两次也计入序号', () => {
  const src = setupFind();
  src.value = 'abc\n\nABC abc\n\nabc';
  expect(hitIndexForLine(src.value, 'abc', 3)).toBe(1);
  expect(hitIndexForLine(src.value, 'abc', 5)).toBe(3);
  revealSearchHit('abc', 5, src.value);
  expect(src.selectionStart).toBe(src.value.lastIndexOf('abc'));
  expect(src.selectionEnd).toBe(src.value.length);
});

it('A10 富文本按命中序号定位到对应节点而不是第一段', () => {
  setupFind();
  const showFindMatch = vi.fn();
  const doc = { descendants: (visit: (node: { isText: boolean; text: string }, pos: number) => void) => {
    for (const pos of [1, 6, 11]) visit({ isText: true, text: 'ABC' }, pos);
  } };
  initFindAndCmd({ isSourceMode: () => false, getEditorHost: () => ({ editor: { state: { doc } }, showFindMatch }) } as unknown as FindCmdDeps);
  revealSearchHit('abc', 5, '# ABC\n\n**ABC**\n\nABC');
  expect(showFindMatch).toHaveBeenCalledWith({ from: 11, to: 14 });
});

it('B4 弹窗内不触发正文保存或关闭，不阻止输入、复制和 Escape', () => {
  document.body.innerHTML = '<dialog open><input></dialog>';
  for (const key of ['s', 'w', 'c', 'Escape', '字']) {
    const event = new KeyboardEvent('keydown', { key, ctrlKey: key.length === 1 && key !== '字', cancelable: true });
    expect(deferToDialog(event)).toBe(true);
    expect(event.defaultPrevented).toBe(['s', 'w'].includes(key));
  }
  document.querySelector('dialog')!.open = false;
  expect(deferToDialog(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))).toBe(false);
});
