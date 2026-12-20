// 发布工作台：一稿多发复制、金句卡片与 Word / PDF / HTML 导出
// 只通过 initPublishDialog 注入的 getter 访问编辑器，不反向依赖 main.ts

import { bridge, isMac, isTauri } from '../services/bridge';
import {
  buildPlatformHtml,
  buildPrintHtml,
  buildStandaloneHtml,
  copyRichHtml,
  exportDocxBytes,
  renderQuoteCard,
  type PublishPlatform,
  type PublishThemeKey,
} from '../services/publish';
import { SKINS, migrateSkinId, type SkinId } from '../styles/skins';
import { $ } from './dom';

export type PublishTab = 'wechat' | 'card' | 'export';

export interface PublishDialogDeps {
  getMarkdown: () => string;
  getActiveTab: () => { id?: string; title: string; path: string | null };
  getSelectionText: () => string;
  getEditorText: () => string;
  getEditorJson: () => Parameters<typeof exportDocxBytes>[0];
  getEditorDom: () => HTMLElement | null;
  isSourceMode: () => boolean;
  getFallbackSkin: () => SkinId | undefined;
  showToast: (msg: string) => void;
}

let deps: PublishDialogDeps | null = null;

function d(): PublishDialogDeps {
  if (!deps) throw new Error('发布弹窗尚未初始化');
  return deps;
}

export function initPublishDialog(next: PublishDialogDeps): void {
  deps = next;
}

function renderCardSkinPicker(activeCardSkin: SkinId): void {
  const picker = $('card-skin-picker');
  const hidden = $<HTMLInputElement>('card-skin');
  const safeSkin = migrateSkinId(activeCardSkin);
  hidden.value = safeSkin;
  picker.innerHTML = '';
  for (const s of SKINS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const on = s.id === safeSkin;
    btn.className = `card-skin-opt${on ? ' active' : ''}`;
    btn.dataset.cardSkin = s.id;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(on));
    btn.title = `${s.name} · ${s.desc}`;
    btn.innerHTML = `<span class="card-skin-swatch" style="background:linear-gradient(135deg, ${s.preview.bg} 50%, ${s.preview.accent} 50%)"></span><span>${s.name}</span>`;
    btn.addEventListener('click', () => {
      hidden.value = s.id;
      picker.querySelectorAll<HTMLElement>('.card-skin-opt').forEach((b) => {
        const active = b.dataset.cardSkin === s.id;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', String(active));
      });
      refreshCardCanvas();
    });
    picker.appendChild(btn);
  }
}

export function switchPublishTab(name: PublishTab): void {
  document.querySelectorAll('.ptab').forEach((btn) => {
    const active = (btn as HTMLElement).dataset.pub === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('pub-pane-wechat').classList.toggle('hidden', name !== 'wechat');
  $('pub-pane-card').classList.toggle('hidden', name !== 'card');
  $('pub-pane-export').classList.toggle('hidden', name !== 'export');
}

function captureDocument(includeDom = false) {
  const { id, title, path } = d().getActiveTab();
  const markdown = d().getMarkdown();
  // 富文本打印需要保留公式和代码高亮，不能在选择保存位置后再读编辑器。
  const editorDom = includeDom && !d().isSourceMode() ? d().getEditorDom()?.cloneNode(true) as HTMLElement : null;
  return { tabId: id, title, filePath: path, markdown, editorDom };
}

type PublishDocument = ReturnType<typeof captureDocument>;
let preview: (PublishDocument & { article: ReturnType<typeof platformArticle> }) | null = null;

function exportDocument(includeDom = false): PublishDocument {
  // 命令面板也能直接导出，关闭发布窗口后不能继续用上一次预览。
  return $<HTMLDialogElement>('publish-dialog').open && preview ? preview : captureDocument(includeDom);
}

// 发布预览和富文本复制使用同一份内联样式，避免平台过滤伪元素后丢失引号。
function platformArticle(markdown: string) {
  const platform = $<HTMLSelectElement>('pub-platform').value as PublishPlatform;
  const themeKey = $<HTMLSelectElement>('pub-theme').value as PublishThemeKey;
  const result = buildPlatformHtml(markdown, platform, themeKey);
  const tpl = document.createElement('template');
  tpl.innerHTML = result.html;
  tpl.content.querySelectorAll<HTMLElement>('h2, blockquote').forEach((el) => {
    el.style.removeProperty('border-left');
    el.style.removeProperty('padding-left');
    if (el.tagName !== 'BLOCKQUOTE') return;
    el.style.cssText = 'margin:1.4em 1.8em;color:#526071';
    const mark = document.createElement('span');
    mark.style.cssText = 'float:left;margin-left:-.72em;color:#a2acb8;font:2em/1 Georgia,serif';
    mark.textContent = '“';
    el.prepend(mark);
  });
  return { ...result, html: tpl.innerHTML };
}

function refreshPublishPreview(doc: PublishDocument): void {
  const article = platformArticle(doc.markdown);
  $('pub-preview').innerHTML = article.html;
  preview = { ...doc, article };
}

function refreshCardCanvas(): void {
  const { truncated } = renderQuoteCard(
    $<HTMLCanvasElement>('card-canvas'),
    $<HTMLTextAreaElement>('card-text').value,
    $<HTMLInputElement>('card-author').value,
    $<HTMLInputElement>('card-skin').value
  );
  let hint = document.getElementById('card-length-hint');
  if (!hint) {
    hint = document.createElement('small');
    hint.id = 'card-length-hint';
    hint.setAttribute('role', 'status');
    $('card-text').after(hint);
  }
  hint.hidden = !truncated;
  hint.textContent = truncated ? '文字较长，卡片已自动精简显示。' : '';
}

export function openPublishDialog(initialTab: PublishTab = 'wechat', seedText?: string): void {
  const dlg = $<HTMLDialogElement>('publish-dialog');
  switchPublishTab(initialTab);
  const doc = captureDocument(true);
  refreshPublishPreview(doc);

  const cardTextEl = $<HTMLTextAreaElement>('card-text');
  const cardAuthorEl = $<HTMLInputElement>('card-author');
  const selected = seedText || d().getSelectionText();
  const fallback = d().getEditorText().split('\n').find((l) => l.trim().length > 8) || '';
  cardTextEl.value = (selected || fallback).trim();
  cardAuthorEl.value = `《${doc.title.replace(/\.[^.]+$/, '')}》`;
  renderCardSkinPicker(migrateSkinId(document.documentElement.dataset.skin || d().getFallbackSkin()));
  refreshCardCanvas();

  dlg.showModal();
}

export async function handleExportDocx(): Promise<void> {
  const tab = exportDocument();
  const defName = tab.title.replace(/\.[^.]+$/, '') + '.docx';
  const picked = await bridge.pickSaveFile(defName, 'Word 文档', ['docx']);
  if (!picked && isTauri()) return;
  try {
    const bytes = await exportDocxBytes(tab.markdown, tab.filePath);
    await bridge.writeBinaryFile(picked || defName, bytes);
    d().showToast('Word (.docx) 导出完成，无需 Pandoc！');
  } catch (err) {
    d().showToast(`导出 Word 失败: ${err}`);
  }
}

export function showExportProgress(title: string, percent: number, text: string): void {
  const dlg = $<HTMLDialogElement>('progress-dialog');
  $('prog-title').textContent = title;
  $('prog-text').textContent = text;
  const pct = Math.max(0, Math.min(100, Math.round(percent)));
  $('prog-fill').style.width = `${pct}%`;
  $('prog-pct').textContent = `${pct}%`;
  if (!dlg.open) dlg.showModal();
}

export function hideExportProgress(): void {
  const dlg = $<HTMLDialogElement>('progress-dialog');
  if (dlg.open) dlg.close();
}

let cleanupPrint: (() => void) | null = null;

// 系统打印读取整个页面。打印期间只显示快照，编辑器仍可正常切换标签。
async function printSnapshot(tab: PublishDocument): Promise<void> {
  const html = await buildPrintHtml(tab.title, tab.markdown, tab.filePath, tab.editorDom);
  const page = new DOMParser().parseFromString(html, 'text/html');
  const sheet = document.createElement('section');
  sheet.id = 'publish-print';
  const style = document.createElement('style');
  style.media = 'print';
  style.textContent = page.head.querySelector('style')?.textContent ?? '';
  sheet.append(style, ...page.body.childNodes);
  cleanupPrint?.();
  document.body.append(sheet);
  document.body.classList.add('printing-article');
  const cleanup = () => {
    window.clearTimeout(timeout);
    window.removeEventListener('afterprint', cleanup);
    sheet.remove();
    document.body.classList.remove('printing-article');
    cleanupPrint = null;
  };
  cleanupPrint = cleanup;
  // 部分系统打印窗口取消后不会发出结束事件。
  const timeout = window.setTimeout(cleanup, 120_000);
  window.addEventListener('afterprint', cleanup, { once: true });
  try {
    await Promise.all([...sheet.querySelectorAll('img')].map(img => img.decode?.().catch(() => {})));
    if (sheet.isConnected) window.print();
  } catch (err) {
    if (cleanupPrint === cleanup) cleanup();
    throw err;
  }
}

export async function handleExportPdf(): Promise<void> {
  const tab = exportDocument(true);
  const pubDlg = $<HTMLDialogElement>('publish-dialog');
  if (pubDlg.open) pubDlg.close();

  // macOS 无 Windows 专属的离屏 WebView2 打印能力，改走系统打印面板另存 PDF
  if (isMac() || !isTauri()) {
    if (isMac()) d().showToast('请在打印窗口左下角选择「PDF → 存储为 PDF」（建议取消页眉页脚）');
    try {
      await printSnapshot(tab);
    } catch (err) {
      d().showToast(`PDF 导出失败: ${err}`);
    }
    return;
  }

  const defName = tab.title.replace(/\.[^.]+$/, '') + '.pdf';
  // 先选保存路径，再开进度框：取消时不闪进度条，保存框也不遮挡进度框
  const picked = await bridge.pickSaveFile(defName, 'PDF 文档', ['pdf']);
  if (!picked && isTauri()) return;

  showExportProgress('正在导出 PDF', 12, '正在整理正文、代码高亮与公式…');
  let unlisten: (() => void) | null = null;
  try {
    unlisten = await bridge.onExportProgress((p) => {
      showExportProgress('正在导出 PDF', p.percent, p.text);
    });
    await new Promise((r) => setTimeout(r, 40));
    const html = await buildPrintHtml(tab.title, tab.markdown, tab.filePath, tab.editorDom);
    await bridge.exportPdf(html, picked || defName);
    showExportProgress('正在导出 PDF', 100, 'PDF 导出完成');
    await new Promise((r) => setTimeout(r, 260));
    const name = (picked || defName).replace(/\\/g, '/').split('/').pop() || defName;
    d().showToast(`无页眉页脚 PDF 已保存：${name}`);
  } catch (err) {
    d().showToast(`PDF 导出失败: ${err}`);
  } finally {
    hideExportProgress();
    unlisten?.();
  }
}

export async function handleExportHtml(): Promise<void> {
  const tab = exportDocument();
  const defName = tab.title.replace(/\.[^.]+$/, '') + '.html';
  const picked = await bridge.pickSaveFile(defName, 'HTML 网页', ['html']);
  if (!picked && isTauri()) return;
  try {
    const html = await buildStandaloneHtml(tab.title, tab.markdown, tab.filePath);
    await bridge.writeBinaryFile(picked || defName, new TextEncoder().encode(html));
    d().showToast('单文件 HTML 导出完成');
  } catch (err) {
    d().showToast(`导出 HTML 失败: ${err}`);
  }
}

/** 绑定发布弹窗内全部交互（main 的 bindEvents 调用一次） */
export function bindPublishDialogEvents(): void {
  document.querySelectorAll<HTMLElement>('.ptab').forEach((btn) => {
    btn.addEventListener('click', () => switchPublishTab(btn.dataset.pub as PublishTab));
  });
  document.querySelectorAll<HTMLElement>('[data-pub-width]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.pubWidth === 'mobile' ? 'mobile' : 'desktop';
      document.querySelectorAll<HTMLElement>('[data-pub-width]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      $('pub-preview').classList.toggle('is-mobile', mode === 'mobile');
    });
  });
  const dialog = $<HTMLDialogElement>('publish-dialog');
  dialog.addEventListener('close', () => {
    if (!dialog.open) preview = null;
  });
  const sameTab = () => {
    if (!preview) return false;
    const active = d().getActiveTab();
    return preview.tabId != null ? preview.tabId === active.id
      : active.id == null && preview.filePath === active.path && preview.title === active.title;
  };
  // main.ts 在排版后触发平台 change。切换标签后不能让排版按钮改到另一篇。
  $('btn-cn-fix')?.addEventListener('click', (event) => {
    if (sameTab()) return;
    event.stopImmediatePropagation();
    d().showToast('当前文档已切换，请重新打开发布窗口后再整理排版');
  }, true);
  $('pub-platform').addEventListener('change', () => {
    if (preview) refreshPublishPreview(sameTab() ? captureDocument(true) : preview);
  });
  $('pub-theme').addEventListener('change', () => {
    if (preview) refreshPublishPreview(preview);
  });
  $('btn-pub-copy').addEventListener('click', async () => {
    if (!preview) return;
    const res = preview.article;
    const ok = await copyRichHtml(res.html, res.plain);
    if (!ok) {
      d().showToast('复制失败，请重试');
      return;
    }
    const extra = res.refCount ? `（含 ${res.refCount} 个文末外链脚注）` : '';
    d().showToast(`已复制，可直接到目标平台粘贴${extra}`);
  });

  // 金句卡片实时绘制与导出
  ['card-text', 'card-author', 'card-skin'].forEach((id) => {
    $(id).addEventListener('input', refreshCardCanvas);
    $(id).addEventListener('change', refreshCardCanvas);
  });
  $('btn-card-copy').addEventListener('click', async () => {
    const canvas = $<HTMLCanvasElement>('card-canvas');
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      d().showToast('高清金句卡片已复制到剪贴板！');
    } catch {
      d().showToast('当前环境不支持剪贴板写图，请点「保存 PNG」');
    }
  });
  $('btn-card-save').addEventListener('click', async () => {
    if (!preview) return;
    const defName = `${preview.title.replace(/\.[^.]+$/, '')}-金句卡片.png`;
    const canvas = $<HTMLCanvasElement>('card-canvas');
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) return;
    const picked = await bridge.pickSaveFile(defName, 'PNG 图片', ['png']);
    if (!picked && isTauri()) return;
    await bridge.writeBinaryFile(picked || defName, new Uint8Array(await blob.arrayBuffer()));
    d().showToast('高清金句卡片 PNG 已保存');
  });

  $('btn-export-docx').addEventListener('click', () => void handleExportDocx());
  $('btn-export-html').addEventListener('click', () => void handleExportHtml());
  $('btn-export-pdf').addEventListener('click', () => void handleExportPdf());
}
