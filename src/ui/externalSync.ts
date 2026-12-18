// 外部文件变更：监听引用计数、冲突决策、横幅刷新与红绿对比

import { bridge, type ExternalFileChangeEvent } from '../services/bridge';
import { $ } from './dom';
import { renderDiffHtml } from './historyDialog';
import { normPath } from './paths';
import type { DocTab } from './types';

export interface ExternalSyncDeps {
  getTabs: () => DocTab[];
  getActiveTab: () => DocTab | null;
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
      : `「${tab.title}」在外部被修改，当前文档有未保存改动`;
  $('ext-btn-primary').textContent = kind === 'removed' ? '重新保存' : '加载磁盘版本';
  $('ext-btn-diff').classList.toggle('hidden', kind === 'removed');
}

/** 用磁盘内容静默替换标签内容；激活标签保留当前滚动位置 */
function applyDiskContent(tab: DocTab, content: string, eol: 'LF' | 'CRLF', toast: boolean): void {
  const isActive = tab.id === d().getActiveTabId();
  const sourceMode = d().isSourceMode();
  const srcEl = $<HTMLTextAreaElement>('source-editor');
  const scroll = isActive ? (sourceMode ? srcEl.scrollTop : $('wysiwyg-scroll').scrollTop) : tab.scrollTop ?? 0;

  tab.content = content;
  tab.eol = eol;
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
  d().renderTabBar();
  if (toast) d().showToast(`「${tab.title}」已在外部更新，已自动刷新`);
}

export async function handleExternalFileChange(ev: ExternalFileChangeEvent): Promise<void> {
  const key = normPath(ev.path);
  const tabs = d().getTabs();
  const matched = tabs.filter((t) => t.path && normPath(t.path) === key);
  if (!matched.length) return;

  for (const tab of matched) {
    const action = decideExternalChangeAction(tab, ev.kind);
    if (action === 'mark-removed') {
      // 文件已不在磁盘：只提示，绝不把用户没改过的文档标成 dirty
      tab.externalChange = 'removed';
      tab.missingOnDisk = true;
      d().renderTabBar();
      if (tab.id === d().getActiveTabId()) refreshExternalBanner();
      continue;
    }
    if (action === 'conflict') {
      // 绝不覆盖未保存内容，只提示冲突
      tab.missingOnDisk = false;
      tab.externalChange = 'modified';
      if (tab.id === d().getActiveTabId()) refreshExternalBanner();
      continue;
    }

    try {
      const res = await bridge.readTextFile(tab.path!);
      if (!tabs.includes(tab)) continue;
      // 磁盘已重新可读，恢复标记后再按 dirty 决定刷新还是冲突
      tab.missingOnDisk = false;
      // 读盘期间用户可能开始输入，再确认一次，绝不覆盖新的未保存内容
      if (decideExternalChangeAction(tab, ev.kind) === 'conflict') {
        tab.externalChange = 'modified';
        if (tab.id === d().getActiveTabId()) refreshExternalBanner();
        continue;
      }
      const current = tab.id === d().getActiveTabId() ? d().getCurrentMarkdown() : tab.content;
      if (res.content === current) {
        if (tab.externalChange) {
          tab.externalChange = null;
          if (tab.id === d().getActiveTabId()) refreshExternalBanner();
        }
        continue;
      }
      applyDiskContent(tab, res.content, res.eol, tab.id === d().getActiveTabId());
    } catch {
      // 可能刚好被删除或暂时不可读，等下一轮事件再判断
    }
  }
}

async function loadDiskVersion(): Promise<void> {
  const tab = d().getActiveTab();
  if (!tab?.path) return;
  if (tab.dirty) {
    try {
      await bridge.historySnap(tab.path, d().getCurrentMarkdown());
    } catch {
      // 留档失败不阻断加载
    }
  }
  try {
    const res = await bridge.readTextFile(tab.path);
    applyDiskContent(tab, res.content, res.eol, false);
    d().showToast('已加载磁盘最新版本');
  } catch (err) {
    d().showToast(`读取磁盘版本失败: ${err}`);
  }
}

async function showExternalConflictDiff(): Promise<void> {
  const tab = d().getActiveTab();
  if (!tab?.path) return;
  try {
    const disk = await bridge.readTextFile(tab.path);
    $('conflict-title').textContent = `「${tab.title}」外部变更对比`;
    // 红色为磁盘版本，绿色为当前未保存内容
    renderDiffHtml($('conflict-diff'), disk.content, d().getCurrentMarkdown());
    $<HTMLDialogElement>('conflict-dialog').showModal();
  } catch (err) {
    d().showToast(`读取磁盘版本失败: ${err}`);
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
    // 只收起横幅；文件仍不在磁盘，关闭前仍需重新保存
    tab.externalChange = null;
    refreshExternalBanner();
  });
  $('conflict-btn-load').addEventListener('click', async () => {
    $<HTMLDialogElement>('conflict-dialog').close();
    await loadDiskVersion();
  });
}
