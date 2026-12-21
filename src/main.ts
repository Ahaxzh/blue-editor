// Blue Editor 主控入口：标签页、文件读写、排版与各 UI 模块总装

import 'katex/dist/katex.min.css';
import './styles/themes.css';
import './styles/app.css';

import { createBlueEditor } from './editor/createEditor';
import { refreshLineBreakDisplay } from './editor/extensions';
import {
  bridge,
  isMac,
  isTauri,
  isWindows,
  resolveImageDisplaySrc,
  wasSettingsLoadFailed, type SaveMode, type ReadFileResp,
  type AppSettings, type DraftRecord,
} from './services/bridge';
import {
  DEFAULT_SIDEBAR_WIDTH, clampSidebarPreference, normalizeSidebarPane, sidebarDragPreference,
  type SidebarPane, type SidebarOptions,
} from './ui/sidebarState';
import { editorJsonToMarkdown, matchSourceBlocks, renderSplitPreview, serializeWithLines, type PreviewAnchor } from './services/markdown';
import { attachSplitResizer, createSplitScroll } from './ui/splitScroll';
import { prepareSplitDiagrams, type SplitDiagrams } from './ui/splitDiagrams';
import { checkDiagramDate, scheduleDiagramThemeRead } from './services/mermaidTheme';
import { createImmersivePeek, extractPeekTargets, type PeekTarget } from './ui/immersivePeek';
import { sourceMirror } from './ui/sourceMirror';
import { applyCnTypographyToEditor, countDocumentWords } from './services/typography';
import { iconSvg } from './utils/icons';
import { showConfirmDialog, showInputDialog } from './ui/dialogs';
import { $ } from './ui/dom';
import {
  bindExternalChangeBanner,
  handleExternalFileChange,
  initExternalSync,
  invalidateExternalReload,
  refreshExternalBanner,
  releaseWatch,
  retainWatch,
  showExternalConflictDiff, type SyncTab,
  type ExternalSyncDeps,
} from './ui/externalSync';
import {
  bindFileTreeEvents,
  deleteTreeItem,
  getSelectedTree,
  getWorkspaceDir,
  hasWorkspaceDir,
  restoreWorkspaceDir,
  highlightCurrentInTree,
  initFileTree, invalidateAssetParent,
  refreshFileTree,
  setWorkspaceDir,
  startInlineTreeRename,
  type FileTreeDeps,
} from './ui/fileTree';
import {
  bindFindAndCmdEvents,
  initFindAndCmd,
  isFindBarFocused,
  revealSearchHit,
  openCmdPalette,
  openFindBar,
  resetFindHits,
  selectSourceRange,
  type FindCmdDeps,
} from './ui/findAndCmd';
import {
  bindHelpDialogEvents,
  initHelpDialog,
  openHelpDialog,
} from './ui/helpDialog';
import {
  bindHistoryDialogEvents,
  initHistoryDialog,
  invalidateHistoryDialog,
  openHistoryDialog,
} from './ui/historyDialog';
import {
  bindPublishDialogEvents,
  initPublishDialog,
  openPublishDialog,
  refreshPublishLineBreaks,
} from './ui/publishDialog';
import {
  applyShowReadingTime, bindSettingsDialogEvents, setSoftLineBreaks, syncSoftLineBreaksControls,
  initSettingsDialog,
  openSettingsDialog,
  setCachedAppVersion,
  type SettingsDialogDeps,
} from './ui/settingsDialog';
import {
  applyShowPublishButton,
  applySkin,
  bindCustomCssControls,
  bindSkinControls,
  bootstrapAppearance,
  initSkinEngine,
  resetCustomAppearance,
  sampleWindowChrome,
  setThemeMode,
  toggleLightDarkSkin,
  type SkinEngineDeps,
} from './ui/skinEngine';
import {
  bindUpdateDialogEvents,
  checkUpdatesSilently,
  fmtVer,
  initUpdateDialog,
  openUpdateDialog,
} from './ui/updateDialog';
import { initNativeFileDrop } from './ui/nativeFileDrop';
import { presentToast } from './ui/projectShare';
import { basename, dirname, isSamePath, resolveLocalPath } from './ui/paths';
import type { DocTab as BaseTab } from './ui/types';
import { deferToDialog, sourcePlainText, sourceSelectionText, syncTabSnapshot } from './ui/tabSafety';
import { WELCOME_MD } from './ui/welcome';
import {
  chooseActiveTab, createSessionSaver, isMissingFileError, normalizeSession, readSessionFiles, readWithTimeout,
  restoreSetting, shouldSaveAfterRestore, type ReadResult,
} from './ui/session';

// ---------- 全局状态 ----------
let settings: AppSettings = {};
let bootReady = false;
let isSessionOwner = false;
const pendingExternalFiles: string[] = [];
let settingWrite = Promise.resolve();
let settingRevision = 0;
const sessionSaver = createSessionSaver(async session => {
  if (!bootReady || !isSessionOwner || settings.restoreSession !== true) return false;
  const revision = settingRevision;
  const saved = await bridge.sessionSave(session);
  if (saved && revision === settingRevision) settings.lastSession = session;
  return saved;
});

function onSessionChange(): void {
  if (!bootReady || !isSessionOwner || settings.restoreSession !== true) return;
  sessionSaver.schedule(normalizeSession({
    workspaceDir: getWorkspaceDir(), files: tabs.map(tab => tab.path), activePath: getActiveTab()?.path,
  }));
}

function onRestoreSessionChange(on: boolean): void {
  const revision = ++settingRevision;
  const patch = restoreSetting(on);
  Object.assign(settings, patch);
  sessionSaver.cancel();
  settingWrite = settingWrite.then(async () => {
    await bridge.settingsSet(patch);
    if (on && revision === settingRevision && bootReady && isSessionOwner) {
      onSessionChange();
      await sessionSaver.flush();
    }
  }).catch(() => showToast('没能保存会话设置，请重试'));
}

async function flushSessionSave(): Promise<void> {
  await settingWrite;
  await sessionSaver.flush();
}

type DocTab = SyncTab & {
  editRevision: number;
  savedContent: string;
  decoding?: Pick<ReadFileResp, 'fingerprint' | 'hadErrors'>;
  savedDoc?: typeof blueEd.editor.state.doc;
  editorLoadedSource?: string;
  editorLoadedDoc?: typeof blueEd.editor.state.doc;
  currentDoc?: typeof blueEd.editor.state.doc;
  recoveredFromDraft?: boolean;
  autoTimer?: number;
  autoFailed?: boolean;
  fileBusy?: boolean;
  writing?: boolean;
  draftId?: string;
  draftQueue?: Promise<void>;
};
let tabs: DocTab[] = [];
let isClosingWindow = false;
let closingTab: DocTab | null = null;
let fileChanges = 0;
const draftWrites = new Set<Promise<void>>();
let activeTabId = '';
let sourceMode = false;
let splitOpen = false;
let immersiveMode = false;
let focusMode = false;
let typewriterMode = false;
// 草稿防抖按标签独立计时，快速切标签不会互相顶掉未落盘的草稿
const draftTimers = new Map<string, { idle: number; deadline: number }>();
function showToast(msg: string): void {
  presentToast($('toast'), msg);
}

function getActiveTab(): DocTab | null {
  return activeTabId ? tabs.find((t) => t.id === activeTabId) ?? null : null;
}

// ---------- 初始化编辑器 ----------
const getSoftLineBreaks = () => settings.softLineBreaks !== false;
const blueEd = createBlueEditor({
  getSoftLineBreaks,
  element: $('editor-mount'),
  scrollContainer: $('wysiwyg-scroll'),
  slashMenuEl: $('slash-menu'),
  tableBarEl: $('table-bar'),
  bubbleBarEl: $('bubble-bar'),
  getDocPath: () => getActiveTab()?.path || null,
  getTabId: () => activeTabId,
  canInsertImage: () => !isClosingWindow && !closingTab && !sourceMode,
  getAssetOptions: () => ({ assetDirMode: settings.assetDirMode ?? 'per-doc', assetDirName: settings.assetDirName || 'assets' }),
  onSharedAsset: invalidateAssetParent,
  isTypewriter: () => typewriterMode,
  isFocusMode: () => focusMode,
  onChange: () => {
    const tab = getActiveTab();
    if (!tab) return;
    recordEdit(tab, false);
  },
  onSelectionChange: () => {},
  onOpenCard: (text) => openPublishDialog('card', text),
  onOpenLink: (href) => void handleOpenLink(href),
  onToast: showToast,
});

const splitScroll = createSplitScroll(['wysiwyg-scroll', 'source-editor', 'split-source', 'split-preview'].map(id => $(id)), blueEd.cancelScroll);
let original: { doc: typeof blueEd.editor.state.doc; markdown: string } | undefined;

function recordLoadedSource(markdown: string) {
  const doc = blueEd.editor.state.doc;
  original = { doc, markdown };
  const tab = getActiveTab();
  if (!tab) return;
  tab.editorLoadedDoc = doc;
  tab.editorLoadedSource = markdown;
  if (markdown === tab.savedContent) tab.savedDoc = doc;
}

function loadRichText(markdown: string, scrollTop = 0) {
  const ms = blueEd.setMarkdown(markdown, scrollTop);
  recordLoadedSource(markdown);
  return ms;
}

// 撤销整篇替换时，编辑器会重建根节点，但会复用原有的段落。
const restoredSources = new WeakMap<typeof blueEd.editor.state.doc, NonNullable<typeof original>>();
function rememberSource(markdown: string): void {
  const doc = blueEd.editor.state.doc;
  if (doc.firstChild) restoredSources.set(doc.firstChild, { doc, markdown });
}
let serialized: ReturnType<typeof serializeWithLines> | undefined;
let serializedDoc: typeof blueEd.editor.state.doc | undefined;
function richSnapshot() {
  const doc = blueEd.editor.state.doc;
  if (doc !== serializedDoc) {
    serialized = serializeWithLines(blueEd.editor.getJSON());
    serializedDoc = doc;
  }
  return serialized!;
}

const panes = $('panes');
const richScroll = $('wysiwyg-scroll');
const primarySource = $<HTMLTextAreaElement>('source-editor');
const splitSource = $<HTMLTextAreaElement>('split-source');
const peekHost = $('immersive-peek-host');
const peekTrigger = $('btn-peek-chapter');
let lastSource: HTMLTextAreaElement | null = null;
function currentSource() {
  return sourceMode ? primarySource : splitOpen && lastSource === splitSource ? splitSource : null;
}
function capturePlace() {
  const src = currentSource();
  const { doc, selection } = blueEd.editor.state;
  return { id: activeTabId, doc, selection, src, start: src?.selectionStart ?? 0 };
}
function lineStarts(text: string) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}
// 无标题时按段落查找。源码切回后按原行号匹配，重复的段落按出现顺序找。
function resolvePeekIndex(targets: PeekTarget[]) {
  const src = currentSource();
  let current = -1;
  if (src) {
    const pos = src.selectionDirection === 'backward' ? src.selectionStart : src.selectionEnd;
    const line = src.value.slice(0, pos).split('\n').length - 1;
    for (const t of targets) if (t.sourceLine <= line) current = t.index;
    return current;
  }
  const { doc, selection } = blueEd.editor.state;
  if (targets.some(t => t.headingPos == null)) {
    const lines = original?.doc === doc ? matchSourceBlocks(original.markdown, blueEd.editor.getJSON()) : richSnapshot().blockLines;
    const byLine = new Map(lines.map(b => [b.line, b.index]));
    const positions: number[] = [], candidates: number[] = [];
    doc.forEach((node, pos, index) => {
      positions.push(pos);
      if (node.type.name === targets[0].kind && node.textContent.trim()) candidates.push(index);
    });
    for (const t of targets) t.headingPos ??= positions[byLine.get(t.sourceLine) ?? candidates[t.index]];
  }
  for (const t of targets) if (t.headingPos != null && t.headingPos <= selection.head) current = t.index;
  return current;
}
function jumpPeek(target: PeekTarget) {
  const src = currentSource();
  if (!src) {
    if (target.headingPos != null) blueEd.scrollToPos(target.headingPos);
    return;
  }
  const pos = lineStarts(src.value)[target.sourceLine] ?? src.value.length;
  selectSourceRange(pos, pos, src);
}
const immersivePeek = createImmersivePeek({
  container: peekHost, trigger: peekTrigger, getMarkdown: getCurrentMarkdown,
  getHeadings: () => currentSource() ? [] : blueEd.getHeadings(),
  getCurrentTargetIndex: resolvePeekIndex, onJump: jumpPeek,
});
const togglePeek = () => {
  if (!composing && !blueEd.editor.view.composing) immersivePeek.toggleQuickMenu();
};

// 舞台向两侧展开，排版容器保留侧栏占用的宽度。整栏只平移，不逐帧改变折行位置。
let slide: Animation | undefined;
function toggleImmersive() {
  if (composing || blueEd.editor.view.composing) return;
  const place = capturePlace();
  const left = panes.getBoundingClientRect().left;
  slide?.cancel();
  blueEd.cancelScroll();
  const anchorY = () => place.src ? sourceMirror(place.src).offset(place.start) - place.src.scrollTop
    : blueEd.editor.view.coordsAtPos(place.selection.from).top;
  const y = anchorY();
  immersiveMode = !immersiveMode;
  document.body.classList.toggle('immersive-mode', immersiveMode);
  $('sidebar').inert = immersiveMode;
  const label = immersiveMode ? '退出沉浸' : '沉浸';
  $('btn-immersive').querySelector('span')!.textContent = label;
  $('btn-immersive').setAttribute('aria-label', label);
  const correct = () => {
    if (place.id !== activeTabId || place.doc !== blueEd.editor.state.doc || currentSource() !== place.src) return;
    const delta = anchorY() - y;
    if (Math.abs(delta) > .01) (place.src ?? richScroll).scrollTop += delta;
  };
  correct();
  const dx = left - panes.getBoundingClientRect().left;
  syncStage();
  if (dx && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    slide = panes.animate([{ transform: `translateX(${dx}px)` }, { transform: 'translateX(0)' }],
      { duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    slide.onfinish = () => { syncStage(); blueEd.refreshFloatingTools(); };
  } else blueEd.refreshFloatingTools();
  const scroll = place.src ?? richScroll;
  const top = scroll.scrollTop;
  requestAnimationFrame(() => { if (scroll.scrollTop === top) correct(); });
}
function setImmersiveWing(wing: 'mist' | 'desk', persist = true) {
  settings.immersiveWing = document.documentElement.dataset.immersiveWing = wing;
  document.querySelectorAll<HTMLElement>('[data-wing]').forEach(btn => {
    const active = btn.dataset.wing === wing;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  syncStage();
  if (persist) {
    void bridge.settingsSet({ immersiveWing: wing });
    const name = wing === 'desk' ? '书案' : '晨雾';
    if (!immersiveMode) {
      showToast(`沉浸两翼已设为「${name}」，进入沉浸模式后生效`);
    } else if (!$('editor-stage').classList.contains('has-wings')) {
      const reason = settings.editorFullWidth
        ? '铺满全宽'
        : splitOpen
          ? '双栏分屏'
          : '当前窗口较窄';
      showToast(`沉浸两翼已设为「${name}」（${reason}时自动收起两翼）`);
    }
  }
}
function syncStage() {
  const stage = $('editor-stage');
  const text = sourceMode ? primarySource : blueEd.editor.view.dom;
  const rect = text.getBoundingClientRect();
  const host = stage.getBoundingClientRect();
  const padding = sourceMode ? parseFloat(getComputedStyle(text).paddingLeft) : 0;
  const width = sourceMode ? primarySource.clientWidth - 2 * padding : rect.width;
  peekHost.style.setProperty('--peek-top', `${panes.offsetTop}px`);
  // 紧凑/适中版心预留 1048px 舒展开口供宽表与长代码自然舒展；宽敞版心(如 1080px)按实际正文加左右呼吸边距，避免宽屏下两翼被误禁用
  const opening = width < 980 ? Math.max(1048, Math.ceil(width) + 96) : Math.ceil(width) + 48;
  const wingWidth = Math.floor((host.width - opening) / 2);
  stage.style.setProperty('--wing-opening', `${opening}px`);
  stage.classList.toggle('has-wings', !splitOpen && !settings.editorFullWidth && wingWidth >= 32);
}

// 只切换外层布局，宽块由 CSS 随正文和字体变化自动调整。
function updateWideBlocks() {
  const wide = !splitOpen && !sourceMode && !settings.editorFullWidth && richScroll.clientWidth >= 880
    && blueEd.editor.view.dom.clientWidth < 980;
  panes.classList.toggle('wide-blocks', wide);
  blueEd.refreshFloatingTools();
}
function refreshLayout() {
  syncStage();
  splitScroll.invalidate();
  updateWideBlocks();
}
let splitResizer: ReturnType<typeof attachSplitResizer>;
function bindStage() {
  splitResizer = attachSplitResizer({
    container: panes, resizer: $('split-resizer'), minRatio: .28, maxRatio: .72, initialRatio: settings.splitRatio ?? .5,
    onCommit(ratio) {
      settings.splitRatio = ratio;
      void bridge.settingsSet({ splitRatio: ratio });
      refreshLayout();
    },
  });
  const resize = new ResizeObserver(refreshLayout);
  for (const el of [panes, $('editor-stage'), $('primary-pane'), $('external-change-banner')]) resize.observe(el);
  window.addEventListener('resize', refreshLayout);
  document.fonts?.addEventListener('loadingdone', blueEd.refreshFloatingTools);
  const appearance = new MutationObserver(() => {
    blueEd.refreshFloatingTools();
    scheduleDiagramThemeRead();
  });
  appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['data-skin', 'style'] });
  appearance.observe(document.head, { childList: true, subtree: true, characterData: true });
  const scheme = window.matchMedia?.('(prefers-color-scheme: dark)');
  if (scheme?.addEventListener) scheme.addEventListener('change', scheduleDiagramThemeRead);
  else scheme?.addListener(scheduleDiagramThemeRead);
  window.addEventListener('focus', checkDiagramDate);
  for (const pane of [richScroll, $('split-preview')]) {
    pane.addEventListener('blue-diagram-layout', splitScroll.invalidate);
  }
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    resetSplit();
    appearance.disconnect();
    if (scheme?.removeEventListener) scheme.removeEventListener('change', scheduleDiagramThemeRead);
    else scheme?.removeListener(scheduleDiagramThemeRead);
    window.removeEventListener('focus', checkDiagramDate);
  });
  richScroll.addEventListener('focusin', () => { lastSource = null; });
  for (const src of [primarySource, splitSource]) {
    src.addEventListener('focus', () => { lastSource = src; });
  }
  // 沉浸模式下滚动时显现滚动条，停滚 900ms 后自动安静隐去
  for (const scroller of [richScroll, primarySource, splitSource, $('split-preview')]) {
    let hideTimer = 0;
    const markScrolling = () => {
      if (!immersiveMode) return;
      scroller.classList.add('is-scrolling');
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => scroller.classList.remove('is-scrolling'), 900);
    };
    scroller.addEventListener('scroll', markScrolling, { passive: true });
    scroller.addEventListener('wheel', markScrolling, { passive: true });
  }
}

// 弹窗模块只拿到 getter / 动作，不反向依赖本文件
initPublishDialog({
  getSoftLineBreaks,
  getMarkdown: committedMarkdown,
  getActiveTab: () => getActiveTab() ?? { title: '未命名.md', path: null },
  getSelectionText: () => {
    if (sourceMode) return sourceSelectionText();
    const { from, to, empty } = blueEd.editor.state.selection;
    return empty ? '' : blueEd.editor.state.doc.textBetween(from, to, '\n');
  },
  getEditorText: () => sourceMode ? sourcePlainText(getCurrentMarkdown()) : blueEd.editor.getText(),
  getEditorJson: () => blueEd.editor.getJSON(),
  getEditorDom: () => blueEd.editor.view.dom as HTMLElement,
  isSourceMode: () => sourceMode,
  getFallbackSkin: () => settings.skin,
  showToast,
});

initHistoryDialog({
  getActiveTab: () => getActiveTab(),
  getMarkdown: committedMarkdown,
  onRestored: (content, tabId, docPath) => {
    const tab = getActiveTab();
    if (isClosingWindow || !tab || tab.id !== tabId || tab.path !== docPath) throw new Error('当前文档已切换');
    const revision = tab.editRevision;
    resetSplit();
    if (sourceMode) {
      primarySource.focus();
      primarySource.select();
      try {
        document.execCommand?.('insertText', false, content);
      } catch { /* 部分浏览器不允许脚本插入文字，改用直接赋值。 */ }
      if (primarySource.value !== content) primarySource.value = content;
    } else {
      rememberSource(getCurrentMarkdown());
      blueEd.replaceMarkdownUndoable(content);
      recordLoadedSource(content);
      rememberSource(content);
      blueEd.editor.view.focus();
    }
    // 原生插入可能没有触发输入事件，避免漏记或重复计数。
    if (revision === tab.editRevision) tab.editRevision++;
    tab.content = content;
    tab.autoFailed = false;
    reconcileEdit(tab, true);
    renderTabBar();
    syncSplitPane();
    refreshWordsAndOutline();
    resetFindHits();
  },
  showToast,
  showConfirmDialog,
});

initUpdateDialog({
  withSavedDocuments: install => prepareExit(install),
  getSettings: () => settings,
  setSettings: (patch) => Object.assign(settings, patch),
  showToast,
});

initHelpDialog({
  showToast, toggleImmersive, togglePeek,
  toggleSourceMode,
  toggleSplitPane,
  openFindBar,
  setFocusMode,
  isFocusMode: () => focusMode,
  setTypewriterMode,
  isTypewriterMode: () => typewriterMode,
  stepEditorFontSize,
  runCnTypography,
  toggleSidebar,
  toggleEditorFullWidth,
  openPublishDialog,
  openSettingsDialog,
  createTab: () => createTab({ title: '未命名.md', content: '' }),
  switchSidebarPane,
  openCmdPalette,
  openHistoryDialog,
  openUpdateDialog,
});

initSkinEngine({ getSettings: () => settings, showToast } satisfies SkinEngineDeps);

initExternalSync({
  getTabs: () => tabs,
  getActiveTab,
  getActiveTabId: () => activeTabId,
  renderTabBar,
  getCurrentMarkdown: draftMarkdown,
  isSourceMode: () => sourceMode,
  setEditorMarkdown: (md, scrollTop) => {
    blueEd.cancelPendingRawHtmlEdits();
    resetSplit();
    return loadRichText(md, scrollTop);
  },
  onDiskApplied: tab => {
    const target = tabs.find(t => t === tab);
    if (target) {
      target.currentDoc = target.savedDoc = getActiveTab() === target && !sourceMode ? blueEd.editor.state.doc : undefined;
      target.recoveredFromDraft = false;
      target.autoFailed = false;
      stopAuto(target);
      clearTabDraft(target);
    }
    if (getActiveTab() === tab) {
      invalidateHistoryDialog();
      resetFindHits();
    }
  },
  refreshWordsAndOutline,
  syncSplitPane: () => {
    if (sourceMode) resetSplit();
    syncSplitPane();
  },
  showToast,
  saveActiveTab: () => saveActiveTab(false),
} satisfies ExternalSyncDeps);

initFileTree({
  pauseFileChanges,
  clearTabDraft,
  onSessionChange,
  getTabs: () => tabs,
  getActiveTab,
  getActiveTabId: () => activeTabId,
  activateTabFresh: (id) => {
    activeTabId = '';
    activateTab(id, { skipSync: true });
  },
  createTab: () => createTab({ title: '未命名.md', content: '' }),
  renderTabBar,
  refreshExternalBanner,
  openFileByPath,
  toggleSidebar,
  switchSidebarPane,
  showToast,
  showConfirmDialog,
  retainWatch,
  releaseWatch,
  revealSearchHit: (term, line) => revealSearchHit(term, line, sourceMode ? getCurrentMarkdown() : getActiveTab()?.content ?? ''),
} satisfies FileTreeDeps);

initFindAndCmd({
  getActiveSourceInput: currentSource,
  getActiveTabId: () => activeTabId,
  toggleImmersive, togglePeek, setImmersiveWing,
  resetSplitRatio: () => splitResizer.reset(true),
  isSourceMode: () => sourceMode,
  getEditorHost: () => sourceMode ? {
    ...blueEd,
    getHeadings: sourceHeadings,
    scrollToPos: (pos: number) => selectSourceRange(pos, pos),
  } : blueEd,
  getSettings: () => settings,
  showToast,
  toggleSidebar,
  switchSidebarPane,
  toggleSplitPane,
  toggleSourceMode,
  setFocusMode,
  isFocusMode: () => focusMode,
  setTypewriterMode,
  isTypewriterMode: () => typewriterMode,
  stepEditorFontSize,
  resetEditorFontSize,
  toggleEditorFullWidth,
  resetSidebarAndEditorWidths,
  runCnTypography,
  copySelectionAsMarkdown,
  openFileByPath,
} satisfies FindCmdDeps);

initSettingsDialog({
  onSoftLineBreaksChange,
  onAutoSaveChange: () => tabs.forEach(scheduleAuto),
  setImmersiveWing,
  onRestoreSessionChange,
  getSettings: () => settings,
  showToast,
  getEditorFontSize: () => editorFontSize,
  applyEditorFontSize,
  resetEditorFontSize,
  formatFontSizeLabel,
  getEditorLineHeight: () => editorLineHeight,
  applyEditorLineHeight,
  getEditorWidth: () => editorWidth,
  applyEditorWidth,
  getDefaultEditorWidth: () => DEFAULT_EDITOR_WIDTH,
  setFocusMode,
  isFocusMode: () => focusMode,
  setTypewriterMode,
  isTypewriterMode: () => typewriterMode,
  toggleSidebar,
} satisfies SettingsDialogDeps);

// ---------- 平台标识与无边框桌面窗口控制 ----------
function applyPlatformClasses(): void {
  const root = document.documentElement;
  if (isTauri()) root.classList.add('is-tauri');
  if (isMac()) root.classList.add('platform-macos');
  else if (isWindows()) root.classList.add('platform-windows');
}

async function refreshWindowMaximizeBtn(): Promise<void> {
  const btn = document.getElementById('win-max');
  if (!btn || !isTauri()) return;
  const maxed = await bridge.windowIsMaximized();
  btn.innerHTML = iconSvg(maxed ? 'winRestore' : 'winMax', 12);
  const label = maxed ? '向下还原' : '最大化';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function bindWindowControls(): void {
  const minBtn = document.getElementById('win-min');
  const maxBtn = document.getElementById('win-max');
  const closeBtn = document.getElementById('win-close');
  minBtn?.addEventListener('click', () => void bridge.windowMinimize());
  maxBtn?.addEventListener('click', async () => {
    await bridge.windowToggleMaximize();
    void refreshWindowMaximizeBtn();
  });
  closeBtn?.addEventListener('click', () => void bridge.windowClose());

  // Tauri 自带 drag.js 会在双击 data-tauri-drag-region 时调用 internal_toggle_maximize，
  // 这里只在未触发原生双击最大化时兜底，防止同一动作连续翻转两次
  let lastNativeDragDblAt = 0;
  const topbar = $('topbar');
  topbar.addEventListener(
    'mousedown',
    (e) => {
      if (!isTauri() || e.button !== 0 || e.detail !== 2) return;
      const target = e.target as HTMLElement | null;
      const attr = target?.getAttribute('data-tauri-drag-region');
      if (attr !== null && attr !== undefined && attr !== 'false') {
        lastNativeDragDblAt = Date.now();
      }
    },
    true
  );
  topbar.addEventListener('dblclick', async (e) => {
    if (!isTauri()) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('button, a, input, select, .tab-item, .win-controls, [role="tab"]')) return;
    if (
      target === topbar ||
      target.classList.contains('topbar-drag') ||
      target.classList.contains('topbar-left') ||
      target.classList.contains('topbar-right') ||
      target.id === 'tabbar'
    ) {
      if (Date.now() - lastNativeDragDblAt < 500) {
        window.setTimeout(() => void refreshWindowMaximizeBtn(), 50);
        return;
      }
      await bridge.windowToggleMaximize();
      void refreshWindowMaximizeBtn();
    }
  });

  if (isTauri()) {
    void refreshWindowMaximizeBtn();
    let resizeTimer: number | undefined;
    void bridge.onWindowResized(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => void refreshWindowMaximizeBtn(), 40);
    });
  }
}

// ---------- 专注模式与打字退隐 ----------
let typingFadeTimer: number | null = null;
let lastTypingPointer: { x: number; y: number } | null = null;

function clearTypingState(): void {
  if (typingFadeTimer !== null) {
    window.clearTimeout(typingFadeTimer);
    typingFadeTimer = null;
  }
  lastTypingPointer = null;
  document.body.classList.remove('is-typing');
}

function markTypingActivity(): void {
  if (!focusMode) return;
  document.body.classList.add('is-typing');
  lastTypingPointer = null;
  if (typingFadeTimer !== null) window.clearTimeout(typingFadeTimer);
  typingFadeTimer = window.setTimeout(() => {
    typingFadeTimer = null;
    document.body.classList.remove('is-typing');
  }, 1800);
}

function setFocusMode(on: boolean): void {
  focusMode = on;
  document.body.classList.toggle('focus-mode', on);
  if (!on) clearTypingState();
  settings.focusMode = on;
  $('btn-focus').setAttribute('aria-checked', String(on));
  const box = $<HTMLInputElement>('set-focus-mode');
  if (box) box.checked = on;
  blueEd.refreshFocusBlock();
  void bridge.settingsSet({ focusMode: on });
}

let pendingLineBreakRefresh = false;
function applyLineBreakDisplay() {
  const on = getSoftLineBreaks();
  syncSoftLineBreaksControls(on);
  pendingLineBreakRefresh = composing || blueEd.editor.view.composing;
  if (pendingLineBreakRefresh) return;
  const place = capturePlace();
  const scroll = place.src ?? richScroll;
  const top = scroll.scrollTop;
  const anchorY = () => place.src ? sourceMirror(place.src).offset(place.start) - place.src.scrollTop
    : blueEd.editor.view.coordsAtPos(place.selection.head).top;
  const y = place.id && scroll.clientHeight ? anchorY() : null;
  refreshLineBreakDisplay(blueEd.editor, on);
  if (splitOpen) syncSplitPane();
  refreshPublishLineBreaks(on);
  if (y === null) return;
  requestAnimationFrame(() => {
    if (place.id !== activeTabId || place.doc !== blueEd.editor.state.doc || currentSource() !== place.src || on !== getSoftLineBreaks()) return;
    if (scroll.scrollTop === top) scroll.scrollTop += anchorY() - y;
    blueEd.refreshFloatingTools();
  });
}

function onSoftLineBreaksChange(on: boolean) {
  if (on === getSoftLineBreaks()) return;
  settings.softLineBreaks = on;
  applyLineBreakDisplay();
  if (wasSettingsLoadFailed()) return showToast('设置读取失败，这次调整只在当前窗口生效');
  settingWrite = settingWrite.then(() => bridge.settingsSet({ softLineBreaks: on }))
    .catch(() => showToast('没能保存换行偏好，重启后可能恢复'));
}

function setTypewriterMode(on: boolean): void {
  typewriterMode = on;
  document.body.classList.toggle('typewriter-mode', on);
  settings.typewriterMode = on;
  $('btn-typewriter').setAttribute('aria-checked', String(on));
  const box = $<HTMLInputElement>('set-typewriter-mode');
  if (box) box.checked = on;
  blueEd.refreshFocusBlock();
  void bridge.settingsSet({ typewriterMode: on });
}

// ---------- 编辑区字号缩放（Ctrl+滚轮 / Ctrl+=/-/0，仅缩放文档内容不动外壳） ----------
const DEFAULT_EDITOR_FONT_SIZE = 15.5;
const MIN_EDITOR_FONT_SIZE = 11;
const MAX_EDITOR_FONT_SIZE = 32;
const EDITOR_FONT_STEP = 1;
const WHEEL_ZOOM_THRESHOLD = 36;
const DEFAULT_EDITOR_LINE_HEIGHT = 1.82;

let editorFontSize = DEFAULT_EDITOR_FONT_SIZE;
let editorLineHeight = DEFAULT_EDITOR_LINE_HEIGHT;
let fontSizeSaveTimer: number | null = null;
let lineHeightSaveTimer: number | null = null;
let wheelZoomAccum = 0;

function flushEditorLineHeightSave(): void {
  if (lineHeightSaveTimer !== null) {
    window.clearTimeout(lineHeightSaveTimer);
    lineHeightSaveTimer = null;
    void bridge.settingsSet({ editorLineHeight });
  }
}

function applyEditorLineHeight(
  lh: number,
  opts: { persist?: boolean; toast?: boolean } = {}
): void {
  const { persist = true, toast = false } = opts;
  const safe = Number.isFinite(lh) ? lh : DEFAULT_EDITOR_LINE_HEIGHT;
  const clamped = Math.round(Math.min(2.6, Math.max(1.2, safe)) * 100) / 100;
  editorLineHeight = clamped;
  settings.editorLineHeight = clamped;
  document.documentElement.style.setProperty('--editor-line-height', String(clamped));

  document.querySelectorAll<HTMLElement>('#width-popover [data-line-height]').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.lineHeight) - clamped) < 0.005);
  });
  document.querySelectorAll<HTMLElement>('[data-set-lh]').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.setLh) - clamped) < 0.005);
  });

  if (persist) {
    if (lineHeightSaveTimer !== null) window.clearTimeout(lineHeightSaveTimer);
    lineHeightSaveTimer = window.setTimeout(() => {
      lineHeightSaveTimer = null;
      void bridge.settingsSet({ editorLineHeight: clamped });
    }, 150);
  }
  if (toast) {
    showToast(`正文行距已调整为 ${clamped}`);
  }
}

function clampEditorFontSize(size: number): number {
  const safe = Number.isFinite(size) ? size : DEFAULT_EDITOR_FONT_SIZE;
  const clamped = Math.min(MAX_EDITOR_FONT_SIZE, Math.max(MIN_EDITOR_FONT_SIZE, safe));
  return Math.round(clamped * 10) / 10;
}

function formatFontSizeLabel(size: number): string {
  return Number.isInteger(size) ? String(size) : size.toFixed(1);
}

function flushEditorFontSizeSave(): void {
  if (fontSizeSaveTimer !== null) {
    window.clearTimeout(fontSizeSaveTimer);
    fontSizeSaveTimer = null;
    void bridge.settingsSet({ editorFontSize });
  }
}

function applyEditorFontSize(
  size: number,
  opts: { persist?: boolean; toast?: boolean; isReset?: boolean } = {}
): void {
  const { persist = true, toast = true, isReset = false } = opts;
  const next = clampEditorFontSize(size);
  const changed = next !== editorFontSize;
  editorFontSize = next;
  document.documentElement.style.setProperty('--editor-font-size', `${next}px`);
  settings.editorFontSize = next;
  const range = document.getElementById('set-font-size') as HTMLInputElement | null;
  if (range) range.value = String(next);
  const labelText = formatFontSizeLabel(next);
  const labelEl = document.getElementById('set-font-size-val');
  if (labelEl) labelEl.textContent = labelText;
  const popFontVal = document.getElementById('pop-font-val');
  if (popFontVal) popFontVal.textContent = labelText;

  if (persist && changed) {
    if (fontSizeSaveTimer !== null) window.clearTimeout(fontSizeSaveTimer);
    fontSizeSaveTimer = window.setTimeout(() => {
      fontSizeSaveTimer = null;
      void bridge.settingsSet({ editorFontSize: next });
    }, 300);
  }

  if (toast) {
    if (isReset) {
      showToast(`正文字号已恢复默认（${labelText}）`);
    } else {
      const pct = Math.round((next / DEFAULT_EDITOR_FONT_SIZE) * 100);
      const edge = !changed
        ? next >= MAX_EDITOR_FONT_SIZE
          ? ' · 已最大'
          : next <= MIN_EDITOR_FONT_SIZE
            ? ' · 已最小'
            : ''
        : '';
      showToast(`正文字号：${labelText}（${pct}%${edge}）`);
    }
  }
}

function stepEditorFontSize(deltaSteps: number): void {
  if (!deltaSteps) return;
  applyEditorFontSize(editorFontSize + deltaSteps * EDITOR_FONT_STEP);
}

function resetEditorFontSize(): void {
  applyEditorFontSize(DEFAULT_EDITOR_FONT_SIZE, { persist: true, toast: true, isReset: true });
}

// ---------- 侧栏宽度与正文版心宽度（拖拽 / 设置中心 / 全宽模式） ----------
const DEFAULT_EDITOR_WIDTH = 780;
const MIN_EDITOR_WIDTH = 560;
const MAX_EDITOR_WIDTH = 1600;

let sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
let editorWidth = DEFAULT_EDITOR_WIDTH;

function applySidebarWidth(px: number, persist = true): void {
  const next = clampSidebarPreference(px);
  sidebarWidth = next;
  settings.sidebarWidth = next;
  document.documentElement.style.setProperty('--sidebar-width', `${next}px`);
  if (persist) void bridge.settingsSet({ sidebarWidth: next });
}

function applyEditorWidth(
  px: number,
  opts: { persist?: boolean; fullWidth?: boolean } = {}
): void {
  const { persist = true, fullWidth = document.body.classList.contains('editor-full-width') } = opts;
  const safe = Number.isFinite(px) ? px : DEFAULT_EDITOR_WIDTH;
  const next = Math.round(Math.min(MAX_EDITOR_WIDTH, Math.max(MIN_EDITOR_WIDTH, safe)));
  editorWidth = next;
  settings.editorMaxWidth = settings.editorWidth = next;
  settings.editorFullWidth = fullWidth;
  document.documentElement.style.setProperty('--editor-max-width', `${next}px`);
  document.body.classList.toggle('editor-full-width', fullWidth);

  const range = document.getElementById('set-editor-width') as HTMLInputElement | null;
  if (range) {
    range.value = String(next);
    range.disabled = fullWidth;
  }
  const preset = document.querySelector<HTMLElement>(`.width-preset[data-width-preset="${next}"]`);
  const label = fullWidth ? '全宽' : preset?.textContent.trim() || '自定义';
  $('set-editor-width-val').textContent = $('pop-editor-width-val').textContent = label;
  $('pop-full-width').setAttribute('aria-pressed', String(fullWidth));
  const box = document.getElementById('set-editor-full-width') as HTMLInputElement | null;
  if (box) box.checked = fullWidth;

  $<HTMLInputElement>('pop-editor-width').value = String(next);
  document.querySelectorAll<HTMLElement>('.width-preset[data-width-preset]').forEach((btn) => {
    const active = !fullWidth && btn === preset;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  refreshLayout();
  if (persist) void bridge.settingsSet({ editorWidth: next, editorMaxWidth: next, editorFullWidth: fullWidth });
}

function toggleEditorFullWidth(force?: boolean): void {
  const next = force !== undefined ? force : !document.body.classList.contains('editor-full-width');
  applyEditorWidth(editorWidth, { fullWidth: next });
  showToast(next ? '正文已铺满全宽' : '已恢复原来的版心');
}

function resetSidebarAndEditorWidths(): void {
  applySidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  applyEditorWidth(DEFAULT_EDITOR_WIDTH, { fullWidth: false });
  showToast('侧栏与正文宽度已恢复默认');
}

function bindWidthResizers(): void {
  const sidebarHandle = $('sidebar-resizer');
  sidebarHandle.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = $('sidebar').getBoundingClientRect().width;
    const saved = sidebarWidth;
    let moved = false;
    let settled = false;
    document.body.classList.add('is-resizing-col');
    sidebarHandle.classList.add('dragging');

    const onMove = (ev: MouseEvent) => {
      // 忽略 2px 内微抖动，避免双击重置前误触发拖拽持久化
      if (!moved && Math.abs(ev.clientX - startX) < 2) return;
      moved = true;
      applySidebarWidth(sidebarDragPreference(saved, startW, ev.clientX - startX, window.innerWidth), false);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', finish);
      window.removeEventListener('blur', finish);
      document.body.classList.remove('is-resizing-col');
      sidebarHandle.classList.remove('dragging');
      if (moved && sidebarWidth !== saved) void bridge.settingsSet({ sidebarWidth });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', finish);
    window.addEventListener('blur', finish);
  });
  sidebarHandle.addEventListener('dblclick', () => {
    applySidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    showToast('侧栏已恢复默认宽度');
  });
}

/** 状态栏版面排版三合一浮层：版心宽幅、字号、行距 */
function bindWidthPopover(): void {
  const btn = $('btn-width-popover');
  const pop = $('width-popover');
  const setOpen = (open: boolean) => {
    pop.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
  };

  btn.addEventListener('click', () => setOpen(pop.classList.contains('hidden')));

  $('pop-full-width').addEventListener('click', () => toggleEditorFullWidth());
  pop.querySelectorAll<HTMLElement>('[data-width-preset]').forEach((presetBtn) => {
    presetBtn.addEventListener('click', () => {
      applyEditorWidth(Number(presetBtn.dataset.widthPreset), { fullWidth: false });
    });
  });

  const range = $<HTMLInputElement>('pop-editor-width');
  range.addEventListener('input', () => {
    // 全宽模式下拖动滑块也要立即退出全宽，实时预览目标宽度
    applyEditorWidth(Number(range.value), { persist: false, fullWidth: false });
  });
  range.addEventListener('change', () => {
    applyEditorWidth(Number(range.value), { fullWidth: false });
  });

  $('pop-font-dec').addEventListener('click', () => stepEditorFontSize(-1));
  $('pop-font-inc').addEventListener('click', () => stepEditorFontSize(1));
  $('pop-font-reset').addEventListener('click', resetEditorFontSize);

  pop.querySelectorAll<HTMLElement>('[data-line-height]').forEach((lhBtn) => {
    lhBtn.addEventListener('click', () => {
      applyEditorLineHeight(Number(lhBtn.dataset.lineHeight), { persist: true, toast: false });
    });
  });

  document.addEventListener('click', (e) => {
    if (pop.classList.contains('hidden')) return;
    const target = e.target as Node;
    if (!pop.contains(target) && !btn.contains(target)) setOpen(false);
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing && !document.querySelector('dialog[open]') && !pop.classList.contains('hidden')) {
      setOpen(false);
      btn.focus({ preventScroll: true });
      e.preventDefault();
    }
  });
}

function toggleSidebar(force?: boolean, persist = true): void {
  const sb = $('sidebar');
  if (immersiveMode) toggleImmersive();
  const next = force !== undefined ? force : sb.classList.contains('hidden');
  sb.classList.toggle('hidden', !next);
  $('btn-sidebar').classList.toggle('active', next);
  refreshLayout();
  const box = $<HTMLInputElement>('set-sidebar');
  if (box) box.checked = next;
  if (persist) {
    settings.sidebar = next;
    void bridge.settingsSet({ sidebar: next });
  }
}

function switchSidebarPane(pane: SidebarPane, opts: SidebarOptions = {}): void {
  const { persist = false, autoFocus = true } = opts;
  if (persist === true) {
    settings.sidebarPane = pane;
    void bridge.settingsSet({ sidebarPane: pane });
  }
  document.querySelectorAll('.stab').forEach((btn) => {
    const active = (btn as HTMLElement).dataset.pane === pane;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    (btn as HTMLElement).tabIndex = active ? 0 : -1;
  });
  $('pane-files').classList.toggle('hidden', pane !== 'files');
  $('pane-outline').classList.toggle('hidden', pane !== 'outline');
  $('pane-search').classList.toggle('hidden', pane !== 'search');
  if (pane === 'outline') renderOutline();
  if (pane === 'search' && autoFocus) $<HTMLInputElement>('ws-search-input').focus();
}

// ---------- 标签页管理 ----------
function getCurrentMarkdown(): string {
  if (sourceMode) return $<HTMLTextAreaElement>('source-editor').value;
  if (original?.doc === blueEd.editor.state.doc) return original.markdown;
  return splitOpen ? richSnapshot().markdown : blueEd.getMarkdown();
}

function hasDecodingErrors(tab: DocTab): boolean {
  return !!tab.decoding?.hadErrors && (tab.decoding.fingerprint ?? null) === tab.diskFingerprint;
}

function hasPendingHtml(tab: DocTab): boolean {
  return tab.id === activeTabId && blueEd.hasPendingRawHtmlEdit();
}

function commitHtml(): boolean {
  if (blueEd.commitPendingRawHtmlEdits()) return true;
  showToast('HTML 块已变化，请核对正文后重试');
  return false;
}

// 发布、导出和版本对比都需要先把表单内容写回正文。
function committedMarkdown(): string {
  if (!commitHtml()) throw new Error('HTML 块已变化，请核对正文后重试');
  return getCurrentMarkdown();
}

// 草稿和外部重载前的备份要包含正在输入的 HTML，不能提前关闭表单。
function draftMarkdown(): string {
  if (sourceMode || !blueEd.hasPendingRawHtmlEdit()) return getCurrentMarkdown();
  const { state, view } = blueEd.editor;
  const copy = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'rawHtmlBlock') return;
    const block = view.nodeDOM(pos);
    if (!(block instanceof HTMLElement) || !block.classList.contains('is-editing')) return;
    const input = block.querySelector<HTMLTextAreaElement>(':scope > .raw-html-editor > textarea.raw-html-source');
    if (input) copy.setNodeMarkup(pos, undefined, { ...node.attrs, raw: input.value });
  });
  return editorJsonToMarkdown(copy.doc.toJSON());
}

function syncActiveTabContent(): void {
  const active = getActiveTab();
  if (active) active.currentDoc = sourceMode ? undefined : blueEd.editor.state.doc;
  syncTabSnapshot(tabs, activeTabId, () => ({
    content: getCurrentMarkdown(),
    scrollTop: $(sourceMode ? 'source-editor' : 'wysiwyg-scroll').scrollTop,
  }));
}

function renderTabBar(): void {
  const bar = $('tabbar');
  bar.innerHTML = '';
  for (const tab of tabs) {
    const item = document.createElement('div');
    item.className = `tab-item${tab.id === activeTabId ? ' active' : ''}`;
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', String(tab.id === activeTabId));
    item.title = tab.path || tab.title;

    const titleSpan = document.createElement('span');
    titleSpan.className = 'tab-title';
    titleSpan.textContent = tab.title;
    item.appendChild(titleSpan);

    // 未保存指示统一覆盖「用户改过」与「磁盘文件已消失」两种待处理状态
    if (tab.dirty || tab.missingOnDisk) {
      const dot = document.createElement('span');
      dot.className = 'tab-dirty';
      item.appendChild(dot);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tab-close';
    closeBtn.innerHTML = iconSvg('close', 11);
    closeBtn.title = '关闭标签页';
    closeBtn.setAttribute('aria-label', '关闭标签页');
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void closeTab(tab.id);
    });
    item.appendChild(closeBtn);

    item.addEventListener('click', () => activateTab(tab.id));
    item.addEventListener('auxclick', (e) => {
      if (e.button === 1) void closeTab(tab.id);
    });
    bar.appendChild(item);
  }
  if (bar.dataset.activeId !== activeTabId) {
    bar.dataset.activeId = activeTabId;
    const item = bar.querySelector<HTMLElement>('.tab-item.active');
    const bounds = bar.getBoundingClientRect();
    const rect = item?.getBoundingClientRect();
    if (rect && (rect.left < bounds.left || rect.right > bounds.right)) {
      item?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }
  const active = getActiveTab();
  if (active) {
    const pending = active.dirty || active.missingOnDisk;
    document.title = `${active.title}${pending ? ' •' : ''} — Blue Editor`;
  }
}

function activateTab(id: string, opts?: { skipSync?: boolean; forExit?: boolean }): void {
  if (activeTabId === id || (isClosingWindow && !opts?.forExit) || composing) return;
  const tab = tabs.find((t) => t.id === id);
  if (!tab || (!opts?.skipSync && getActiveTab() && !commitHtml())) return;
  invalidateHistoryDialog();
  const previous = getActiveTab();
  if (previous) invalidateExternalReload(previous);
  invalidateExternalReload(tab);
  immersivePeek.closeQuickMenu();
  lastSource = null;
  if (!opts?.skipSync) syncActiveTabContent();
  if (previous && !isClosingWindow) triggerAuto(previous);
  resetSplit();
  original = undefined;
  activeTabId = id;
  const targetScroll = tab.scrollTop ?? 0;

  if (sourceMode) {
    const srcEl = $<HTMLTextAreaElement>('source-editor');
    srcEl.value = tab.content;
    srcEl.scrollTop = targetScroll;
    $('stat-perf').textContent = '源码模式';
  } else {
    const ms = loadRichText(tab.content, targetScroll);
    $('stat-perf').textContent = `渲染 ${ms} ms`;
  }
  renderTabBar();
  refreshWordsAndOutline();
  syncSplitPane();
  refreshExternalBanner();
  resetFindHits();
  if (tab.path) {
    if (hasDecodingErrors(tab)) {
      showToast('原文件包含无法完整识别的字节，已暂停自动保存。建议另存为新文件。');
    } else if (tab.encoding !== 'utf8') {
      showToast('为保留原文件编码，已暂停自动保存。手动保存时可确认转换。');
    }
    const dir = dirname(tab.path);
    if (!hasWorkspaceDir()) void setWorkspaceDir(dir);
    else highlightCurrentInTree();
  }
  onSessionChange();
}

function appendTab(opts: {
  title?: string;
  path?: string | null;
  content?: string;
  dirty?: boolean;
  fingerprint?: string;
  encoding?: string;
  hadErrors?: boolean;
  eol?: 'LF' | 'CRLF';
}): DocTab {
  if (opts.path) {
    const existing = tabs.find((t) => isSamePath(t.path, opts.path));
    if (existing) return existing;
  }
  const tab: DocTab = {
    id: `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    title: opts.title || basename(opts.path || null),
    path: opts.path || null,
    content: opts.content ?? '',
    dirty: Boolean(opts.dirty),
    savedContent: opts.content ?? '',
    diskFingerprint: opts.fingerprint ?? null,
    encoding: opts.encoding ?? 'utf8',
    decoding: { fingerprint: opts.fingerprint, hadErrors: opts.hadErrors },
    externalEventSeq: 0,
    pendingFinalSnapshot: null,
    editRevision: 0,
    eol: opts.eol || 'LF',
    scrollTop: 0,
  };
  tabs.push(tab);
  retainWatch(tab.path);
  return tab;
}

function createTab(opts: Parameters<typeof appendTab>[0]): DocTab {
  const tab = appendTab(opts);
  activateTab(tab.id);
  return tab;
}

function watchClose(tab: DocTab) {
  let revision = tab.editRevision;
  const wasMissing = Boolean(tab.missingOnDisk);
  const externalSeq = tab.externalEventSeq;
  return {
    changed: () => revision !== tab.editRevision || (!wasMissing && !!tab.missingOnDisk) || externalSeq !== tab.externalEventSeq,
    commit: () => {
      if (getActiveTab() === tab && !commitHtml()) return false;
      // 提交表单也会触发编辑回调，只接受这次同步修改。
      revision = tab.editRevision;
      return true;
    },
  };
}

async function closeTab(id: string): Promise<void> {
  const tab = tabs.find(t => t.id === id);
  if (!tab || closingTab || isClosingWindow || composing || fileChanges) return;
  const guard = watchClose(tab);
  const { changed } = guard;
  closingTab = tab;
  stopAuto(tab);
  try {
    if (!await blueEd.waitForImages()) return showToast('图片未插入，已取消关闭');
    if (getActiveTab() === tab) syncActiveTabContent();
    await tab.saveQueue;
    if (!tabs.includes(tab) || changed()) return;
    await saveBeforeClose(tab);
    if (changed()) return;
    const choice = await confirmClose(tab, guard);
    if (choice === 'cancel') return;
    // 只允许丢弃用户明确放弃的那一版，等待保存和留档时的新输入必须保留。
    if (changed() || (choice !== 'discard' && (tab.dirty || tab.missingOnDisk || hasPendingHtml(tab))) ||
        (getActiveTab() === tab && (composing || blueEd.editor.view.composing))) {
      return showToast('文档刚刚发生变化，已取消关闭');
    }
    if (choice === 'discard' && tab === getActiveTab()) blueEd.cancelPendingRawHtmlEdits();
    removeTab(tab);
  } catch {
    showToast('没能完成保存，已取消关闭');
  } finally {
    closingTab = null;
    if (tabs.includes(tab)) scheduleAuto(tab);
  }
}

async function saveBeforeClose(tab: DocTab) {
  if (!hasPendingHtml(tab) && canAutoSave(tab)) await enqueueSave(tab, 'auto-close');
}

async function confirmClose(tab: DocTab, guard = watchClose(tab)): Promise<'saved' | 'discard' | 'cancel'> {
  const { changed } = guard;
  let discard = false;
  const edited = tab.dirty || hasPendingHtml(tab);
  if (edited || tab.missingOnDisk) {
    const removedOnly = !edited && Boolean(tab.missingOnDisk);
    const choice = await showConfirmDialog({
      title: removedOnly ? '重新保存已移除的文件？' : '保存未完成的修改？',
      message: removedOnly
        ? `原文件「${tab.title}」已从磁盘移除，是否重新保存？`
        : `文档「${tab.title}」还有未保存的改动，关闭前要保存吗？${tab.path ? '' : `\n${tab.content.trim().slice(0, 60)}`}`,
      primaryText: '保存并关闭',
      secondaryText: removedOnly ? '直接关闭' : '不保存直接关闭',
      cancelText: '取消',
    });
    if (choice === 'cancel' || changed()) return 'cancel';
    discard = choice === 'secondary';
    if (!discard) {
      if (!guard.commit()) return 'cancel';
      // 保存后台标签时，保留当前标签尚待确认的表单。
      if (!blueEd.hasPendingRawHtmlEdit()) activateTab(tab.id, { forExit: true });
      if (!await enqueueSave(tab, 'manual') || changed() || tab.dirty || tab.missingOnDisk || hasPendingHtml(tab)) return 'cancel';
    }
  }
  while (tab.pendingFinalSnapshot) {
    const pending = tab.pendingFinalSnapshot;
    try {
      await finishSnapshot(tab);
    } catch {
      if (changed()) return 'cancel';
      const choice = await showConfirmDialog({
        title: '时光机留档失败',
        message: `「${tab.title}」上次写入的正文未能存入时光机。跳过留档不会改动磁盘文件。`,
        primaryText: '重试留档', secondaryText: '不留档继续关闭', cancelText: '取消',
      });
      if (choice === 'cancel' || changed()) return 'cancel';
      if (choice === 'secondary' && tab.pendingFinalSnapshot === pending) tab.pendingFinalSnapshot = null;
    }
  }
  if (changed()) return 'cancel';
  return discard ? 'discard' : 'saved';
}

function removeTab(tab: DocTab) {
  const id = tab.id;
  const curIdx = tabs.indexOf(tab);
  if (curIdx === -1) return;
  tabs.splice(curIdx, 1);
  clearTabDraft(tab);
  void releaseWatch(tab.path);
  if (!tabs.length) {
    createTab({ title: '未命名.md', content: '' });
    return;
  }
  if (activeTabId === id) {
    const next = tabs[Math.max(0, curIdx - 1)];
    activateTab(next.id, { skipSync: true });
  } else {
    renderTabBar();
    onSessionChange();
  }
}

// ---------- 文件读写与草稿 ----------
async function openFileByPath(filePath: string, canOpen?: () => boolean): Promise<DocTab | null> {
  try {
    if (isClosingWindow || composing) return null;
    const existing = tabs.find(tab => isSamePath(tab.path, filePath));
    if (existing) {
      activateTab(existing.id);
      return getActiveTab() === existing ? existing : null;
    }
    const res = await bridge.readTextFile(filePath);
    if (isClosingWindow || composing || (canOpen && !canOpen())) return null;
    const tab = createTab({ ...res, title: res.name });
    return getActiveTab() === tab ? tab : null;
  } catch (err) {
    if (!canOpen) showToast(`打开失败: ${err}`);
    return null;
  }
}

function stopAuto(tab: DocTab) {
  window.clearTimeout(tab.autoTimer);
  tab.autoTimer = undefined;
}

function canAutoSave(tab: DocTab) {
  return tab.dirty && !!tab.path && !tab.fileBusy && !tab.autoFailed && !tab.recoveredFromDraft
    && !tab.externalBlocked && !tab.externalChange && !tab.missingOnDisk && tab.encoding === 'utf8'
    && !hasDecodingErrors(tab)
    && (!isTauri() || !!tab.diskFingerprint) && !wasSettingsLoadFailed() && settings.autoSave !== false
    && !(tab === getActiveTab() && (composing || blueEd.editor.view.composing))
    && !tabs.some(other => other !== tab && isSamePath(tab.path, other.path));
}

function triggerAuto(tab: DocTab) {
  if (isClosingWindow || closingTab === tab || !canAutoSave(tab)) return;
  stopAuto(tab);
  void enqueueSave(tab, 'auto');
}

function scheduleAuto(tab: DocTab) {
  stopAuto(tab);
  if (!isClosingWindow && closingTab !== tab && tab.dirty && tab.path && settings.autoSave !== false && !tab.autoFailed && !tab.fileBusy) {
    tab.autoTimer = window.setTimeout(() => triggerAuto(tab), 2000);
  }
}

function recordEdit(tab: DocTab, fromSource: boolean) {
  tab.editRevision++;
  tab.autoFailed = false;
  markTypingActivity();
  if (!fromSource) {
    const doc = blueEd.editor.state.doc;
    const saved = doc.firstChild && restoredSources.get(doc.firstChild);
    original = saved?.doc.eq(doc) ? { doc, markdown: saved.markdown } : undefined;
  }
  reconcileEdit(tab, fromSource);
  splitInput(fromSource && !sourceMode ? 1 : 0);
  renderTabBar();
  scheduleMetaRefresh();
}

// 不同的 Markdown 可能渲染成同一棵树。先找回本次载入的源码，再判断它是否已保存。
function reconcileEdit(tab: DocTab, fromSource: boolean) {
  const doc = blueEd.editor.state.doc;
  if (!fromSource && !original && tab.editorLoadedSource !== undefined && tab.editorLoadedDoc?.eq(doc)) {
    original = { doc, markdown: tab.editorLoadedSource };
  }
  if (!sourceMode && original?.doc === doc) tab.content = original.markdown;
  const equal = fromSource || original?.doc === doc || !tab.savedDoc
    ? getCurrentMarkdown() === tab.savedContent : tab.savedDoc.eq(doc);
  tab.dirty = !!tab.recoveredFromDraft || hasPendingHtml(tab) || !equal;
  if (!tab.dirty) {
    tab.content = tab.savedContent;
    if (!sourceMode) original = { doc, markdown: tab.savedContent };
    if (!tab.writing) clearTabDraft(tab);
  } else scheduleDraftSave(tab);
  scheduleAuto(tab);
}

async function finishSnapshot(tab: DocTab) {
  const pending = tab.pendingFinalSnapshot;
  if (!pending) return;
  await bridge.historySnap(pending.path, pending.content, 'doc');
  if (tab.pendingFinalSnapshot === pending) tab.pendingFinalSnapshot = null;
}

async function pauseFileChanges(affected: BaseTab[]) {
  const targets = tabs.filter(tab => affected.includes(tab));
  if (isClosingWindow || closingTab || fileChanges) return null;
  fileChanges++;
  const paths = targets.map(tab => tab.path);
  for (const tab of targets) {
    tab.fileBusy = true;
    stopAuto(tab);
    invalidateExternalReload(tab);
  }
  const resume = () => {
    fileChanges--;
    targets.forEach((tab, i) => {
      tab.fileBusy = false;
      if (!tabs.includes(tab)) return;
      if (paths[i] !== tab.path) {
        if (!tab.path) {
          tab.diskFingerprint = null;
          tab.missingOnDisk = false;
          tab.recoveredFromDraft = true;
        }
        if (tab.dirty) scheduleDraftSave(tab);
        if (tab === getActiveTab()) { blueEd.refreshImages(); syncSplitPane(); }
      }
      scheduleAuto(tab);
    });
  };
  try {
    await Promise.all(targets.map(tab => tab.saveQueue));
    if (targets.some((tab, i) => tab.path !== paths[i])) throw new Error();
    await Promise.all(targets.map(finishSnapshot));
    return resume;
  } catch {
    resume();
    showToast('文件有变化或版本未保存，请稍后重试');
    return null;
  }
}

async function prepareExit(install?: () => Promise<void>): Promise<void> {
  if (isClosingWindow || closingTab || fileChanges || !bootReady || composing || blueEd.editor.view.composing ||
      $<HTMLDialogElement>('confirm-dialog').open || $<HTMLDialogElement>('input-dialog').open) {
    showToast('请先完成当前操作');
    return;
  }
  isClosingWindow = true;
  $('shell').inert = true;
  tabs.forEach(stopAuto);
  let destroyed = false;
  let installing = false;
  const discarded: DocTab[] = [];
  let cleared = false;
  try {
    if (!await blueEd.waitForImages()) return showToast('图片未插入，已取消关闭');
    syncActiveTabContent();
    await Promise.all(tabs.map(tab => tab.saveQueue));
    for (const tab of tabs) await saveBeforeClose(tab);
    for (const tab of tabs) {
      const choice = await confirmClose(tab);
      if (choice === 'cancel') return;
      if (choice === 'discard') discarded.push(tab);
    }
    if (tabs.some(tab => (tab.dirty || tab.missingOnDisk || hasPendingHtml(tab)) && !discarded.includes(tab))) {
      return showToast('有文档刚刚发生变化，请检查后重试');
    }
    cleared = true;
    for (const tab of discarded) {
      if (tab === getActiveTab()) blueEd.cancelPendingRawHtmlEdits();
      clearTabDraft(tab);
    }
    await Promise.all(draftWrites);
    flushEditorFontSizeSave();
    flushEditorLineHeightSave();
    await flushSessionSave();
    await bridge.flushSettings();
    if (install) {
      installing = true;
      await install();
    } else {
      await bridge.windowDestroy();
      destroyed = true;
    }
  } catch (err) {
    if (installing) throw err;
    showToast('未能完成保存或关闭窗口，文档已保留，请重试');
  } finally {
    if (!destroyed) {
      $('shell').inert = false;
      isClosingWindow = false;
      if (cleared) for (const tab of discarded) if (tab.dirty) saveDraftNow(tab);
      tabs.forEach(scheduleAuto);
    }
  }
}

function saveActiveTab(saveAs = false): Promise<boolean> {
  const tab = getActiveTab();
  return tab && !isClosingWindow && !closingTab ? enqueueSave(tab, saveAs ? 'save-as' : 'manual') : Promise.resolve(false);
}

type SaveTrigger = SaveMode | 'save-as';
async function enqueueSave(tab: DocTab, trigger: SaveTrigger): Promise<boolean> {
  const auto = trigger === 'auto' || trigger === 'auto-close';
  const save = async () => {
    if (!tabs.includes(tab) || tab.fileBusy || (getActiveTab() === tab && (composing || blueEd.editor.view.composing))) return false;
    if (auto && (!canAutoSave(tab) || (trigger === 'auto' && (isClosingWindow || closingTab === tab)))) return false;
    const revision = tab.editRevision;
    if (!auto) tab.autoFailed = false;
    try {
      return await saveTab(tab, trigger);
    } catch (err) {
      const message = String(err).replace(/^Error: /, '');
      if (auto && revision === tab.editRevision) tab.autoFailed = true;
      if (tab.dirty) scheduleDraftSave(tab);
      else if (tab.editRevision !== revision) clearTabDraft(tab);
      showToast(`${auto ? '自动保存' : '保存'}失败：${message.replace(/^\[\w+\]\s*/, '')}`);
      return false;
    } finally { tab.writing = false; }
  };
  const pending = tab.saveQueue ? tab.saveQueue.then(save) : save();
  tab.saveQueue = pending;
  try {
    return await pending;
  } finally {
    if (tab.saveQueue === pending) tab.saveQueue = undefined;
  }
}

async function readSaveTarget(path: string): Promise<ReadFileResp | null> {
  try { return await bridge.readTextFile(path); }
  catch (err) {
    if (isMissingFileError(err)) return null;
    throw err;
  }
}

function flagSaveConflict(tab: DocTab, missing: boolean) {
  tab.externalBlocked = true;
  tab.missingOnDisk = missing;
  tab.externalChange = missing ? 'removed' : 'modified';
  refreshExternalBanner();
  renderTabBar();
}

async function saveTab(tab: DocTab, trigger: SaveTrigger): Promise<boolean> {
  const mode = trigger === 'save-as' ? 'manual' : trigger;
  const oldPath = tab.path;
  const sequence = tab.externalEventSeq;
  const pick = () => bridge.pickSaveFile(oldPath || tab.title || 'untitled.md', 'Markdown', ['md']);
  let targetPath = trigger === 'save-as' || !oldPath ? await pick() : oldPath;
  if (!targetPath) return false;
  let expected = tab.diskFingerprint;
  let allowCreate = false;
  let encoding = tab.encoding;
  let hadErrors = tab.decoding?.hadErrors;
  let eol = tab.eol;
  if (mode === 'manual' && isSamePath(targetPath, oldPath) &&
      (tab.recoveredFromDraft || tab.externalBlocked || tab.externalChange || tab.missingOnDisk || !expected)) {
    const disk = await readSaveTarget(targetPath);
    if (!disk || !expected || expected !== disk.fingerprint || tab.externalBlocked || tab.externalChange) {
      const choice = await showConfirmDialog({
        title: disk ? '确认覆盖磁盘上的文档？' : '原文件已移除',
        message: disk ? `「${tab.title}」的磁盘版本可能已变化，覆盖会替换磁盘上的内容。` : `要在原位置重新创建「${tab.title}」吗？`,
        primaryText: disk ? '覆盖保存' : '重新创建', secondaryText: '另存为', danger: !!disk,
        onCompare: disk ? () => { activateTab(tab.id, { forExit: true }); void showExternalConflictDiff(); } : undefined,
      });
      if (choice === 'cancel') return false;
      // 用户考虑是否重建时，原文件可能已被其他程序恢复。
      if (!disk && choice === 'primary' && await readSaveTarget(targetPath)) {
        flagSaveConflict(tab, false);
        throw new Error('[CONFLICT] 原文件已重新出现，请核对后再保存');
      }
      if (choice === 'secondary') {
        targetPath = await pick();
        if (!targetPath || isSamePath(targetPath, oldPath)) return false;
      }
    }
    expected = disk?.fingerprint ?? null;
    allowCreate = !disk;
    encoding = disk?.encoding ?? 'utf8';
    hadErrors = disk?.hadErrors;
    eol = disk?.eol ?? eol;
  } else if (mode === 'manual' && isSamePath(targetPath, oldPath) && tab.decoding?.fingerprint !== expected) {
    // 外部刷新可能只改变编码。旧的解码结果不能用于新版本。
    hadErrors = encoding !== 'utf8' && (await readSaveTarget(targetPath))?.hadErrors;
  }
  if (!isSamePath(targetPath, oldPath)) {
    const target = await readSaveTarget(targetPath);
    expected = target?.fingerprint ?? null;
    allowCreate = !target;
    encoding = target?.encoding ?? 'utf8';
    hadErrors = target?.hadErrors;
  }
  if (mode === 'manual' && (encoding !== 'utf8' || hadErrors)) {
    const choice = await showConfirmDialog({ title: '转换文件编码？',
      message: hadErrors
        ? `「${basename(targetPath)}」原文件包含无法完整识别的字节，直接覆盖会按当前显示内容保存为 UTF-8（系统会先备份一份原始文件），更建议另存为新文件。`
        : `保存会将「${basename(targetPath)}」从 ${encoding === 'utf8-bom' ? '带签名的 UTF-8' : encoding?.toUpperCase()} 转为普通 UTF-8。`,
      primaryText: '转换并保存', cancelText: '取消', danger: hadErrors });
    if (choice !== 'primary') return false;
  }
  if (!allowCreate && isTauri() && !expected) throw new Error('无法核对磁盘版本，请另存为新文件');
  if (!tabs.includes(tab) || tab.fileBusy || oldPath !== tab.path || sequence !== tab.externalEventSeq ||
      (getActiveTab() === tab && (composing || blueEd.editor.view.composing))) return false;
  if (tabs.some(other => other !== tab && isSamePath(other.path, targetPath))) {
    showToast('目标文件已在另一标签打开，请先关闭它或换个文件名');
    return false;
  }
  if (getActiveTab() === tab) {
    if (!commitHtml()) return false;
    syncActiveTabContent();
  }
  const { editRevision, content, currentDoc } = tab;
  const sameFile = isSamePath(targetPath, oldPath);
  const oldSnapshot = sameFile ? null : tab.pendingFinalSnapshot;
  invalidateExternalReload(tab);
  tab.writing = true;
  const result = await bridge.writeTextFile(targetPath, content, eol, {
    saveMode: mode, expectedFingerprint: expected ?? null, allowCreate,
    ...(allowCreate ? { createOnly: true } : {}),
  }).catch(err => {
    // 另存为也可能选中原路径；新路径冲突则不能误标原文档。
    const message = String(err).replace(/^Error: /, '');
    if (sameFile && /^\[(CONFLICT|MISSING)\]/.test(message)) flagSaveConflict(tab, message.startsWith('[MISSING]'));
    throw err;
  });
  if (!tabs.includes(tab) || oldPath !== tab.path) return false;
  invalidateExternalReload(tab);
  // 先记下确实写入的版本；写入期间撤销到旧原文也属于新改动。
  tab.savedContent = content;
  tab.savedDoc = currentDoc;
  tab.diskFingerprint = result?.fingerprint ?? null;
  tab.pendingFinalSnapshot = result?.snapshotStatus === 'throttled' || result?.snapshotStatus === 'failed'
    ? { path: targetPath, content, fingerprint: result.fingerprint } : null;
  tab.eol = eol;
  tab.encoding = 'utf8';
  tab.decoding = undefined;
  tab.recoveredFromDraft = false;
  tab.autoFailed = false;
  if (oldPath !== targetPath) {
    if (getActiveTab() === tab) invalidateHistoryDialog();
    retainWatch(targetPath);
    void releaseWatch(oldPath);
  }
  tab.path = targetPath;
  tab.title = basename(targetPath);
  if (tab.externalEventSeq === sequence) {
    tab.externalChange = null;
    tab.externalBlocked = false;
    tab.missingOnDisk = false;
  }
  if (getActiveTab() === tab) {
    if (tab.editRevision !== editRevision) syncActiveTabContent();
    if (!sourceMode && tab.content === content) tab.savedDoc = blueEd.editor.state.doc;
  }
  tab.dirty = hasPendingHtml(tab) || (tab.editRevision !== editRevision && tab.content !== content);
  if (tab.dirty) scheduleDraftSave(tab);
  else clearTabDraft(tab);
  scheduleAuto(tab);
  renderTabBar();
  refreshExternalBanner();
  if (mode !== 'manual') return !tab.dirty;
  if (oldPath !== targetPath && getActiveTab() === tab) { blueEd.refreshImages(); syncSplitPane(); }
  // 先完成另存为，再尝试给旧路径补留档。旧版失败不能阻止切换路径或抹掉新文件的待补记录。
  let oldSnapshotFailed = false;
  if (oldSnapshot) {
    try { await bridge.historySnap(oldSnapshot.path, oldSnapshot.content, 'doc'); }
    catch { oldSnapshotFailed = true; }
  }
  if (oldSnapshotFailed) showToast(`已保存「${tab.title}」，${result.snapshotStatus === 'failed' ? '新旧文件均未能留档' : '原文件未能留档'}`);
  else if (result?.snapshotStatus === 'failed') showToast(`「${tab.title}」正文已保存，时光机留档失败，关闭时会重试`);
  else showToast(tab.dirty ? `已保存「${tab.title}」的上一版，新改动尚未保存` : `已保存 ${tab.title}`);
  if (!hasWorkspaceDir()) void setWorkspaceDir(dirname(targetPath));
  else void refreshFileTree(targetPath);
  if (trigger === 'save-as' || oldPath !== targetPath) onSessionChange();
  return !tab.dirty;
}

// 草稿写入与清理也要按序，避免慢写入在保存成功后又留下旧稿。
function queueDraft(tab: DocTab, write: (id: string) => Promise<void>): void {
  const id = tab.draftId ?? tab.id;
  tab.draftQueue = (tab.draftQueue ?? Promise.resolve()).then(() => write(id))
    .catch(err => showToast(`处理「${tab.title}」的草稿失败：${err}`));
  const pending = tab.draftQueue;
  draftWrites.add(pending);
  void pending.finally(() => draftWrites.delete(pending));
}

function stopDraftTimers(tab: DocTab): void {
  const timers = draftTimers.get(tab.id);
  if (!timers) return;
  window.clearTimeout(timers.idle);
  window.clearTimeout(timers.deadline);
  draftTimers.delete(tab.id);
}

function clearTabDraft(tab: DocTab): void {
  stopDraftTimers(tab);
  // 单标签关闭时，正文写完后还可能等待补存快照，等确定移除标签再清草稿。
  if (closingTab === tab && tabs.includes(tab)) return;
  queueDraft(tab, bridge.draftClear);
}

function saveDraftNow(tab: DocTab): void {
  stopDraftTimers(tab);
  if (!tabs.includes(tab) || !tab.dirty) return;
  const content = tab.id === activeTabId ? draftMarkdown() : tab.content;
  const { path, diskFingerprint } = tab;
  queueDraft(tab, id => bridge.draftSave(id, path, content, diskFingerprint));
}

function scheduleDraftSave(tab: DocTab): void {
  const timers = draftTimers.get(tab.id);
  window.clearTimeout(timers?.idle);
  // 连续输入只推迟停笔保存，首次改动起最多等十秒。
  const save = () => saveDraftNow(tab);
  draftTimers.set(tab.id, {
    idle: window.setTimeout(save, 1500),
    deadline: timers?.deadline ?? window.setTimeout(save, 10_000),
  });
}

async function handleOpenLink(href: string): Promise<void> {
  if (/^(https?:|mailto:)/i.test(href)) {
    await bridge.openExternal(href);
    return;
  }
  const tab = getActiveTab();
  if (!tab?.path) return;
  const target = resolveLocalPath(tab.path, href);
  if (/\.(md|markdown|mdown|txt)$/i.test(target)) {
    await openFileByPath(target);
  }
}

// ---------- 源码模式与左右分屏 ----------
function toggleSourceMode(): void {
  if (isClosingWindow || composing || !commitHtml()) return;
  blueEd.invalidateImages();
  lastSource = null;
  const tab = getActiveTab();
  if (!tab) return;
  syncActiveTabContent();
  // 分屏同步开启时，优先沿用对侧互补栏的当前阅读位置，避免切换角色时跳页或被聚焦拉到文末
  const syncedScroll = splitOpen && settings.splitSyncScroll !== false
    ? (sourceMode ? $('split-preview').scrollTop : $('split-source').scrollTop)
    : null;
  const targetScroll = syncedScroll ?? tab.scrollTop ?? 0;
  resetSplit();
  original = undefined;
  sourceMode = !sourceMode;
  if (sourceMode) blueEd.pauseDiagrams();
  $('btn-source').classList.toggle('active', sourceMode);
  $('wysiwyg-scroll').classList.toggle('hidden', sourceMode);
  const srcEl = $<HTMLTextAreaElement>('source-editor');
  srcEl.classList.toggle('hidden', !sourceMode);
  if (sourceMode) {
    srcEl.value = tab.content;
    srcEl.setSelectionRange(0, 0);
    srcEl.focus({ preventScroll: true });
    srcEl.scrollTop = targetScroll;
  } else {
    const ms = loadRichText(tab.content, targetScroll);
    $('stat-perf').textContent = `渲染 ${ms} ms`;
    blueEd.editor.commands.focus(null, { scrollIntoView: false });
  }
  refreshWordsAndOutline();
  syncSplitPane();
  refreshLayout();
  resetFindHits();
}

function toggleSplitPane(force?: boolean): void {
  if (composing || !commitHtml()) return;
  resetSplit();
  lastSource = null;
  splitOpen = force !== undefined ? force : !splitOpen;
  $('split-pane').classList.toggle('hidden', !splitOpen);
  $('split-resizer').hidden = !splitOpen;
  $('btn-split').classList.toggle('active', splitOpen);
  $('btn-split').setAttribute('aria-pressed', String(splitOpen));
  $('split-status-controls').classList.toggle('hidden', !splitOpen);
  updateSplitControls();
  syncSplitPane();
  refreshLayout();
}

let splitDiagrams: SplitDiagrams | null = null;
let splitTimer = 0, splitDeadline = 0, composing = false;
function clearSplitTimers() {
  window.clearTimeout(splitTimer);
  window.clearTimeout(splitDeadline);
  splitTimer = splitDeadline = 0;
}
function resetSplit() {
  splitDiagrams?.dispose();
  splitDiagrams = null;
  immersivePeek.closeQuickMenu();
  clearSplitTimers();
  composing = false;
  splitScroll.stop();
  serialized = serializedDoc = undefined;
}
function updateSplitControls() {
  const enabled = settings.splitSyncScroll !== false;
  const button = $('btn-split-sync');
  button.classList.toggle('active', enabled);
  button.setAttribute('aria-pressed', String(enabled));
  button.title = enabled ? '关闭同步滚动' : '开启同步滚动';
}
function splitInput(side: 0 | 1) {
  if (!splitOpen) serialized = serializedDoc = undefined;
  if (!splitOpen) return;
  splitScroll.editing(side);
  const markdown = getCurrentMarkdown();
  const tab = getActiveTab();
  if (tab) tab.content = markdown;
  if (!side && !sourceMode) {
    const right = $<HTMLTextAreaElement>('split-source');
    if (right.value !== markdown) right.value = markdown;
  }
  if (composing) return;
  window.clearTimeout(splitTimer);
  splitTimer = window.setTimeout(syncSplitPane, 80);
  if (!splitDeadline) splitDeadline = window.setTimeout(syncSplitPane, 320);
}
function syncSplitPane(): void {
  clearSplitTimers();
  if (!splitOpen) return;
  const md = getCurrentMarkdown();
  let anchors: PreviewAnchor[] = [];
  const showPreview = sourceMode;
  const src = $<HTMLTextAreaElement>('split-source');
  const prev = $('split-preview');
  src.classList.toggle('hidden', showPreview);
  prev.classList.toggle('hidden', !showPreview);
  if (!showPreview) {
    if (src.value !== md) src.value = md;
  } else {
    const path = getActiveTab()?.path ?? null;
    const rendered = renderSplitPreview(md, src => resolveImageDisplaySrc(src, path), getSoftLineBreaks());
    anchors = rendered.anchors;
    const tabId = activeTabId;
    const next: SplitDiagrams = prepareSplitDiagrams(rendered.fragment, anchors, splitDiagrams, {
      tabId, preview: prev,
      isCurrent: () => splitDiagrams === next && splitOpen && sourceMode && activeTabId === tabId,
    });
    splitDiagrams?.dispose();
    splitDiagrams = next;
    prev.replaceChildren(rendered.fragment);
    next.start();
  }
  if (settings.splitSyncScroll === false) return;
  const lines = sourceMode ? [] : original?.doc === blueEd.editor.state.doc
    ? matchSourceBlocks(md, blueEd.editor.getJSON()) : richSnapshot().blockLines;
  splitScroll.attach($(sourceMode ? 'source-editor' : 'wysiwyg-scroll'), showPreview ? prev : src,
    () => sourceMode ? [] : blueEd.blockAnchors(lines), anchors);
}

// ---------- 字数与大纲 ----------
let metaTimer: number | undefined;
function scheduleMetaRefresh(): void {
  window.clearTimeout(metaTimer);
  metaTimer = window.setTimeout(refreshWordsAndOutline, 220);
}

function refreshWordsAndOutline(): void {
  const plain = sourceMode ? $<HTMLTextAreaElement>('source-editor').value : blueEd.editor.getText();
  const { chars, minutes } = countDocumentWords(plain);
  $('stat-words').textContent = `${chars.toLocaleString()} 字`;
  $('stat-read').textContent = `预计阅读 ${minutes} 分钟`;
  if (!$('pane-outline').classList.contains('hidden')) {
    renderOutline();
  }
}

function sourceHeadings() {
  const md = getCurrentMarkdown();
  const starts = lineStarts(md);
  return extractPeekTargets(md).filter(t => t.kind === 'heading').map(t => ({ level: t.level, text: t.label, pos: starts[t.sourceLine] }));
}

function renderOutline(): void {
  const ul = $('outline-list');
  ul.innerHTML = '';
  const heads = sourceMode ? sourceHeadings() : blueEd.getHeadings();
  if (!heads.length) {
    ul.innerHTML = '<li class="empty-tip">当前文档暂无标题</li>';
    return;
  }
  for (const h of heads) {
    const li = document.createElement('li');
    li.className = `lv${Math.min(4, h.level)}`;
    li.textContent = h.text;
    li.title = h.text;
    li.addEventListener('click', () => sourceMode ? selectSourceRange(h.pos, h.pos) : blueEd.scrollToPos(h.pos));
    ul.appendChild(li);
  }
}

// ---------- 其他高频动作 ----------
function runCnTypography(): void {
  if (sourceMode) {
    showToast('请切回所见即所得模式执行可撤销排版修正');
    return;
  }
  const count = applyCnTypographyToEditor(blueEd.editor);
  showToast(count ? `中文排版修正完成：${count} 处（可按 Ctrl+Z 撤销）` : '当前排版已很规范，无需修正');
}

async function copySelectionAsMarkdown(): Promise<void> {
  if (sourceMode) {
    const selected = sourceSelectionText();
    if (!selected) return;
    await navigator.clipboard.writeText(selected);
    showToast('已复制选区为 Markdown 源码');
    return;
  }
  const { from, to, empty } = blueEd.editor.state.selection;
  if (empty) return;
  const slice = blueEd.editor.state.doc.slice(from, to);
  const md = editorJsonToMarkdown({ type: 'doc', content: slice.content.toJSON() as never });
  if (md.trim()) {
    await navigator.clipboard.writeText(md.trimEnd());
    showToast('已复制选区为 Markdown 源码');
  }
}

async function pickAndOpenFile(): Promise<void> {
  const p = await bridge.pickOpenFile();
  if (p) await openFileByPath(p);
}

async function openWorkspaceFolder(dir: string, { persist }: { persist: boolean }): Promise<void> {
  toggleSidebar(true, persist);
  switchSidebarPane('files', { persist, autoFocus: false });
  await setWorkspaceDir(dir);
}

async function pickAndOpenFolder(): Promise<void> {
  const dir = await bridge.pickFolder();
  if (dir) await openWorkspaceFolder(dir, { persist: false });
}

// ---------- 绑定全部 UI 事件与快捷键 ----------
function bindEvents(): void {
  bindWindowControls();
  bindWidthResizers();
  bindWidthPopover();
  bindSkinControls();
  bindCustomCssControls();
  bindPublishDialogEvents();
  bindHistoryDialogEvents();
  bindUpdateDialogEvents();
  bindHelpDialogEvents();
  bindExternalChangeBanner();
  bindFileTreeEvents();
  bindFindAndCmdEvents();
  bindSettingsDialogEvents();

  // 对话框关闭按钮与 closedby 低版本兼容兜底
  document.querySelectorAll<HTMLElement>('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.closeDialog!;
      $<HTMLDialogElement>(id).close();
    });
  });

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]').forEach((dialog) => {
      let pressedOutside = false;
      const isOut = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = isOut(e);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && isOut(e) && dialog.getAttribute('closedby') === 'any') dialog.close();
      });
    });
  }

  for (const btn of [peekTrigger, $('btn-immersive')]) btn.addEventListener('mousedown', e => e.preventDefault());
  peekTrigger.addEventListener('click', togglePeek);
  $('btn-immersive').addEventListener('click', toggleImmersive);
  $('btn-sidebar').addEventListener('click', () => toggleSidebar());
  $('btn-new-tab').addEventListener('click', () => createTab({ title: '未命名.md', content: '' }));
  $('btn-cmd').addEventListener('click', () => openCmdPalette());
  $('btn-split').addEventListener('click', () => toggleSplitPane());
  $('btn-source').addEventListener('click', toggleSourceMode);
  $('btn-publish').addEventListener('click', () => openPublishDialog('wechat'));
  $('btn-settings').addEventListener('click', () => void openSettingsDialog());
  $('btn-help').addEventListener('click', openHelpDialog);
  $('btn-version').addEventListener('click', () => void openUpdateDialog(true));

  $('btn-open-file').addEventListener('click', () => void pickAndOpenFile());
  $('btn-open-folder').addEventListener('click', () => void pickAndOpenFolder());

  const sidebarTabs = [...document.querySelectorAll<HTMLElement>('.stab')];
  sidebarTabs.forEach((btn, index) => {
    btn.setAttribute('aria-controls', `pane-${btn.dataset.pane}`);
    btn.addEventListener('keydown', e => {
      if (e.isComposing || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const count = sidebarTabs.length;
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? count - 1 : (index + count + (e.key === 'ArrowLeft' ? -1 : 1)) % count;
      switchSidebarPane(normalizeSidebarPane(sidebarTabs[next].dataset.pane), { persist: true, autoFocus: false });
      sidebarTabs[next].focus();
    });
    btn.addEventListener('click', () =>
      switchSidebarPane(normalizeSidebarPane(btn.dataset.pane), { persist: true, autoFocus: true })
    );
  });

  function onSourceInput(): void {
    const tab = getActiveTab();
    if (!tab) return;
    recordEdit(tab, true);
  }
  $<HTMLTextAreaElement>('source-editor').addEventListener('input', () => onSourceInput());
  for (const id of ['source-editor', 'wysiwyg-scroll', 'split-source']) {
    $(id).addEventListener('compositionstart', () => {
      composing = true;
      const tab = getActiveTab();
      if (tab) stopAuto(tab);
      clearSplitTimers();
    });
    $(id).addEventListener('compositionend', () => {
      if (!composing) return;
      composing = false;
      if (pendingLineBreakRefresh) queueMicrotask(() => {
        if (pendingLineBreakRefresh) applyLineBreakDisplay();
      });
      splitInput(id === 'split-source' ? 1 : 0);
      const tab = getActiveTab();
      if (tab) scheduleAuto(tab);
    });
  }

  // 专注模式打字退隐：编辑器按键即触发淡出，移动鼠标超过阈值或移入顶底栏复原
  $('editor-mount').addEventListener('keydown', (e) => {
    if (!focusMode || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Enter' || e.key === 'Delete') {
      markTypingActivity();
    }
  });
  $('topbar').addEventListener('mouseenter', clearTypingState);
  $('topbar').addEventListener('focusin', clearTypingState);
  $('statusbar').addEventListener('mouseenter', clearTypingState);
  $('statusbar').addEventListener('focusin', clearTypingState);
  window.addEventListener('mousemove', (e) => {
    if (!document.body.classList.contains('is-typing')) {
      lastTypingPointer = null;
      return;
    }
    if (!lastTypingPointer) {
      lastTypingPointer = { x: e.clientX, y: e.clientY };
      return;
    }
    if (Math.hypot(e.clientX - lastTypingPointer.x, e.clientY - lastTypingPointer.y) > 24) {
      clearTypingState();
    }
  });

  $('btn-split-sync').addEventListener('click', () => {
    settings.splitSyncScroll = settings.splitSyncScroll === false;
    updateSplitControls();
    void bridge.settingsSet({ splitSyncScroll: settings.splitSyncScroll });
    resetSplit();
    if (settings.splitSyncScroll || sourceMode) syncSplitPane();
  });
  splitSource.addEventListener('focus', () => {
    if (splitOpen && !sourceMode && !commitHtml()) splitSource.blur();
  });
  $<HTMLTextAreaElement>('split-source').addEventListener('input', (e) => {
    if (!splitOpen || sourceMode) return;
    const val = (e.target as HTMLTextAreaElement).value;
    loadRichText(val, $('wysiwyg-scroll').scrollTop);
    onSourceInput();
  });

  // 发布弹窗内整理中文排版（保留快捷键 Ctrl+Shift+T 与命令面板入口，整理后立即刷新发布预览）
  $('btn-cn-fix').addEventListener('click', () => {
    runCnTypography();
    if ($<HTMLDialogElement>('publish-dialog').open) {
      $('pub-platform').dispatchEvent(new Event('change'));
    }
  });
  $('btn-focus').addEventListener('click', () => setFocusMode(!focusMode));
  $('btn-soft-line-breaks').addEventListener('click', () => setSoftLineBreaks(!getSoftLineBreaks()));
  $('btn-typewriter').addEventListener('click', () => setTypewriterMode(!typewriterMode));
  $('btn-history').addEventListener('click', () => void openHistoryDialog());
  // Ctrl/Cmd + 鼠标滚轮调节文档显示字号（拦截 WebView2 默认整页缩放）
  window.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      // 模态弹窗打开时只拦默认页面缩放，避免误改正文大小
      if (document.querySelector('dialog[open]')) {
        wheelZoomAccum = 0;
        return;
      }
      let dy = e.deltaY;
      if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) dy *= 16;
      else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) dy *= 100;
      if (!dy) return;

      // 普通鼠标滚轮单格（通常 |dy| >= 40）直接稳步进 1px；触控板小增量累加到阈值再步进
      if (Math.abs(dy) >= 40) {
        wheelZoomAccum = 0;
        stepEditorFontSize(dy < 0 ? 1 : -1);
      } else {
        if ((wheelZoomAccum > 0 && dy < 0) || (wheelZoomAccum < 0 && dy > 0)) {
          wheelZoomAccum = 0;
        }
        wheelZoomAccum += dy;
        if (Math.abs(wheelZoomAccum) >= WHEEL_ZOOM_THRESHOLD) {
          const dir = wheelZoomAccum < 0 ? 1 : -1;
          wheelZoomAccum = 0;
          stepEditorFontSize(dir);
        }
      }
    },
    { passive: false }
  );

  const saveOnBlur = () => tabs.forEach(triggerAuto);
  window.addEventListener('blur', saveOnBlur);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveOnBlur();
    else checkDiagramDate();
  });
  // 浏览器预览仍保留关闭提示，桌面端由窗口关闭请求统一处理。
  window.addEventListener('beforeunload', (e) => {
    if (isClosingWindow) return;
    flushEditorFontSizeSave();
    flushEditorLineHeightSave();
    if (tabs.some((t) => t.dirty || t.missingOnDisk || hasPendingHtml(t))) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // HTML 输入框会拦截冒泡，只在捕获阶段接管文档快捷键。
  richScroll.addEventListener('keydown', e => {
    if (!(e.target instanceof HTMLTextAreaElement) || !e.target.matches('.raw-html-source') ||
        !(e.ctrlKey || e.metaKey) || e.altKey || composing || e.isComposing || e.keyCode === 229 || isClosingWindow) return;
    const key = e.key.toLowerCase();
    if (key !== 's' && (e.shiftKey || !['w', '/'].includes(key))) return;
    e.preventDefault();
    if (key === 's') void saveActiveTab(e.shiftKey);
    else if (key === 'w') void closeTab(activeTabId);
    else toggleSourceMode();
  }, true);

  // 全局快捷键
  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || composing || e.defaultPrevented || deferToDialog(e) || isClosingWindow) return;
    const mod = e.ctrlKey || e.metaKey;
    if ($('math-popover').classList.contains('hidden') && $('slash-menu').classList.contains('hidden')) {
      if (mod && e.key.toLowerCase() === 'j' && (isFindBarFocused() || blueEd.editor.view.composing)) return;
      if (immersivePeek.handleKeyDown(e)) return;
      if (e.key === 'F11' && !mod && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        if (!e.repeat) toggleImmersive();
        return;
      }
      if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        openCmdPalette();
        return;
      }
    }
    if (mod && e.altKey && e.shiftKey && (e.key === '0' || e.code === 'Digit0')) {
      // 盲操急救：无视样式状态，直接清空外部主题和内联 CSS
      e.preventDefault();
      resetCustomAppearance();
    } else if (e.key === 'F1') {
      e.preventDefault();
      openHelpDialog();
    } else if (mod && !e.shiftKey && !e.altKey && e.key === ',') {
      e.preventDefault();
      void openSettingsDialog();
    } else if (mod && !e.altKey && (e.key === '=' || e.key === '+' || e.code === 'NumpadAdd')) {
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) stepEditorFontSize(1);
    } else if (mod && !e.altKey && (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract')) {
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) stepEditorFontSize(-1);
    } else if (mod && !e.shiftKey && !e.altKey && (e.key === '0' || e.code === 'Numpad0')) {
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) resetEditorFontSize();
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCmdPalette();
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveActiveTab(false);
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveActiveTab(true);
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      void pickAndOpenFile();
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      createTab({ title: '未命名.md', content: '' });
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      void closeTab(activeTabId);
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      immersivePeek.closeQuickMenu();
      openFindBar();
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      toggleSidebar(true, false);
      switchSidebarPane('search', { persist: false, autoFocus: true });
    } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') {
      // 编辑区外 Ctrl+B 切换侧栏（编辑区内留给加粗）
      if (!document.activeElement?.closest('.ProseMirror')) {
        e.preventDefault();
        toggleSidebar();
      }
    } else if (mod && e.key === '\\') {
      e.preventDefault();
      toggleSplitPane();
    } else if (mod && e.key === '/') {
      e.preventDefault();
      toggleSourceMode();
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 't') {
      e.preventDefault();
      runCnTypography();
    } else if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      toggleLightDarkSkin();
    } else if (
      (e.key === 'F2' || e.key === 'Delete') &&
      !mod &&
      !e.shiftKey &&
      !e.altKey &&
      !document.querySelector('dialog[open]') &&
      !document.activeElement?.closest('.ProseMirror, input, textarea, select, [contenteditable="true"]') &&
      !immersiveMode && !immersivePeek.isQuickMenuOpen() &&
      !$('sidebar').classList.contains('hidden') &&
      !$('pane-files').classList.contains('hidden') &&
      getSelectedTree().path &&
      getSelectedTree().kind
    ) {
      e.preventDefault();
      const selected = getSelectedTree();
      if (e.key === 'F2') startInlineTreeRename(selected.path!, selected.kind!);
      else void deleteTreeItem(selected.path!, selected.kind!);
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      openPublishDialog('wechat');
    } else if (mod && e.altKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      void copySelectionAsMarkdown();
    }
  });
}

async function restoreStartup(startupFiles: string[]): Promise<void> {
  const previous = isSessionOwner && settings.restoreSession === true && settings.lastSession
    ? normalizeSession(settings.lastSession) : null;
  const results: ReadResult<unknown>[] = [];
  if (previous?.workspaceDir) results.push(await restoreWorkspaceDir(previous.workspaceDir));
  if (previous && settings.restoreSession === true) {
    const files = await readSessionFiles(previous.files, bridge.readTextFile);
    results.push(...files);
    for (const result of files) {
      if (result.status === 'ok') appendTab({ ...result.value, title: result.value.name });
    }
  }

  // 每次等待期间 Finder 都可能继续送来文件，直到队列清空再激活编辑器。
  pendingExternalFiles.unshift(...startupFiles);
  let external: DocTab | null = null;
  let failedExternal = 0;
  while (pendingExternalFiles.length) {
    const path = pendingExternalFiles.shift()!;
    const existing = tabs.find(tab => isSamePath(tab.path, path));
    if (existing) {
      external = existing;
      continue;
    }
    const result = await readWithTimeout(() => bridge.readTextFile(path));
    if (result.status === 'ok') external = appendTab({ ...result.value, title: result.value.name });
    else failedExternal++;
  }
  const target = chooseActiveTab(tabs, external, previous?.activePath);
  if (target) activateTab(target.id);
  else createTab({ title: '欢迎体验.md', content: WELCOME_MD });
  if (!hasWorkspaceDir()) void refreshFileTree();
  const skipped = results.filter(result => result.status !== 'ok').length + failedExternal;
  if (skipped) showToast(`有 ${skipped} 个文件或文件夹已移动或无法访问，已自动跳过`);

  sessionSaver.resume(settingRevision ? null : previous);
  bootReady = true;
  if (settingRevision || shouldSaveAfterRestore(results, !!external)) onSessionChange();
}

async function recoverDrafts(): Promise<void> {
  // 仅由会话主窗口询问，后端会跳过仍在运行的实例。
  if (!isSessionOwner) return;
  const latest = new Map<string, DraftRecord>();
  for (const draft of await bridge.draftList()) {
    if ((latest.get(draft.id)?.savedAt ?? -1) < draft.savedAt) latest.set(draft.id, draft);
  }
  const drafts = [...latest.values()].filter(draft => {
    if (!draft.content.trim() || tabs.some(t => (t.draftId ?? t.id) === draft.id)) return false;
    const open = tabs.find(t => isSamePath(t.path, draft.path));
    return !open || open.dirty || open.content !== draft.content;
  }).sort((a, b) => b.savedAt - a.savedAt);
  if (!drafts.length) return;
  const titles = drafts.map(draft => draft.path ? basename(draft.path) : `未命名 · ${draft.content.trim().slice(0, 24)}`);
  const choice = await showConfirmDialog({
    title: `找到 ${drafts.length} 份未保存的草稿`,
    message: `${titles.join('\n')}\n\n恢复后不会改动磁盘文件。取消会保留草稿，下次启动再询问。`,
    primaryText: '恢复未保存草稿', secondaryText: '丢弃这些草稿', cancelText: '取消',
  });
  if (choice === 'secondary') {
    await Promise.all(drafts.map(draft => bridge.draftClear(draft.id)));
    return;
  }
  if (choice !== 'primary' || !commitHtml()) return;
  const writes: Promise<void>[] = [];
  for (const draft of drafts) {
    const existing = tabs.find(t => isSamePath(t.path, draft.path));
    // 同一文件有多份草稿或已开始编辑时，把额外的版本单独打开。
    const tab = existing && !existing.dirty && !existing.saveQueue ? existing : appendTab({
      path: existing ? null : draft.path,
      title: existing ? `${existing.title}（草稿副本）` : basename(draft.path),
    });
    tab.draftId = draft.id;
    tab.recoveredFromDraft = true;
    tab.diskFingerprint = draft.baseFingerprint ?? null;
    tab.content = draft.content;
    tab.editRevision++;
    tab.dirty = true;
    if (tab === getActiveTab()) activeTabId = '';
    activateTab(tab.id);
    // 沿用原 ID，后端会在本实例写入成功后再清理旧副本。
    saveDraftNow(tab);
    if (tab.draftQueue) writes.push(tab.draftQueue);
  }
  await Promise.all(writes);
}

async function bootstrap(): Promise<void> {
  sessionSaver.pause();
  await bridge.onWindowCloseRequested(async ev => {
    ev.preventDefault();
    if (isClosingWindow) return;
    await prepareExit();
  });
  let externalQueue = Promise.resolve();
  await bridge.onOpenFiles(paths => {
    if (!bootReady) {
      pendingExternalFiles.push(...paths);
      return;
    }
    externalQueue = externalQueue.then(async () => {
      for (const path of paths) await openFileByPath(path);
    });
  });
  applyPlatformClasses();
  bindEvents();

  // macOS 上用系统习惯的 ⌘K 展示命令面板快捷键
  if (isMac()) {
    const btn = $('btn-cmd');
    const kbd = btn.querySelector('kbd');
    if (kbd) kbd.textContent = '⌘ K';
    btn.title = '命令面板 (⌘K 或 ⌘⇧P)';
    peekTrigger.querySelector('kbd')!.textContent = '⌘J';
    peekTrigger.title = '大纲目录 (⌘J)';
    $('btn-settings').title = '设置中心 (⌘,)';
  }

  settings = await bridge.settingsGet();
  applyLineBreakDisplay();
  if (wasSettingsLoadFailed()) {
    settings.autoSave = false;
    showToast('设置读取失败，本次已暂停自动保存');
  }
  applyShowReadingTime(settings.showReadingTime !== false);
  setImmersiveWing(settings.immersiveWing === 'desk' ? 'desk' : 'mist', false);
  bindStage();
  updateSplitControls();
  isSessionOwner = await bridge.sessionIsOwner().catch(() => false);
  const startupFiles = await bridge.consumeStartupFiles();
  await bootstrapAppearance();

  if (settings.sidebar === false) toggleSidebar(false, false);
  switchSidebarPane(normalizeSidebarPane(settings.sidebarPane), { persist: false, autoFocus: false });
  if (settings.focusMode) setFocusMode(true);
  if (settings.typewriterMode) setTypewriterMode(true);
  applyEditorFontSize(
    typeof settings.editorFontSize === 'number' ? settings.editorFontSize : DEFAULT_EDITOR_FONT_SIZE,
    { persist: false, toast: false }
  );
  applyEditorLineHeight(
    typeof settings.editorLineHeight === 'number' ? settings.editorLineHeight : DEFAULT_EDITOR_LINE_HEIGHT,
    { persist: false, toast: false }
  );
  applySidebarWidth(
    typeof settings.sidebarWidth === 'number' ? settings.sidebarWidth : DEFAULT_SIDEBAR_WIDTH,
    false
  );
  applyEditorWidth(
    settings.editorWidth ?? settings.editorMaxWidth ?? DEFAULT_EDITOR_WIDTH,
    { persist: false, fullWidth: settings.editorFullWidth === true }
  );

  await bridge.onExternalFileChanged((ev) => void handleExternalFileChange(ev));
  await restoreStartup(startupFiles);
  await recoverDrafts().catch(err => showToast(`处理未保存草稿失败：${err}`));

  if (isTauri()) {
    void initNativeFileDrop({
      openFileByPath,
      openWorkspaceDir: dir => openWorkspaceFolder(dir, { persist: false }),
      showToast,
    }).then(destroy => {
      // 用户取消关闭时仍需保留拖放功能。
      window.addEventListener('beforeunload', event => {
        if (!event.defaultPrevented) destroy();
      });
      window.addEventListener('pagehide', destroy, { once: true });
    }).catch(err => console.warn('未能启用文件拖放', err));
  }

  // 底部版本号显示当前版本；启动 3 秒后纯后台静默检查更新（绝不自动弹窗打断写作）
  void bridge.getAppVersion().then((v) => {
    setCachedAppVersion(v);
    const label = fmtVer(v);
    $('btn-version').textContent = label;
    $('btn-version').title = `当前版本 ${label} · 点击检查在线更新`;
  });
  if (settings.autoCheckUpdate !== false) {
    window.setTimeout(() => void checkUpdatesSilently(), 3000);
  }

  // 暴露便捷调试句柄用于性能测速与自动化回归验证
  (window as unknown as Record<string, unknown>).__blueV1 = {
    editor: blueEd,
    openFileByPath,
    setWorkspaceDir,
    applySkin,
    setThemeMode,
    toggleLightDarkSkin,
    applySidebarWidth,
    applyEditorWidth,
    applyEditorLineHeight,
    showConfirmDialog,
    showInputDialog,
    openSettingsDialog,
    applyShowPublishButton,
    openPublishDialog,
    openCmdPalette,
    openHelpDialog,
    openUpdateDialog,
    runCnTypography,
    sampleWindowChrome,
    getMarkdown: getCurrentMarkdown,
    benchmarkLoad: (md: string) => loadRichText(md),
    benchmarkSerialize: () => {
      const t0 = performance.now();
      const out = blueEd.getMarkdown();
      return { ms: Math.round((performance.now() - t0) * 10) / 10, bytes: out.length };
    },
  };
}

void bootstrap();
