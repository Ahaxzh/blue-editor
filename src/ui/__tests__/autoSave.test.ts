import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppSettings, DraftRecord, DraftSummary, ReadFileResp, WriteFileResp } from '../../services/bridge';
import type { createBlueEditor } from '../../editor/createEditor';

const el = (id: string) => document.getElementById(id)!;
const field = (id: string) => el(id) as HTMLTextAreaElement;
const click = (id: string) => el(id).click();
const edit = (value: string, id = 'source-editor') => {
  field(id).value = value;
  field(id).dispatchEvent(new Event('input'));
};
const save = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const path = '/notes/a.md';
const disk: ReadFileResp = { path, name: 'a.md', content: '_原稿_\n\n\n保留空行', eol: 'LF', encoding: 'utf8', fingerprint: 'a' };
const saved: WriteFileResp = { fingerprint: 'b', snapshotStatus: 'saved' };
const cleanup: (() => void)[] = [];

afterEach(() => {
  cleanup.splice(0).forEach(fn => fn());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function boot(settings: AppSettings = {}, drafts: DraftSummary[] = [], encoding = 'utf8', content = disk.content,
  options: { records?: DraftRecord[]; hadErrors?: boolean; draftChoice?: 'primary' | 'secondary' | 'cancel' } = {}) {
  const { bridge } = await import('../../services/bridge');
  const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  document.body.replaceChildren(...html.body.childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; window.setTimeout(() => dlg.dispatchEvent(new Event('close')), 1); };
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  for (const target of [window as EventTarget, document as EventTarget]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((event, fn, opts) => {
      cleanup.push(() => target.removeEventListener(event, fn, opts));
      add(event, fn, opts);
    });
  }
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue({ autoCheckUpdate: false, ...settings });
  vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue([path]);
  const read = vi.spyOn(bridge, 'readTextFile').mockResolvedValue({ ...disk, encoding, content, hadErrors: options.hadErrors });
  const draftRead = vi.spyOn(bridge, 'draftRead').mockImplementation(async (id, savedAt) => options.records!.find(r => r.id === id && r.savedAt === savedAt)!);
  vi.spyOn(bridge, 'draftList').mockResolvedValue(drafts);
  const draft = vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const clear = vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  const write = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue(saved);
  const destroy = vi.spyOn(bridge, 'windowDestroy').mockResolvedValue(undefined);
  const close = vi.spyOn(bridge, 'onWindowCloseRequested').mockResolvedValue(() => {});
  const watcher = vi.spyOn(bridge, 'onExternalFileChanged').mockResolvedValue(() => {});
  const snap = vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  const preventDefault = vi.fn();
  const exit = () => close.mock.calls[0][0]({ preventDefault });
  const external = (kind: 'modified' | 'removed' = 'modified') => watcher.mock.calls[0][0]({ path, kind, timestamp: 1 });
  const win = window as unknown as { __blueV1?: { editor: ReturnType<typeof createBlueEditor>; getMarkdown(): string } };
  delete win.__blueV1;
  await import('../../main');
  if (drafts.length) {
    await vi.waitFor(() => expect(el('confirm-title').textContent).toContain('份'));
    click(`confirm-btn-${options.draftChoice ?? 'primary'}`);
  }
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => app.editor.destroy());
  vi.useFakeTimers();
  return { app, bridge, write, read, draft, draftRead, clear, snap, destroy, exit, preventDefault, external };
}

it.each(['保存', '切页', '退出'])('OCR192 H1 迟到保存后删除再%s仍使用当前正文', async action => {
  const { app, write, draft, clear, exit, destroy } = await boot({ autoSave: false }, [], 'utf8', '甲\n');
  click('btn-split');
  const ed = app.editor.editor;
  ed.commands.insertContent('乙');
  let done!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { done = () => resolve(saved); }));
  save();
  edit('甲丙\n', 'split-source');
  await tick(100);
  done();
  await tick();
  ed.view.dispatch(ed.state.tr.delete(2, 3));
  await tick(100);
  expect(write.mock.calls[0][1]).toBe('乙甲\n');
  expect(ed.getText()).toBe('甲');
  expect(app.getMarkdown()).toBe('甲\n');
  expect(field('split-source').value).toBe('甲\n');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  if (action === '切页') {
    click('btn-new-tab');
    await tick();
    document.querySelector<HTMLElement>('.tab-item')!.click();
  } else if (action === '退出') {
    const closing = exit();
    await tick();
    expect(destroy).not.toHaveBeenCalled();
    expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
    click('confirm-btn-cancel');
    await tick(5);
    await closing;
  }
  await tick(1700);
  expect(app.getMarkdown()).toBe('甲\n');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(clear).not.toHaveBeenCalled();
  expect(draft.mock.calls.at(-1)?.[2]).toBe('甲\n');
  if (action === '保存') {
    save(); await tick();
    expect(write.mock.calls[1][1]).toBe('甲\n');
    expect(document.querySelector('.tab-dirty')).toBeNull();
  }
});

it.each(['正文', 'HTML', '重建'])('OCR192 H2 外部解析失败保留%s和草稿', async kind => {
  const html = kind === 'HTML';
  const { app, read, external, draft, snap, clear } = await boot({ autoSave: false }, [], 'utf8', html ? '<div>旧稿</div>' : '旧稿\n');
  const input = html ? editHtml() : undefined;
  if (!html) app.editor.editor.commands.insertContent('未保存');
  const before = input ? input.value : app.getMarkdown();
  el('wysiwyg-scroll').scrollTop = 77;
  read.mockResolvedValueOnce({ ...disk, content: '另一个版本' });
  external(); await tick();
  const load = app.editor.setMarkdown.bind(app.editor);
  const spy = vi.spyOn(app.editor, 'setMarkdown').mockImplementationOnce(() => {
    if (kind === '重建') load('已换视图');
    throw Error('解析失败');
  });
  click('ext-btn-primary'); await tick(1700);
  expect(spy).toHaveBeenCalledTimes(kind === '重建' ? 2 : 1);
  expect(snap.mock.calls[0][1].trim()).toBe(before.trim());
  if (input) {
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe(before);
  } else expect(app.getMarkdown()).toBe(before);
  expect(el('wysiwyg-scroll').scrollTop).toBe(77);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(draft.mock.calls.at(-1)?.[2]).toBe(snap.mock.calls[0][1]);
  expect(clear).not.toHaveBeenCalled();
});

it.each(['前', '后'])('OCR192 H3 微任务%s到达的末次输入只切换一次', async when => {
  const { app, write } = await boot({ autoSave: false });
  click('btn-split');
  const right = field('split-source');
  const suspend = vi.spyOn(app.editor, 'suspendDocument');
  const prefix = 'a'.repeat(1_999_997);
  right.dispatchEvent(new Event('compositionstart'));
  edit(prefix + '中', 'split-source');
  right.dispatchEvent(new Event('compositionend'));
  if (when === '后') await Promise.resolve();
  expect(right.value.endsWith('中')).toBe(true);
  expect(write).not.toHaveBeenCalled();
  edit(prefix + '中国', 'split-source');
  await tick(100);
  save(); await tick();
  expect(suspend).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  expect(app.getMarkdown() === prefix + '中国').toBe(true);
  expect(write.mock.calls[0][1] === prefix + '中国').toBe(true);
});

it('OCR192 M1 无标记的大段插入在进入富文本前切换保护', async () => {
  const { app } = await boot({ autoSave: false }, [], 'utf8', '甲\n');
  const ed = app.editor.editor, old = ed.state.doc;
  ed.commands.insertContent('a'.repeat(2_000_000));
  expect(ed.state.doc === old).toBe(true);
  await tick();
  expect(field('source-editor').value === 'a'.repeat(2_000_000) + '甲\n').toBe(true);
});

it.each([['aa', 'xxx', 1_999_996, true], ['中中', '中国', 1_999_988, true], ['中中', '中国', 1_999_987, false]] as const)(
  'OCR192 M2 源码替换 %s 为 %s，保留 %i 字节', async (start, rep, size, blocked) => {
    await boot({ autoSave: false });
    click('btn-source');
    edit(start + 'b'.repeat(size));
    field('find-input').value = start[0];
    field('replace-input').value = rep;
    const write = vi.spyOn(field('source-editor'), 'setRangeText');
    click('replace-all');
    expect(write).toHaveBeenCalledTimes(blocked ? 0 : 2);
    if (blocked) expect(el('toast').textContent).toContain('分次替换');
  });

it('OCR192 M2 富文本保留的普通段落文字已足以确认超限时不派发事务', async () => {
  const { app } = await boot({ autoSave: false }, [], 'utf8', 'aabb\n');
  field('find-input').value = 'a';
  field('replace-input').value = 'x'.repeat(999_999);
  const dispatch = vi.spyOn(app.editor.editor.view, 'dispatch');
  click('replace-all');
  expect(dispatch).not.toHaveBeenCalled();
  expect(el('toast').textContent).toContain('分次替换');
  expect(app.getMarkdown()).toBe('aabb\n');
});

it('OCR192 L1 历史索引过大时保留正文并显示中文原因', async () => {
  const { app, write } = await boot();
  const reason = '历史索引过大，自动保存已暂停，原文件未改动';
  write.mockRejectedValueOnce(reason);
  app.editor.editor.commands.insertContent('新稿');
  await tick(2100);
  expect(el('toast').textContent).toBe(`自动保存失败：${reason}`);
  expect(el('toast').textContent).not.toMatch(/TOO_LARGE|拆分/);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
});

function editHtml(text = '<div>未完成</div>') {
  document.querySelector<HTMLButtonElement>('.raw-html-edit-btn')!.click();
  const input = document.querySelector<HTMLTextAreaElement>('.raw-html-source')!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return input;
}

it('输入框内保存、停笔自动保存都写入当前 HTML，写入期间的新输入继续保留', async () => {
  const { app, write } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(saved); }));
  const input = editHtml();
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
  expect(write.mock.calls[0][1]).toBe('<div>未完成</div>\n');
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(false);
  editHtml('<div>第二次</div>');
  finish();
  await tick(1999);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(write).toHaveBeenCalledOnce();
  await tick(1);
  expect(write).toHaveBeenLastCalledWith(path, '<div>第二次</div>\n', 'LF', expect.objectContaining({ saveMode: 'auto' }));
  expect(document.querySelector('.tab-dirty')).toBeNull();
});

it('打开外部文件前提交 HTML，切回后源码、分屏与发布读取同一篇新正文', async () => {
  const { app, bridge, read } = await boot({ autoSave: false }, [], 'utf8', '<div>旧稿</div>');
  const next = '/notes/b.md';
  vi.spyOn(bridge, 'pickOpenFile').mockResolvedValue(next);
  read.mockResolvedValue({ ...disk, path: next, name: 'b.md', content: '<div>另一篇</div>' });
  const old = editHtml();
  click('btn-open-file');
  await tick();
  expect(old.isConnected).toBe(false);
  expect(app.getMarkdown()).toBe('<div>另一篇</div>');
  editHtml('<div>另一篇改动</div>');
  document.querySelector<HTMLElement>('.tab-item')!.click();
  expect(app.getMarkdown()).toBe('<div>未完成</div>\n');
  editHtml('<div>切源码</div>');
  click('btn-source');
  expect(field('source-editor').value).toBe('<div>切源码</div>\n');
  click('btn-source');
  click('btn-split');
  editHtml('<div>切分屏</div>');
  field('split-source').focus();
  expect(field('split-source').value).toBe('<div>切分屏</div>\n');
  editHtml('<div>待发布</div>');
  click('btn-publish');
  expect(app.getMarkdown()).toBe('<div>待发布</div>\n');
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(false);
});

it.each(['单标签', '窗口'])('HTML 未点完成就关闭%s，取消保留输入，再选保存只写一次', async mode => {
  const { app, exit, destroy, write } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  const input = editHtml();
  const close = () => mode === '窗口' ? exit() : input.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'w', ctrlKey: true, bubbles: true, cancelable: true,
  }));
  const first = close();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('保存并关闭');
  expect(write).not.toHaveBeenCalled();
  click('confirm-btn-cancel');
  await first;
  await tick(2);
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(true);
  expect(input.value).toBe('<div>未完成</div>');
  const again = close();
  await tick();
  click('confirm-btn-primary');
  await tick(2);
  await again;
  expect(write).toHaveBeenCalledOnce();
  expect(write.mock.calls[0][1]).toBe('<div>未完成</div>\n');
  if (mode === '窗口') expect(destroy).toHaveBeenCalledOnce();
  else expect(el('tabbar').textContent).not.toContain('a.md');
});

it.each(['单标签', '窗口'])('关闭%s明确放弃 HTML 时清理输入框，不写磁盘', async mode => {
  const { app, exit, write, destroy } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  const input = editHtml();
  const closing = mode === '窗口' ? exit() : document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click('confirm-btn-secondary');
  await tick(2);
  await closing;
  expect(input.value).toBe('');
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(false);
  expect(write).not.toHaveBeenCalled();
  if (mode === '窗口') expect(destroy).toHaveBeenCalledOnce();
  else expect(el('tabbar').textContent).not.toContain('a.md');
});

it('HTML 未提交时拒绝静默重载，主动加载磁盘版本才清除表单', async () => {
  const { app, external, read, write, draft, snap } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  const input = editHtml();
  read.mockResolvedValue({ ...disk, content: '<div>新稿</div>', fingerprint: 'new' });
  external();
  await tick(2100);
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(true);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '<div>未完成</div>\n', 'a');
  expect(app.getMarkdown()).toBe('<div>旧稿</div>');
  expect(write).not.toHaveBeenCalled();
  click('ext-btn-primary');
  await tick();
  expect(snap).toHaveBeenCalledWith(path, '<div>未完成</div>\n', 'backup');
  expect(input.value).toBe('');
  expect(app.getMarkdown()).toBe('<div>新稿</div>');
  expect(document.querySelector('.tab-dirty')).toBeNull();
});

it('HTML 提交失败时保留当前编辑器，不切页、不写入、不关闭', async () => {
  const { app, exit, destroy, write } = await boot({}, [], 'utf8', '<div>旧稿</div>');
  click('btn-new-tab');
  document.querySelector<HTMLElement>('.tab-item')!.click();
  const input = editHtml();
  vi.spyOn(app.editor, 'commitPendingRawHtmlEdits').mockReturnValue(false);
  document.querySelectorAll<HTMLElement>('.tab-item')[1].click();
  click('btn-source');
  save();
  await tick();
  const closing = exit();
  await tick();
  click('confirm-btn-primary');
  await closing;
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe('<div>未完成</div>');
  expect(document.querySelector('.tab-item.active')!.textContent).toContain('a.md');
  expect(write).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
});

it('原文件有无法识别的字节，打开和手动覆盖都提示，取消不写入', async () => {
  const { write } = await boot({}, [], 'gbk', '原稿�', { hadErrors: true });
  expect(el('toast').textContent).toContain('无法完整识别的字节');
  click('btn-source');
  edit('修改后');
  await tick(3000);
  save();
  await tick();
  expect(el('confirm-message').textContent).toMatch(/无法完整识别的字节.*UTF-8.*备份.*另存为新文件/);
  expect(document.activeElement).toBe(el('confirm-btn-cancel'));
  click('confirm-btn-cancel');
  await tick(2);
  expect(write).not.toHaveBeenCalled();
  save();
  await tick();
  click('confirm-btn-primary');
  await tick(2);
  expect(write).toHaveBeenCalledOnce();
  edit('转换后继续编辑');
  await tick(2000);
  expect(write).toHaveBeenCalledTimes(2);
});

it.each(['另存为', '外部刷新'])('%s时以实际目标的解码结果提示覆盖风险', async mode => {
  const { read, bridge, external, write } = await boot();
  const target = mode === '另存为' ? '/notes/b.md' : path;
  read.mockResolvedValue({ ...disk, path: target, fingerprint: 'new', hadErrors: true, encoding: 'utf-16le' });
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(target);
  if (mode === '外部刷新') external();
  await tick();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: mode === '另存为' }));
  await tick();
  expect(el('confirm-message').textContent).toContain('无法完整识别的字节');
  expect(write).not.toHaveBeenCalled();
  click('confirm-btn-cancel');
});

it.each(['primary', 'secondary', 'cancel'] as const)('处理旧实例的同名草稿选 %s，仅处理最新副本', async draftChoice => {
  const old = { path, id: 'old-id', content: '旧稿', savedAt: 1, baseFingerprint: 'base' };
  const { app, draft, clear, write } = await boot({}, [old, { ...old, content: '最新内容', savedAt: 2 }], 'utf8', disk.content, { draftChoice });
  expect(app.getMarkdown()).toBe(draftChoice === 'primary' ? '最新内容' : disk.content);
  expect(draft.mock.calls).toEqual(draftChoice === 'primary' ? [['old-id', path, '最新内容', 'base']] : []);
  expect(clear.mock.calls).toEqual(draftChoice === 'secondary' ? [['old-id']] : []);
  await tick(3000);
  expect(write).not.toHaveBeenCalled();
});

it.each(['无直装包', '验证失败'])('%s时更新弹窗只提供 GitHub 发布页，不显示内部报错', async mode => {
  const { bridge } = await boot();
  const updater = await import('../../services/updater');
  const htmlUrl = 'https://github.com/betterblueblue/blue-editor/releases/tag/v2.0.0';
  const url = mode === '无直装包' ? null : `${htmlUrl}/setup.exe`;
  vi.spyOn(updater, 'checkForUpdates').mockResolvedValue({
    mode: 'manual', hasUpdate: true, currentVersion: '1', latestVersion: '2.0.0', releaseName: '',
    releaseNotes: 'v2.0.0', publishedAt: '', htmlUrl, downloadUrl: url, assetName: url ? 'setup.exe' : null,
  });
  const download = vi.spyOn(bridge, 'downloadAndLaunchInstaller').mockRejectedValue('安装包签名校验失败，已停止安装 minisign .sig pubkey');
  const open = vi.spyOn(bridge, 'openExternal').mockResolvedValue(undefined);
  click('btn-version');
  await tick();
  if (url) {
    expect(el('upd-primary').textContent).toBe('下载并安装');
    click('upd-primary');
    await tick();
    expect(el('upd-reason').textContent).toMatch(/安装已中止.*GitHub 发布页.*核对/);
  } else expect(el('upd-reason').textContent).toContain('手动下载安装');
  expect(el('upd-primary').textContent).toBe('前往 GitHub 发布页');
  expect(el('upd-primary').classList.contains('hidden')).toBe(false);
  expect(el('upd-site').classList.contains('hidden')).toBe(true);
  expect(el('update-dialog').textContent + el('toast').textContent).not.toMatch(/minisign|\.sig|pubkey|直接更新|下载并安装/);
  click('upd-primary');
  expect(open).toHaveBeenCalledWith(htmlUrl);
  expect(download).toHaveBeenCalledTimes(url ? 1 : 0);
});

it('撤销回磁盘原稿保留原始 Markdown，分屏源码停笔两秒才保存', async () => {
  const { app, write, draft } = await boot();
  app.editor.editor.commands.insertContent('改');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  app.editor.editor.commands.undo();
  expect(app.getMarkdown()).toBe(disk.content);
  expect(document.querySelector('.tab-dirty')).toBeNull();
  await tick(2100);
  expect(write).not.toHaveBeenCalled();
  click('btn-split');
  edit('第一次', 'split-source');
  await tick(1000);
  edit('第二次', 'split-source');
  await tick(1999);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '第二次', 'a');
  expect(write).not.toHaveBeenCalled();
  await tick(1);
  expect(write).toHaveBeenCalledWith(path, '第二次', 'LF', { expectedFingerprint: 'a', allowCreate: false, saveMode: 'auto' });
  expect(document.querySelector('.tab-dirty')).toBeNull();
});

it('写入 B 途中撤回 A，后续以 B 为基准再写 A', async () => {
  const { write } = await boot();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(saved); }));
  click('btn-source');
  edit('B');
  await tick(2000);
  edit(disk.content);
  finish();
  await tick();
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  await tick(2000);
  expect(write.mock.calls.map(([_, text, , opts]) => [text, opts?.expectedFingerprint])).toEqual([['B', 'a'], [disk.content, 'b']]);
  expect(document.querySelector('.tab-dirty')).toBeNull();
});

it.each(['primary', 'cancel'] as const)('大草稿确认后才按保存时间取回，选择 %s', async draftChoice => {
  const summary = { id: 'large', path, savedAt: 3, contentBytes: 2000000, preview: '草稿' };
  const content = ' '.repeat(2000000);
  const { draftRead, app, draft, clear } = await boot({}, [summary], 'utf8', disk.content, { draftChoice, records: [{ ...summary, content }] });
  expect(draftRead.mock.calls).toEqual(draftChoice === 'primary' ? [['large', 3]] : []);
  expect(clear).not.toHaveBeenCalled();
  if (draftChoice === 'primary') {
    expect(app.getMarkdown().length).toBe(2000000);
    expect(draft.mock.calls[0][1]).toBeNull();
    document.querySelector<HTMLElement>('.tab-item')!.click();
  }
  expect(app.getMarkdown()).toBe(disk.content);
});

it('右栏越线直接保留最新选区，取消退出不写盘', async () => {
  const { app, write, exit, destroy } = await boot();
  click('btn-split');
  const load = vi.spyOn(app.editor, 'setMarkdown');
  const right = field('split-source');
  right.value = '蓝'.repeat(666667);
  right.setSelectionRange(14, 39, 'backward');
  right.scrollTop = 123;
  right.dispatchEvent(new Event('input'));
  const src = field('source-editor');
  expect([src.textLength, src.selectionStart, src.selectionEnd, src.selectionDirection, src.scrollTop]).toEqual([666667, 14, 39, 'backward', 123]);
  expect(load).not.toHaveBeenCalled();
  expect(right.value).toBe('');
  const closing = exit();
  await tick();
  click('confirm-btn-cancel');
  await closing;
  expect(write).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
});

it('大粘贴按段落位置插入，保留原文和尾部光标', async () => {
  const { app } = await boot({}, [], 'utf8', '甲乙');
  const editor = app.editor.editor;
  editor.commands.setTextSelection(2);
  const event = new Event('paste', { bubbles: true, cancelable: true });
  const text = 'a'.repeat(2000000);
  Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: (type: string) => type === 'text/plain' ? text : '' } });
  editor.view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(app.getMarkdown() === `甲${text}乙`).toBe(true);
  expect(field('source-editor').selectionEnd).toBe(2000001);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
});

it.each([false, true])('候选事务延迟切源码并复核当前版本（有新输入 %s）', async changed => {
  const { app } = await boot({}, [], 'utf8', '甲');
  const { editor } = app.editor;
  const before = editor.state.doc;
  editor.view.dispatch(editor.state.tr.insertText('a'.repeat(1999998), 1).setMeta('paste', true));
  expect(editor.state.doc === before).toBe(true);
  if (changed) editor.commands.insertContent('乙');
  await tick();
  expect(el('stat-words').textContent.includes('手动保存')).toBe(!changed);
  if (changed) expect(app.getMarkdown()).toContain('乙');
  else expect(app.getMarkdown().length).toBe(2000000);
});

it('保存期间切页，旧响应不能清新稿的红点或改变显示模式', async () => {
  const { app, write } = await boot({ autoSave: false });
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(saved); }));
  app.editor.editor.commands.insertContent('甲');
  save();
  click('btn-new-tab');
  app.editor.editor.commands.insertContent('乙');
  finish(); await tick();
  expect(app.getMarkdown()).toContain('乙');
  expect(document.querySelectorAll('.tab-dirty')).toHaveLength(1);
  expect(document.querySelector('.tab-item.active .tab-dirty')).not.toBeNull();
});

it('换行扩张到两兆时只手动保存，沿用原路径补存上一次小稿', async () => {
  const { read, external, write, snap, exit } = await boot();
  read.mockResolvedValueOnce({ ...disk, eol: 'CRLF' });
  external(); await tick();
  click('btn-source');
  write.mockResolvedValueOnce({ fingerprint: 'small', snapshotStatus: 'throttled' });
  edit('上次的小稿');
  await tick(2000);
  expect(write).toHaveBeenCalledOnce();
  edit('中'.repeat(666666) + '\n');
  await tick(2000);
  expect(write).toHaveBeenCalledOnce();
  expect(el('stat-words').textContent).toContain('手动保存');
  write.mockResolvedValueOnce({ fingerprint: 'large', snapshotStatus: 'skipped', diskBytes: 2000000 });
  save(); await tick();
  expect(write.mock.calls[1][3]).toMatchObject({ largeFileMode: true, expectedFingerprint: 'small' });
  expect(snap.mock.calls).toEqual([[path, '上次的小稿', 'doc']]);
  await exit();
  expect(snap).toHaveBeenCalledOnce();
});

it('大快照先提示再读，备份小稿后恢复到源码', async () => {
  const { bridge, snap, write } = await boot();
  vi.spyOn(bridge, 'historyList').mockResolvedValue([{ ts: 9, size: 2000000 }]);
  const history = vi.spyOn(bridge, 'historyRead').mockResolvedValue('a'.repeat(2000000));
  click('btn-history'); await tick();
  expect(history).not.toHaveBeenCalled();
  expect(el('hist-diff').textContent).toContain('不显示对比');
  click('btn-hist-restore'); await tick();
  expect(history).not.toHaveBeenCalled();
  click('confirm-btn-primary'); await tick(5);
  expect(snap).toHaveBeenCalledWith(path, disk.content, 'backup');
  expect(field('source-editor').textLength).toBe(2000000);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  await tick(2500);
  expect(write).not.toHaveBeenCalled();
});

it('另存目标超过上限不会误标原稿冲突，原件超限则停止自动保存', async () => {
  const { bridge, write, read } = await boot();
  click('btn-source');
  edit('保留本地');
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('/notes/other.md');
  read.mockRejectedValueOnce(new Error('[TOO_LARGE] 文件超过 10 MB'));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('external-change-banner').classList.contains('hidden')).toBe(true);
  write.mockRejectedValueOnce('[TOO_LARGE] 文件超过 10 MB');
  save(); await tick(3000);
  expect(write).toHaveBeenCalledOnce();
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(field('source-editor').value).toBe('保留本地');
  expect(el('toast').textContent).not.toContain('TOO_LARGE');
});

it('大稿只写草稿，保存途中输入仍脏，超限不写盘', async () => {
  const { write, draft, snap } = await boot({}, [], 'utf8', '字'.repeat(666667));
  edit('删到不足两兆');
  await tick(3000);
  expect(write).not.toHaveBeenCalled();
  expect(draft).toHaveBeenCalledOnce();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ fingerprint: 'b', snapshotStatus: 'skipped' }); }));
  save();
  expect(write.mock.calls[0][3]).toMatchObject({ largeFileMode: true, saveMode: 'manual' });
  edit('保存期间');
  finish();
  await tick(3000);
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(draft).toHaveBeenLastCalledWith(expect.any(String), path, '保存期间', 'b');
  edit('x'.repeat(10000001));
  save();
  await tick();
  expect(write).toHaveBeenCalledOnce();
  expect(el('toast').textContent).toContain('超过 10 MB');
  expect(draft.mock.calls.at(-1)?.[2].length).toBe(10000001);
  click('btn-new-tab');
  await tick(3000);
  expect(write).toHaveBeenCalledOnce();
  expect(snap).not.toHaveBeenCalled();
});

it('接受外部同文大稿后变回小稿，恢复原分屏偏好', async () => {
  const { read, external, snap } = await boot();
  click('btn-split');
  read.mockResolvedValueOnce({ ...disk, diskBytes: 2000000 });
  external(); await tick();
  expect(el('stat-words').textContent).toContain('手动保存');
  expect(field('source-editor').value).toBe(disk.content);
  read.mockResolvedValueOnce({ ...disk, content: '新稿', diskBytes: 6 });
  external(); await tick();
  expect(field('split-source').value).toBe('新稿');
  expect(snap).not.toHaveBeenCalled();
});

it('输入法结束后重新计时，失焦失败只提示一次，有新输入再试', async () => {
  const { write } = await boot();
  write.mockRejectedValueOnce('[READONLY] 文件只读');
  click('btn-source');
  field('source-editor').dispatchEvent(new Event('compositionstart'));
  edit('拼');
  await tick(3000);
  field('source-editor').dispatchEvent(new Event('compositionend'));
  await tick(1999);
  expect(write).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('blur'));
  await tick();
  window.dispatchEvent(new Event('blur'));
  await tick(3000);
  expect(write).toHaveBeenCalledTimes(1);
  edit('拼音');
  click('btn-new-tab');
  await tick();
  expect(write).toHaveBeenCalledTimes(2);
  edit('无标题');
  await tick(3000);
  expect(write).toHaveBeenCalledTimes(2);
});

it.each(['utf8-bom', 'gbk', 'utf-16le', 'utf-16be'])('不自动改写 %s，手动确认才转换', async encoding => {
  const { write } = await boot({}, [], encoding);
  click('btn-source');
  edit('新文字');
  await tick(3000);
  save();
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('confirm-btn-primary').textContent).toBe('转换并保存');
  click('confirm-btn-primary');
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
});

it('保存途中到达新冲突，忽略横幅仍不自动写；关闭只补存上次写入的正文', async () => {
  const { write, snap, external } = await boot();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...saved, snapshotStatus: 'throttled' }); }));
  click('btn-source');
  edit('已写入');
  await tick(2000);
  external();
  finish();
  await tick();
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  click('ext-btn-ignore');
  edit('即将放弃');
  await tick(3000);
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click('confirm-btn-secondary');
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
  expect(snap.mock.calls).toEqual([[path, '已写入', 'doc']]);
});

it.each([true, false])('恢复草稿不自动覆盖，原文件缺失：%s', async missing => {
  const { read, write } = await boot({}, [{ path, content: '草稿', id: 'draft', savedAt: 1, baseFingerprint: 'old' }]);
  if (missing) read.mockRejectedValue('[MISSING] 原文件已移除');
  click('btn-source');
  edit('改过的草稿');
  await tick(3000);
  save();
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('confirm-btn-primary').textContent).toBe(missing ? '重新创建' : '覆盖保存');
  expect(el('confirm-btn-secondary').textContent).toBe('另存为');
  click('confirm-btn-primary');
  await tick();
  expect(write).toHaveBeenCalledWith(path, '改过的草稿', 'LF', {
    saveMode: 'manual', allowCreate: missing, expectedFingerprint: missing ? null : 'a', ...(missing ? { createOnly: true } : {}),
  });
});

it('外部只换编码也刷新基准，手动保存沿用新换行符和版本', async () => {
  const { read, external, write } = await boot();
  read.mockResolvedValue({ ...disk, fingerprint: '外部', encoding: 'utf8-bom', eol: 'CRLF' });
  external();
  await tick();
  click('btn-source');
  edit('新内容');
  await tick(2200);
  expect(write).not.toHaveBeenCalled();
  save();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('转换并保存');
  click('confirm-btn-primary');
  await tick();
  expect(write).toHaveBeenCalledWith(path, '新内容', 'CRLF', { saveMode: 'manual', expectedFingerprint: '外部', allowCreate: false });
});

it('重建确认期间原文件重新出现时停止覆盖', async () => {
  const { read, write } = await boot({}, [{ path, content: '旧草稿', id: 'draft', savedAt: 1 }]);
  read.mockRejectedValueOnce('[MISSING] 原文件已移除');
  save();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('重新创建');
  click('confirm-btn-primary');
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('toast').textContent).toContain('重新出现');
});

it.each([false, true])('确认重建后写入时原文件重新出现，显示修改冲突，保留草稿且不自动重试（另存原路径：%s）', async saveAs => {
  const { bridge, read, write, external, draft } = await boot();
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(path);
  external('removed');
  read.mockRejectedValue('[MISSING] 原文件已不存在');
  write.mockRejectedValueOnce(new Error('[CONFLICT] 原文件已重新出现'));
  click('btn-source');
  edit('本地稿');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: saveAs }));
  await tick();
  click('confirm-btn-primary');
  await tick(3000);
  expect(write).toHaveBeenCalledWith(path, '本地稿', 'LF', {
    saveMode: 'manual', allowCreate: true, createOnly: true, expectedFingerprint: null,
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(el('external-change-banner').dataset.kind).toBe('modified');
  expect(el('external-change-banner').classList.contains('hidden')).toBe(false);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '本地稿', 'a');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
});

it.each(['单标签', '退出'])('时光机持续失败，%s可取消、重试或跳过留档，不重写正文', async mode => {
  const { write, exit, snap, destroy } = await boot();
  write.mockResolvedValue({ ...saved, snapshotStatus: 'failed' });
  snap.mockRejectedValue('时光机目录不可写');
  click('btn-source');
  edit('最新稿');
  const close = () => mode === '退出' ? exit() : document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  const first = close();
  await tick();
  expect(el('confirm-btn-primary').textContent).toBe('重试留档');
  expect(el('confirm-btn-secondary').textContent).toBe('不留档继续关闭');
  expect(el('confirm-btn-cancel').textContent).toBe('取消');
  click('confirm-btn-cancel');
  await tick(2);
  await first;
  expect(destroy).not.toHaveBeenCalled();
  expect(el('tabbar').textContent).toContain('a.md');
  const second = close();
  await tick();
  click('confirm-btn-primary');
  await tick(2);
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  expect(snap).toHaveBeenCalledTimes(3);
  expect(snap).toHaveBeenLastCalledWith(path, '最新稿', 'doc');
  click('confirm-btn-secondary');
  await tick(2);
  await second;
  expect(write).toHaveBeenCalledTimes(1);
  if (mode === '退出') expect(destroy).toHaveBeenCalledOnce();
  else expect(el('tabbar').textContent).not.toContain('a.md');
});

it('另存为时原文件和新文件都无法留档，仍保存并切换到新路径', async () => {
  const { write, read, bridge, snap, exit, destroy } = await boot();
  const target = '/notes/new.md';
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue(target);
  write.mockResolvedValue({ ...saved, snapshotStatus: 'failed' });
  snap.mockRejectedValue('无法留档');
  click('btn-source');
  edit('原文件终稿');
  await tick(2000);
  edit('新文件正文');
  read.mockRejectedValueOnce('读取文件失败: (os error 2)');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }));
  await tick();
  expect(write.mock.calls[1].slice(0, 2)).toEqual([target, '新文件正文']);
  expect(snap).toHaveBeenCalledWith(path, '原文件终稿', 'doc');
  expect(el('tabbar').textContent).toContain('new.md');
  expect(document.querySelector('.tab-dirty')).toBeNull();
  expect(el('toast').textContent).toContain('留档');
  const closing = exit();
  await tick();
  expect(snap).toHaveBeenLastCalledWith(target, '新文件正文', 'doc');
  click('confirm-btn-secondary');
  await closing;
  expect(destroy).toHaveBeenCalledOnce();
});

it.each(['恢复历史', '外部刷新'])('%s的同文备份不能抵消待补的正文快照', async mode => {
  const { write, read, bridge, snap, external, app } = await boot({ autoSave: false });
  write.mockResolvedValue({ ...saved, snapshotStatus: 'throttled' });
  snap.mockResolvedValue('unchanged');
  click('btn-source');
  edit('待留档');
  save();
  await tick();
  click('btn-source');
  if (mode === '恢复历史') {
    vi.spyOn(bridge, 'historyList').mockResolvedValue([{ ts: 1, size: 10 }]);
    vi.spyOn(bridge, 'historyRead').mockResolvedValue('替换稿');
    click('btn-history');
    await tick();
    click('btn-hist-restore');
  } else {
    read.mockResolvedValue({ ...disk, content: '替换稿', fingerprint: 'c' });
    external();
  }
  await tick();
  expect(app.getMarkdown()).toBe('替换稿');
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  if (mode === '恢复历史') click('confirm-btn-secondary');
  await tick();
  expect(snap.mock.calls).toEqual([[path, '待留档', 'backup'], [path, '待留档', 'doc']]);
});

it.each(['源码', '分屏'])('%s只改强调符号，富文本撤销不丢源码和草稿', async mode => {
  const { app, write, draft, clear } = await boot({}, [], 'utf8', '*文字*');
  if (mode === '源码') {
    click('btn-source');
    edit('_文字_');
    click('btn-source');
  } else {
    click('btn-split');
    edit('_文字_', 'split-source');
  }
  app.editor.editor.commands.insertContent('改');
  expect(app.editor.editor.commands.undo()).toBe(true);
  expect(app.getMarkdown()).toBe('_文字_');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  await tick(1500);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '_文字_', 'a');
  expect(clear).not.toHaveBeenCalled();
  await tick(500);
  expect(write).toHaveBeenCalledWith(path, '_文字_', 'LF', expect.objectContaining({ expectedFingerprint: 'a' }));
});

it.each(['primary', 'secondary'])('单标签确认期间原文件被删，选 %s 也保留标签和草稿', async choice => {
  const { app, external, draft, clear, write } = await boot({ autoSave: false });
  click('btn-source');
  edit('本地稿');
  await tick(1500);
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '本地稿', 'a');
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  expect(el('confirm-btn-secondary').textContent).toBe('不保存直接关闭');
  external('removed');
  click(`confirm-btn-${choice}`);
  await tick(2);
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(false);
  expect(el('tabbar').textContent).toContain('a.md');
  expect(app.getMarkdown()).toBe('本地稿');
  expect(write).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it.each(['primary', 'secondary'])('单标签选 %s 后补存快照时原文件被删，保留标签和草稿', async choice => {
  const { app, external, write, snap, clear, draft } = await boot({ autoSave: false });
  write.mockResolvedValue({ ...saved, snapshotStatus: 'failed' });
  let finish!: () => void;
  snap.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('saved'); }));
  click('btn-source');
  if (choice === 'secondary') {
    edit('已保存稿');
    save();
    await tick();
    clear.mockClear();
  }
  edit('本地稿');
  await tick(1500);
  expect(draft).toHaveBeenCalledOnce();
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click(`confirm-btn-${choice}`);
  await tick();
  expect(snap).toHaveBeenCalledWith(path, choice === 'primary' ? '本地稿' : '已保存稿', 'doc');
  external('removed');
  finish();
  await tick(2);
  expect(el('tabbar').textContent).toContain('a.md');
  expect(app.getMarkdown()).toBe('本地稿');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(clear).not.toHaveBeenCalled();
});

it('单标签保存后等留档时继续输入，留下标签和新草稿', async () => {
  const { app, write, snap, draft, clear } = await boot({ autoSave: false });
  write.mockResolvedValue({ ...saved, snapshotStatus: 'failed' });
  let finish!: () => void;
  snap.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('saved'); }));
  click('btn-source');
  edit('关闭前');
  document.querySelector<HTMLButtonElement>('.tab-close')!.click();
  await tick();
  click('confirm-btn-primary');
  await tick();
  expect(snap).toHaveBeenCalledWith(path, '关闭前', 'doc');
  clear.mockClear();
  edit('等待时的新输入');
  finish();
  await tick(1500);
  expect(el('tabbar').textContent).toContain('a.md');
  expect(app.getMarkdown()).toBe('等待时的新输入');
  expect(document.querySelector('.tab-dirty')).not.toBeNull();
  expect(draft).toHaveBeenCalledWith(expect.any(String), path, '等待时的新输入', 'b');
  expect(clear).not.toHaveBeenCalled();
});

it('设置读取失败时命令面板说明自动保存已暂停', async () => {
  await boot({ autoSave: false });
  vi.spyOn(await import('../../services/bridge'), 'wasSettingsLoadFailed').mockReturnValue(true);
  click('btn-cmd');
  edit('自动保存', 'cmd-input');
  expect(el('cmd-list').textContent).toContain('设置读取失败，本次暂停');
  expect(el('cmd-list').textContent).not.toContain('点击开启');
});

it('原文件读不到时不当作已删除，也不直接重建', async () => {
  const { read, write } = await boot({}, [{ path, content: '旧草稿', id: 'draft', savedAt: 1 }]);
  read.mockRejectedValue(new Error('权限不足'));
  save();
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(el('toast').textContent).toContain('权限不足');
});

it('插图失败时中止退出，恢复编辑，不会永久等待读取', async () => {
  const { app, exit, destroy } = await boot();
  click('btn-new-tab');
  let fail!: () => void;
  vi.stubGlobal('FileReader', class {
    onerror!: () => void;
    readAsDataURL() { fail = this.onerror; }
  });
  const view = app.editor.editor.view;
  const file = { name: 'a.png', type: 'image/png', arrayBuffer: async () => new ArrayBuffer(4) };
  view.props.handlePaste!.call(view, view, { clipboardData: { files: [file] }, preventDefault() {} } as unknown as ClipboardEvent, undefined!);
  const exiting = exit();
  await tick();
  expect(el('shell').inert).toBe(true);
  fail();
  await exiting;
  expect(destroy).not.toHaveBeenCalled();
  expect(el('shell').inert).toBe(false);
});

it.each(['auto', 'manual'] as const)('更新前取消保存，不启动 %s 安装', async mode => {
  const { bridge, write, destroy } = await boot({ autoSave: false });
  const updater = await import('../../services/updater');
  const install = vi.spyOn(updater, 'installAutoUpdate').mockResolvedValue(undefined);
  const download = vi.spyOn(bridge, 'downloadAndLaunchInstaller').mockResolvedValue('安装包');
  vi.spyOn(updater, 'checkForUpdates').mockResolvedValue({
    mode, hasUpdate: true, currentVersion: '1', latestVersion: '2', releaseName: '', releaseNotes: '新版本',
    publishedAt: '', htmlUrl: '', autoUpdate: {} as never, downloadUrl: 'https://example.org', assetName: 'test.exe',
  });
  click('btn-source');
  edit('正在编辑');
  click('btn-version');
  await tick();
  click('upd-primary');
  await tick();
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  click('confirm-btn-cancel');
  await tick();
  expect(install).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
  expect(el('shell').inert).toBe(false);
});

it('退出防重入，逐篇询问时迟到的 close 不串关，末篇取消保留全部草稿', async () => {
  const { exit, destroy, preventDefault, clear, draft } = await boot();
  click('btn-source');
  for (const text of ['前一篇', '后一篇']) { click('btn-new-tab'); edit(text); }
  await tick(1600);
  expect(draft).toHaveBeenCalledTimes(2);
  const first = exit();
  await exit();
  await tick();
  expect(preventDefault).toHaveBeenCalledTimes(2);
  expect(el('confirm-message').textContent).toContain('前一篇');
  click('confirm-btn-secondary');
  await tick(2);
  expect(el('confirm-message').textContent).toContain('后一篇');
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  click('confirm-btn-cancel');
  await first;
  expect(el('shell').inert).toBe(false);
  expect(clear).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
  const again = exit();
  await tick();
  click('confirm-btn-secondary');
  await tick(2);
  click('confirm-btn-secondary');
  await again;
  expect(clear).toHaveBeenCalledTimes(2);
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll('.tab-item')).toHaveLength(3);
});

it('关闭用退出保存，销毁窗口失败后恢复编辑和计时', async () => {
  const { write, destroy, exit } = await boot({ showReadingTime: false });
  expect(['stat-read', 'stat-read-sep'].every(id => el(id).classList.contains('hidden'))).toBe(true);
  const box = el('set-show-reading-time') as HTMLInputElement;
  box.checked = true;
  box.dispatchEvent(new Event('change'));
  expect(['stat-read', 'stat-read-sep'].some(id => el(id).classList.contains('hidden'))).toBe(false);
  destroy.mockRejectedValueOnce('失败');
  click('btn-source');
  edit('关闭');
  await exit();
  expect(write.mock.calls[0][3]?.saveMode).toBe('auto-close');
  expect(el('shell').inert).toBe(false);
  edit('继续');
  await tick(2000);
  expect(write.mock.calls[1][3]?.saveMode).toBe('auto');
});

it.each(['未输入', '已输入'])('R2HTML 外部解析失败后，%s的原表单仍可继续编辑', async state => {
  const { app, read, external, draft, exit, destroy } =
    await boot({ autoSave: false }, [], 'utf8', '<div>旧稿</div>\n');
  document.querySelector<HTMLButtonElement>('.raw-html-edit-btn')!.click();
  const input = document.querySelector<HTMLTextAreaElement>('.raw-html-source')!;
  if (state === '已输入') {
    input.value = '<div>未完成</div>';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const before = input.value;
  const md = await import('../../services/markdown');
  const parse = vi.spyOn(md, 'markdownToEditorHtml').mockImplementationOnce(() => {
    throw Error('解析器报错');
  });
  read.mockResolvedValueOnce({ ...disk, content: '外部' });
  external(); await tick();
  if (state === '已输入') {
    click('ext-btn-primary'); await tick();
  }
  expect(parse).toHaveBeenCalled();
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe(before);
  input.value = '<div>刚输入新稿</div>';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick(1800);
  expect(app.editor.hasPendingRawHtmlEdit()).toBe(true);
  expect(draft.mock.calls.at(-1)?.[2]).toContain('刚输入新稿');
  const closing = exit(); await tick(5);
  expect((el('confirm-dialog') as HTMLDialogElement).open).toBe(true);
  click('confirm-btn-cancel'); await tick(10);
  await closing;
  expect(destroy).not.toHaveBeenCalled();
});
