import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as publish from '../../services/publish';
import { handleExportDocx, handleExportHtml, handleExportPdf, bindPublishDialogEvents, initPublishDialog, openPublishDialog } from '../publishDialog';
import * as platform from '../../services/bridge';
import { bridge } from '../../services/bridge';
import { $ } from '../dom';

const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const toast = vi.fn();
let tab: { id: string; title: string; path: null };
let dialog: HTMLDialogElement;
let copy: HTMLButtonElement;
beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  dialog = $('publish-dialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  copy = $('btn-pub-copy');
  tab = { id: 'A', title: '原稿', path: null };
  vi.spyOn(publish, 'renderQuoteCard').mockReturnValue({ truncated: false });
  vi.spyOn(publish, 'copyRichHtml').mockResolvedValue(true);
  initPublishDialog({ getActiveTab: () => tab, getMarkdown: () => tab.title, getEditorDom: () => null,
    isSourceMode: () => true, getSelectionText: () => '', getEditorText: () => '', getEditorJson: () => ({}),
    getFallbackSkin: () => 'porcelain', showToast: toast });
  bindPublishDialogEvents();
});
afterEach(() => {
  dialog.close();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
it.each([['Word', handleExportDocx], ['HTML', handleExportHtml], ['Windows PDF', handleExportPdf]] as const)(
  '%s 取消保存无提示，选择器异常仅提示重试', async (_, run) => {
    vi.spyOn(platform, 'isTauri').mockReturnValue(true);
    vi.spyOn(platform, 'isMac').mockReturnValue(false);
    const pick = vi.spyOn(bridge, 'pickSaveFile').mockResolvedValueOnce(null).mockResolvedValueOnce('')
      .mockRejectedValueOnce(new Error('INTERNAL_ERROR'));
    const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
    const pdf = vi.spyOn(bridge, 'exportPdf').mockResolvedValue('文章.pdf');
    toast.mockClear();
    await run();
    await run();
    expect(toast).not.toHaveBeenCalled();
    await run();
    expect(pick).toHaveBeenCalledTimes(3);
    expect(toast).toHaveBeenCalledExactlyOnceWith('无法打开保存窗口，请重试');
    expect(write).not.toHaveBeenCalled();
    expect(pdf).not.toHaveBeenCalled();
  });
it('保存 Word 只提示结果，导出失败不显示内部异常', async () => {
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('文章.docx');
  vi.spyOn(publish, 'exportDocxBytes').mockResolvedValue(new Uint8Array());
  const write = vi.spyOn(bridge, 'writeBinaryFile').mockResolvedValue(undefined);
  await handleExportDocx();
  expect(toast).toHaveBeenLastCalledWith('Word 文档已保存');
  const error = new Error('INTERNAL_ERROR');
  write.mockRejectedValue(error);
  await handleExportDocx();
  expect(toast).toHaveBeenLastCalledWith('Word 文档未保存，请检查保存位置后重试');
  await handleExportHtml();
  expect(toast).toHaveBeenLastCalledWith('网页未保存，请检查保存位置后重试');
  vi.spyOn(publish, 'buildPrintHtml').mockRejectedValue(error);
  await handleExportPdf();
  expect(toast).toHaveBeenLastCalledWith('无法打印，请检查系统打印设置后重试');
});
it('Windows 导出 PDF 失败后隐藏进度框，提示检查保存位置', async () => {
  vi.spyOn(platform, 'isTauri').mockReturnValue(true);
  vi.spyOn(platform, 'isMac').mockReturnValue(false);
  vi.spyOn(bridge, 'pickSaveFile').mockResolvedValue('文章.pdf');
  vi.spyOn(bridge, 'onExportProgress').mockRejectedValue(new Error('INTERNAL_ERROR'));
  const progress = $<HTMLDialogElement>('progress-dialog');
  progress.showModal = () => { progress.open = true; };
  progress.close = () => { progress.open = false; };
  await handleExportPdf();
  expect(progress.open).toBe(false);
  expect(toast).toHaveBeenLastCalledWith('PDF 文件未保存，请检查保存位置后重试');
});
function pendingArticles() {
  const jobs: Array<{ signal?: AbortSignal; markdown: string; resolve: (article: publish.PlatformArticle) => void }> = [];
  vi.spyOn(publish, 'buildPlatformArticle').mockImplementation((markdown, _platform, _theme, signal) =>
    new Promise<publish.PlatformArticle>(resolve => jobs.push({ signal, markdown, resolve })));
  return jobs;
}
function article(plain: string, diagramFallbackCount = 0) {
  return { plain, html: `<p>${plain}</p>`, localImgCount: 0, refCount: 0, diagramFallbackCount };
}

it('首次打开普通文章同步启用复制，异步稿件清空旧内容并提示降级', async () => {
  openPublishDialog();
  expect($('pub-preview').textContent).toContain('原稿');
  expect(copy.disabled).toBe(false);
  const jobs = pendingArticles();
  $('pub-theme').dispatchEvent(new Event('change'));
  expect(copy.disabled).toBe(true);
  expect($('pub-preview').textContent).toBe('正在准备图表…');
  copy.click();
  expect(publish.copyRichHtml).not.toHaveBeenCalled();
  jobs[0].resolve(article('完成', 2));
  await Promise.resolve();
  expect(toast).toHaveBeenCalledWith('有 2 张图没画出来，已保留源码');
  copy.click();
  expect(publish.copyRichHtml).toHaveBeenCalledWith($('pub-preview').innerHTML, '完成');
});

it('切文档后主题和平台均使用原稿，旧任务不能启用新按钮', async () => {
  const jobs = pendingArticles();
  openPublishDialog();
  tab = { id: 'B', title: '另一篇', path: null };
  for (const id of ['pub-theme', 'pub-platform']) {
    const select = $<HTMLSelectElement>(id);
    select.selectedIndex = 1;
    select.dispatchEvent(new Event('change'));
  }
  expect(jobs.map(job => job.markdown)).toEqual(['原稿', '原稿', '原稿']);
  for (const job of jobs.slice(0, 2)) {
    expect(job.signal?.aborted).toBe(true);
    job.resolve(article('旧内容'));
  }
  await Promise.resolve();
  expect(copy.disabled).toBe(true);
  jobs[2].resolve(article('新内容'));
  await Promise.resolve();
  expect($('pub-preview').textContent).toBe('新内容');
  expect(copy.disabled).toBe(false);
});

it('关闭再打开后忽略迟到的旧结果', async () => {
  const jobs = pendingArticles();
  openPublishDialog();
  dialog.close();
  expect(jobs[0].signal?.aborted).toBe(true);
  openPublishDialog();
  jobs[1].resolve(article('新稿'));
  jobs[0].resolve(article('旧稿'));
  await Promise.resolve();
  expect($('pub-preview').textContent).toBe('新稿');
});

it('异步准备意外失败仍可复制原稿', async () => {
  vi.spyOn(publish, 'buildPlatformArticle').mockReturnValue(Promise.reject(new Error('转换失败')));
  openPublishDialog();
  await Promise.resolve();
  expect(copy.disabled).toBe(false);
  expect($('pub-preview').textContent).toContain('原稿');
});
