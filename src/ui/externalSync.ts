// 外部文件变更：监听引用计数、冲突决策、横幅刷新与红绿对比

import { bridge, type ExternalFileChangeEvent, type ReadFileResp } from '../services/bridge';
import { $ } from './dom';
import { renderDiffHtml } from './historyDialog';
import { normPath } from './paths';
import type { DocTab } from './types';

export type SyncTab = DocTab & {
  editRevision?: number;
  externalEventSeq?: number;
  externalBlocked?: boolean;
  diskFingerprint?: string | null;
  encoding?: string;
  savedContent?: string;
  saveQueue?: Promise<boolean>;
  pendingFinalSnapshot?: { path: string; content: string; fingerprint: string } | null;
};

export interface ExternalSyncDeps {
  getTabs: () => SyncTab[];
  getActiveTab: () => SyncTab | null;
  onDiskApplied?: (tab: SyncTab) => void;
  getActiveTabId: () => string;
  renderTabBar: () => void;
  getCurrentMarkdown: () => string;
  isSourceMode: () => boolean;
  /** 写入编辑器并返回渲染耗时 */
  setEditorMarkdown: (md: string, scrollTop: number) => number;
  refreshWordsAndOutline: () => void;
  syncSplitPane: () => void;
  showToast: (msg: string) => void;
  saveActiveTab: () => Promise<boolean>;
}

let deps: ExternalSyncDeps | null = null;

function d(): ExternalSyncDeps {
  if (!deps) throw new Error('外部文件同步尚未初始化');
  return deps;
}

export function initExternalSync(next: ExternalSyncDeps): void {
  deps = next;
}

/** 已监听路径 → 引用计数，多个标签共用同一文件时只注册一次 */
const watchRefs = new Map<string, { path: string; count: number }>();

export function retainWatch(path: string | null): void {
  if (!path) return;
  const key = normPath(path);
  const cur = watchRefs.get(key);
  if (cur) {
    cur.count += 1;
    return;
  }
  watchRefs.set(key, { path, count: 1 });
  void bridge.watchFile(path);
}

export async function releaseWatch(path: string | null): Promise<void> {
  if (!path) return;
  const key = normPath(path);
  const cur = watchRefs.get(key);
  if (!cur) return;
  cur.count -= 1;
  if (cur.count > 0) return;
  watchRefs.delete(key);
  await bridge.unwatchFile(cur.path);
}

export type ExternalChangeAction = 'reload' | 'conflict' | 'mark-removed';

/**
 * 纯决策：只有用户主动编辑过（dirty）才进入冲突态；
 * 仅磁盘文件消失只标记 externalChange，绝不冒充未保存改动。
 */
export function decideExternalChangeAction(
  tab: Pick<DocTab, 'dirty' | 'externalChange'>,
  kind: ExternalFileChangeEvent['kind']
): ExternalChangeAction {
  if (kind === 'removed') return 'mark-removed';
  return tab.dirty ? 'conflict' : 'reload';
}

export function refreshExternalBanner(): void {
  const banner = document.getElementById('external-change-banner');
  if (!banner) return;
  const tab = d().getActiveTab();
  const kind = tab?.externalChange;
  if (!kind) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  banner.dataset.kind = kind;
  $('external-change-text').textContent =
    kind === 'removed'
      ? `「${tab.title}」在磁盘上已被外部移动或删除`
      : `「${tab.title}」在外部被修改${tab.dirty ? '，当前文档有未保存改动' : '，尚未刷新'}`;
  $('ext-btn-primary').textContent = kind === 'removed' ? '重新保存' : '加载磁盘版本';
  $('ext-btn-diff').classList.toggle('hidden', kind === 'removed');
}

/** 用磁盘内容静默替换标签内容；激活标签保留当前滚动位置 */
function updateBaseline(tab: SyncTab, file: ReadFileResp) {
  tab.savedContent = file.content;
  tab.diskFingerprint = file.fingerprint ?? null;
  tab.encoding = file.encoding;
  tab.eol = file.eol;
  tab.externalBlocked = false;
}

function applyDiskContent(tab: SyncTab, file: ReadFileResp, toast: boolean): void {
  const { content } = file;
  const isActive = tab.id === d().getActiveTabId();
  const sourceMode = d().isSourceMode();
  const srcEl = $<HTMLTextAreaElement>('source-editor');
  const scroll = isActive ? (sourceMode ? srcEl.scrollTop : $('wysiwyg-scroll').scrollTop) : tab.scrollTop ?? 0;

  tab.content = content;
  tab.editRevision = (tab.editRevision ?? 0) + 1;
  updateBaseline(tab, file);
  tab.dirty = false;
  tab.externalChange = null;
  tab.missingOnDisk = false;

  if (isActive) {
    tab.scrollTop = scroll;
    if (sourceMode) {
      srcEl.value = content;
      srcEl.scrollTop = scroll;
      $('stat-perf').textContent = '源码模式';
    } else {
      const ms = d().setEditorMarkdown(content, scroll);
      $('stat-perf').textContent = `渲染 ${ms} ms`;
    }
    d().refreshWordsAndOutline();
    d().syncSplitPane();
    refreshExternalBanner();
  }
  d().onDiskApplied?.(tab);
  d().renderTabBar();
  if (toast) d().showToast(`「${tab.title}」已在外部更新，已自动刷新`);
}

const reloadSeq = new WeakMap<SyncTab, number>();

export function invalidateExternalReload(tab: SyncTab): void {
  reloadSeq.set(tab, (reloadSeq.get(tab) ?? 0) + 1);
}

function startRequest(tab: SyncTab) {
  invalidateExternalReload(tab);
  const seq = reloadSeq.get(tab);
  const { path, editRevision } = tab;
  const activeId = d().getActiveTabId();
  return () => reloadSeq.get(tab) === seq && d().getTabs().includes(tab) && tab.path === path
    && tab.editRevision === editRevision && d().getActiveTabId() === activeId;
}

async function reload(tab: SyncTab, manual: boolean): Promise<void> {
  const path = tab.path;
  if (!path) return;
  const valid = startRequest(tab);
  const active = tab.id === d().getActiveTabId();
  const markdown = () => active ? d().getCurrentMarkdown() : tab.content;
  const before = markdown();
  const unchanged = () => valid() && (manual || !tab.dirty) && before === markdown();
  let failure = '读取磁盘版本失败';
  try {
    const res = await bridge.readTextFile(path);
    if (!unchanged()) return;
    if (res.content === before && !manual) {
      updateBaseline(tab, res);
      tab.externalChange = null;
      tab.missingOnDisk = false;
      if (active) refreshExternalBanner();
      d().renderTabBar();
      return;
    }
    if (res.content !== before) {
      failure = '备份当前稿失败，已停止加载磁盘版本，正文未改动';
      await bridge.historySnap(path, before, 'backup');
      if (!unchanged()) return;
    }
    failure = '加载磁盘版本失败';
    applyDiskContent(tab, res, !manual && active);
    if (manual) d().showToast('已加载磁盘最新版本');
  } catch (err) {
    if (valid()) d().showToast(`「${tab.title}」${failure}：${err}`);
  }
}

export async function handleExternalFileChange(ev: ExternalFileChangeEvent): Promise<void> {
  const key = normPath(ev.path);
  const tabs = d().getTabs();
  const matched = tabs.filter((t) => t.path && normPath(t.path) === key);
  if (!matched.length) return;

  for (const tab of matched) {
    invalidateExternalReload(tab);
    tab.externalEventSeq = (tab.externalEventSeq ?? 0) + 1;
    tab.externalBlocked = true;
    const action = decideExternalChangeAction(tab, ev.kind);
    if (action === 'mark-removed') {
      // 文件已不在磁盘：只提示，绝不把用户没改过的文档标成 dirty
      tab.externalChange = 'removed';
      tab.missingOnDisk = true;
      d().renderTabBar();
      if (tab.id === d().getActiveTabId()) refreshExternalBanner();
      continue;
    }
    // 请求被打字、切页或备份失败打断时仍保留加载入口。
    tab.missingOnDisk = false;
    tab.externalChange = 'modified';
    if (tab.id === d().getActiveTabId()) refreshExternalBanner();
    if (action === 'reload' && !tab.saveQueue) await reload(tab, false);
  }
}

export async function loadDiskVersion(): Promise<void> {
  const tab = d().getActiveTab();
  if (tab?.saveQueue) return d().showToast('正在保存，请稍后再加载');
  if (tab?.path) await reload(tab, true);
}

export async function showExternalConflictDiff(): Promise<void> {
  const tab = d().getActiveTab();
  if (!tab?.path) return;
  const valid = startRequest(tab);
  try {
    const disk = await bridge.readTextFile(tab.path);
    if (!valid()) return;
    $('conflict-title').textContent = `「${tab.title}」外部变更对比`;
    // 红色为磁盘版本，绿色为当前未保存内容
    renderDiffHtml($('conflict-diff'), disk.content, d().getCurrentMarkdown());
    const dlg = $<HTMLDialogElement>('conflict-dialog');
    dlg.showModal();
    $('conflict-btn-load').onclick = () => {
      dlg.close();
      if (valid()) void loadDiskVersion();
      else d().showToast('文档已变化，请重新对比');
    };
  } catch (err) {
    if (valid()) d().showToast(`读取磁盘版本失败：${err}`);
  }
}

export function bindExternalChangeBanner(): void {
  $('ext-btn-primary').addEventListener('click', () => {
    const tab = d().getActiveTab();
    if (tab?.externalChange === 'removed') void d().saveActiveTab();
    else void loadDiskVersion();
  });
  $('ext-btn-diff').addEventListener('click', () => void showExternalConflictDiff());
  $('ext-btn-ignore').addEventListener('click', () => {
    const tab = d().getActiveTab();
    if (!tab) return;
    // 收起横幅不代表用户允许覆盖外部改动。
    tab.externalBlocked = true;
    invalidateExternalReload(tab);
    tab.externalChange = null;
    refreshExternalBanner();
  });
}
