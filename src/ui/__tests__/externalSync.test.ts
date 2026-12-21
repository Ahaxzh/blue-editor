// 外部文件先删后建状态机：干净标签不能被 removed 误标成未保存

import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridge, type ReadFileResp } from '../../services/bridge';
import { decideExternalChangeAction, handleExternalFileChange, initExternalSync, invalidateExternalReload, loadDiskVersion } from '../externalSync';
import type { DocTab } from '../types';

const makeTab = (patch: Partial<DocTab> = {}): DocTab => ({
  id: 'tab-1',
  title: 'note.md',
  path: 'C:/notes/note.md',
  content: '原文',
  dirty: false,
  eol: 'LF',
  externalChange: null,
  missingOnDisk: false,
  ...patch,
});

/** 模拟主流程按决策落地状态，不含渲染与磁盘读取 */
function step(tab: DocTab, kind: 'modified' | 'removed') {
  const action = decideExternalChangeAction(tab, kind);
  if (action === 'mark-removed') {
    tab.externalChange = 'removed';
    tab.missingOnDisk = true;
  }
  if (action === 'conflict') {
    tab.missingOnDisk = false;
    tab.externalChange = 'modified';
  }
  if (action === 'reload') {
    tab.dirty = false;
    tab.externalChange = null;
    tab.missingOnDisk = false;
  }
  return action;
}

/** 模拟横幅「忽略」：只收起横幅，不清磁盘缺失标记 */
function ignoreBanner(tab: DocTab) {
  tab.externalChange = null;
}

describe('decideExternalChangeAction', () => {
  it('干净标签收到 modified 时自动刷新', () => {
    expect(step(makeTab(), 'modified')).toBe('reload');
  });

  it('脏标签收到 modified 时进入冲突态，绝不覆盖', () => {
    const tab = makeTab({ dirty: true, content: '用户新写的内容' });
    expect(step(tab, 'modified')).toBe('conflict');
    expect(tab.dirty).toBe(true);
    expect(tab.externalChange).toBe('modified');
    expect(tab.content).toBe('用户新写的内容');
  });

  it('干净标签收到 removed 时只标 externalChange，保持 dirty=false', () => {
    const tab = makeTab();
    expect(step(tab, 'removed')).toBe('mark-removed');
    expect(tab.externalChange).toBe('removed');
    expect(tab.missingOnDisk).toBe(true);
    expect(tab.dirty).toBe(false);
  });

  it('忽略横幅后仍保留 missingOnDisk，磁盘恢复后自动刷新并清标记', () => {
    const tab = makeTab();
    step(tab, 'removed');
    ignoreBanner(tab);
    expect(tab.externalChange).toBeNull();
    expect(tab.missingOnDisk).toBe(true);
    expect(tab.dirty).toBe(false);

    expect(step(tab, 'modified')).toBe('reload');
    expect(tab.missingOnDisk).toBe(false);
    expect(tab.externalChange).toBeNull();
    expect(tab.dirty).toBe(false);
  });

  it('git checkout 先删后建：干净标签 removed 后紧接 modified 会恢复自动刷新并清横幅', () => {
    const tab = makeTab();
    step(tab, 'removed');
    expect(tab.externalChange).toBe('removed');
    expect(tab.dirty).toBe(false);

    expect(step(tab, 'modified')).toBe('reload');
    expect(tab.externalChange).toBeNull();
    expect(tab.missingOnDisk).toBe(false);
    expect(tab.dirty).toBe(false);
  });

  it('脏标签 removed 后紧接 modified 仍进入冲突态，不丢用户输入', () => {
    const tab = makeTab({ dirty: true, content: '未保存的草稿' });
    step(tab, 'removed');
    expect(tab.dirty).toBe(true);

    expect(step(tab, 'modified')).toBe('conflict');
    expect(tab.externalChange).toBe('modified');
    expect(tab.dirty).toBe(true);
    expect(tab.content).toBe('未保存的草稿');
  });
});

function disk(content: string): ReadFileResp {
  return { path: 'C:/notes/note.md', name: 'note.md', content, encoding: 'utf8', eol: 'LF' };
}

function setup(dirty = false) {
  document.body.innerHTML = '<textarea id="source-editor"></textarea><div id="wysiwyg-scroll"></div><span id="stat-perf"></span>';
  const tab = { ...makeTab({ dirty }), editRevision: 0 };
  const showToast = vi.fn();
  const apply = vi.fn((_tab: unknown, file: ReadFileResp) => { tab.content = file.content; tab.editRevision++; });
  const invalidate = vi.fn();
  const read = vi.spyOn(bridge, 'readTextFile').mockResolvedValue(disk('磁盘稿'));
  const snap = vi.spyOn(bridge, 'historySnap').mockResolvedValue('saved');
  initExternalSync({
    getTabs: () => [tab], getActiveTab: () => tab, getActiveTabId: () => tab.id,
    renderTabBar: vi.fn(), getCurrentMarkdown: () => tab.content,
    applyDiskVersion: apply, onExternalInvalidated: invalidate, showToast,
    saveActiveTab: async () => true,
  });
  const change = () => handleExternalFileChange({ kind: 'modified', path: tab.path!, timestamp: 1 });
  return { tab, apply, read, snap, showToast, change, invalidate };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('加载磁盘稿', () => {
  it('同文变大也通知主控，超限不改稿且立即清缓存', async () => {
    const { tab, read, apply, change, invalidate, snap, showToast } = setup();
    const file = { ...disk(tab.content), diskBytes: 2_000_000, encoding: 'gbk' };
    read.mockResolvedValueOnce(file).mockRejectedValueOnce('[TOO_LARGE] 文件超过 10 MB');
    await change();
    expect(apply).toHaveBeenCalledWith(tab, file, false, '原文', undefined);
    await change();
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(snap).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/超过 10 MB/));
    expect(showToast.mock.calls.flat().join('')).not.toContain('TOO_LARGE');
  });
  it.each([true, false])('备份失败不覆盖当前稿（手动加载：%s）', async manual => {
    const { tab, apply, snap, showToast, change } = setup(manual);
    snap.mockRejectedValue('磁盘空间不足');
    await (manual ? loadDiskVersion() : change());
    expect(snap).toHaveBeenCalledWith(tab.path, '原文', 'backup');
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('备份当前稿失败'));
    expect(apply).not.toHaveBeenCalled();
    expect(tab.content).toBe('原文');
    expect(tab.dirty).toBe(manual);
  });

  it('连续刷新时，旧读盘结果不得覆盖新响应', async () => {
    const { tab, apply, read, change } = setup();
    let finish!: (file: ReadFileResp) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const older = change();
    await change();
    finish(disk('更早的磁盘稿'));
    await older;
    expect(tab.content).toBe('磁盘稿');
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it.each(['输入', '切页后返回', '文件被删除'])('备份期间发生%s，不再加载', async kind => {
    const { tab, apply, snap } = setup(true);
    let finish!: () => void;
    snap.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('unchanged'); }));
    const loading = loadDiskVersion();
    await vi.waitFor(() => expect(snap).toHaveBeenCalled());
    if (kind === '输入') tab.editRevision++;
    if (kind === '切页后返回') invalidateExternalReload(tab);
    if (kind === '文件被删除') await handleExternalFileChange({ kind: 'removed', path: tab.path!, timestamp: 2 });
    finish();
    await loading;
    expect(apply).not.toHaveBeenCalled();
    expect(tab.dirty).toBe(true);
  });
});

