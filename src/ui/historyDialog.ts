// 版本时光机：历史快照列表、红绿逐行 Diff 与恢复

import DiffMatchPatch from 'diff-match-patch';
import { bridge } from '../services/bridge';
import { $ } from './dom';

export interface HistoryConfirmOptions {
  title: string;
  message: string;
  primaryText: string;
  cancelText?: string;
  danger?: boolean;
}

export interface HistoryDialogDeps {
  getActiveTab: () => { title: string; path: string | null } | null;
  getMarkdown: () => string;
  setEditorMarkdown: (md: string) => void;
  /** 恢复后由 main 同步标签内容、未保存状态与标签栏 */
  onRestored: (content: string) => void;
  showToast: (msg: string) => void;
  showConfirmDialog: (opts: HistoryConfirmOptions) => Promise<'primary' | 'secondary' | 'cancel'>;
}

let deps: HistoryDialogDeps | null = null;
let selectedTs: number | null = null;

function d(): HistoryDialogDeps {
  if (!deps) throw new Error('版本时光机尚未初始化');
  return deps;
}

export function initHistoryDialog(next: HistoryDialogDeps): void {
  deps = next;
}

/** 红绿逐行 Diff：旧内容红色删除，新内容绿色新增；时光机、AI 与外部冲突共用 */
export function renderDiffHtml(container: HTMLElement, oldText: string, newText: string): void {
  const dmp = new DiffMatchPatch();
  const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(oldText, newText);
  const diffs = dmp.diff_main(chars1, chars2, false);
  dmp.diff_charsToLines_(diffs, lineArray);
  container.replaceChildren();
  let hasRows = false;
  for (const [op, text] of diffs) {
    for (const line of text.split('\n')) {
      if (!line) continue;
      hasRows = true;
      const row = document.createElement('div');
      row.className = `dl ${op === 1 ? 'add' : op === -1 ? 'del' : 'same'}`;
      row.textContent = `${op === 1 ? '+ ' : op === -1 ? '- ' : '  '}${line}`;
      container.appendChild(row);
    }
  }
  if (!hasRows) {
    const tip = document.createElement('div');
    tip.className = 'empty-tip';
    tip.textContent = '与当前文档内容完全一致';
    container.append(tip);
  }
}

async function selectHistorySnap(docPath: string, ts: number, itemEl: HTMLElement): Promise<void> {
  selectedTs = ts;
  $('hist-list').querySelectorAll('.hist-item').forEach((el) => el.classList.remove('sel'));
  itemEl.classList.add('sel');
  try {
    const snapText = await bridge.historyRead(docPath, ts);
    renderDiffHtml($('hist-diff'), snapText, d().getMarkdown());
  } catch (err) {
    const tip = document.createElement('div');
    tip.className = 'empty-tip';
    tip.textContent = `读取快照失败: ${err}`;
    $('hist-diff').replaceChildren(tip);
  }
}

export async function openHistoryDialog(): Promise<void> {
  const tab = d().getActiveTab();
  if (!tab?.path) {
    d().showToast('未命名文档暂无版本时光机（保存后自动开始记录）');
    return;
  }
  const dlg = $<HTMLDialogElement>('history-dialog');
  const listEl = $('hist-list');
  const diffEl = $('hist-diff');
  listEl.replaceChildren();
  diffEl.replaceChildren();
  selectedTs = null;

  const snaps = await bridge.historyList(tab.path);
  if (!snaps.length) {
    const tip = document.createElement('div');
    tip.className = 'empty-tip';
    tip.textContent = '还没有历史快照';
    const hint = document.createElement('small');
    hint.textContent = '每次保存时，这里都会留下一份记录';
    tip.append(hint);
    diffEl.append(tip);
  } else {
    snaps.forEach((s, idx) => {
      const div = document.createElement('div');
      div.className = 'hist-item';
      const date = document.createElement('div');
      date.textContent = new Date(s.ts).toLocaleString();
      const size = document.createElement('div');
      size.className = 'muted-tip';
      size.textContent = `${(s.size / 1024).toFixed(1)} KB${idx === 0 ? ' · 最新' : ''}`;
      div.append(date, size);
      div.addEventListener('click', () => void selectHistorySnap(tab.path!, s.ts, div));
      listEl.appendChild(div);
    });
    const first = listEl.firstElementChild as HTMLElement | null;
    if (first) void selectHistorySnap(tab.path, snaps[0].ts, first);
  }
  dlg.showModal();
}

/** 绑定恢复与清空按钮（main 的 bindEvents 调用一次） */
export function bindHistoryDialogEvents(): void {
  $('btn-hist-restore').addEventListener('click', async () => {
    const tab = d().getActiveTab();
    if (!tab?.path || selectedTs === null) return;
    const ts = selectedTs;
    try {
      await bridge.historySnap(tab.path, d().getMarkdown());
      const content = await bridge.historyRead(tab.path, ts);
      d().setEditorMarkdown(content);
      d().onRestored(content);
      $<HTMLDialogElement>('history-dialog').close();
      d().showToast('已恢复到所选历史版本');
    } catch (err) {
      d().showToast(`恢复失败: ${err}`);
    }
  });
  $('btn-hist-clear').addEventListener('click', async () => {
    const tab = d().getActiveTab();
    if (!tab?.path) return;
    const choice = await d().showConfirmDialog({
      title: '清空版本历史',
      message: `确定清空「${tab.title}」的全部历史快照吗？清空后无法恢复。`,
      primaryText: '确认清空',
      cancelText: '取消',
      danger: true,
    });
    if (choice !== 'primary') return;
    await bridge.historyClear(tab.path);
    $<HTMLDialogElement>('history-dialog').close();
    d().showToast('已清空版本历史');
  });
}
