import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridge } from '../../services/bridge';
import {
  chooseActiveTab, createSessionSaver, normalizeSession, readSessionFiles, restoreSetting,
  sameSession, SESSION_RESTORE_TIMEOUT_MS, shouldSaveAfterRestore,
} from '../session';

const snapshot = (file: string) => normalizeSession({ files: [file], activePath: file });
const a = snapshot('/a.md');
const b = snapshot('/b.md');
const c = snapshot('/c.md');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('会话快照', () => {
  it('保留原路径和顺序，清理旧盘符、重复项、相对路径和不支持的文件', () => {
    const files = ['C:\\Note.MD', '\\\\Server\\Share\\笔记.markdown', '/Users/me/a.mdown', 'D:/a.txt'];
    expect(normalizeSession({
      workspaceDir: 'E:', activePath: 'c:/note.md',
      files: [null, false, 1, {}, 'a.md', 'C:a.md', '\\a.md', '/a.png', ...files, 'c:/note.md'],
    })).toEqual({ workspaceDir: 'E:\\', activePath: files[0], files });
    expect(normalizeSession({ workspaceDir: 'relative', files: 'bad', activePath: 1 }))
      .toEqual({ workspaceDir: null, files: [], activePath: null });
  });

  it('最多保留 20 个文件，丢弃不在标签里的激活路径', () => {
    const files = Array.from({ length: 24 }, (_, i) => `/文档/${i}.md`);
    const session = normalizeSession({ files, activePath: files[21] });
    expect(session.files).toEqual(files.slice(0, 20));
    expect(session.activePath).toBeNull();
    expect(sameSession(session, { ...session, files: [...session.files].reverse() })).toBe(false);
    expect(sameSession(session, { ...session, workspaceDir: '/' })).toBe(false);
    expect(sameSession(session, { ...session, activePath: files[0] })).toBe(false);
  });

  it('按最后成功打开的外部文件、上次激活、首个标签的顺序选择', () => {
    const tabs = [a, b, c].map(item => ({ path: item.activePath }));
    expect(chooseActiveTab(tabs, tabs[2], b.activePath)).toBe(tabs[2]);
    expect(chooseActiveTab(tabs, null, b.activePath)).toBe(tabs[1]);
    expect(chooseActiveTab(tabs, null, '/missing.md')).toBe(tabs[0]);
    expect(chooseActiveTab([], null)).toBeUndefined();
  });
});

describe('自动保存', () => {
  it('恢复时暂停，连续变更只写最后一次，重复快照不写', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => true);
    const saver = createSessionSaver(save);
    saver.pause();
    saver.schedule(a);
    await saver.flush();
    saver.resume();
    saver.schedule(a);
    saver.schedule(b);
    await vi.advanceTimersByTimeAsync(299);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledWith(b);
    saver.schedule({ ...b });
    await saver.flush();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('写入途中合并新变化，多次刷新也不能乱序', async () => {
    let finish!: (ok: boolean) => void;
    const save = vi.fn(async () => true).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const saver = createSessionSaver(save);
    saver.schedule(a);
    const first = saver.flush();
    saver.schedule(b);
    const second = saver.flush();
    saver.schedule(c);
    expect(save).toHaveBeenCalledTimes(1);
    finish(true);
    await Promise.all([first, second]);
    expect(save.mock.calls).toEqual([[a], [c]]);
  });

  it('取消时清空待写任务，旧回执不能阻止重新开启后保存', async () => {
    let finish!: (ok: boolean) => void;
    const save = vi.fn(async () => true).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const saver = createSessionSaver(save);
    saver.schedule(a);
    const first = saver.flush();
    saver.schedule(b);
    saver.cancel();
    finish(true);
    await first;
    saver.schedule(a);
    await saver.flush();
    expect(save.mock.calls).toEqual([[a], [a]]);
  });

  it('浏览器默认不写，关闭开关清空记录并拒绝迟到的写入', async () => {
    let raw = '{}';
    vi.stubGlobal('localStorage', {
      getItem: () => raw,
      setItem: (_key: string, value: string) => { raw = value; },
    });
    expect(await bridge.sessionIsOwner()).toBe(true);
    expect(await bridge.sessionSave(a)).toBe(false);
    await bridge.settingsSet(restoreSetting(true));
    expect(await bridge.sessionSave(a)).toBe(true);
    expect((await bridge.settingsGet()).lastSession).toEqual(a);
    await bridge.settingsSet(restoreSetting(false));
    expect(await bridge.sessionSave(b)).toBe(false);
    expect(await bridge.settingsGet()).toEqual({ restoreSession: false, lastSession: null });
  });
});

describe('启动读取', () => {
  it('最多并发四条，结果按原顺序返回，区分缺失与临时错误', async () => {
    vi.useFakeTimers();
    let busy = 0;
    let peak = 0;
    const read = readSessionFiles(['1', '2', '3', '4', '5', '6'], async path => {
      peak = Math.max(peak, ++busy);
      await new Promise(resolve => setTimeout(resolve, 10 - Number(path)));
      busy--;
      if (path === '3') throw '读取文件失败: (os error 2)';
      if (path === '6') throw '读取文件失败: (os error 32)';
      return path;
    });
    await vi.runAllTimersAsync();
    const results = await read;
    expect(peak).toBe(4);
    expect(results.map(r => r.status === 'ok' ? r.value : r.status))
      .toEqual(['1', '2', 'not_found', '4', '5', 'timeout_or_error']);
    expect(shouldSaveAfterRestore(results.slice(0, 5), false)).toBe(true);
    expect(shouldSaveAfterRestore(results, false)).toBe(false);
  });

  it('全部超时不覆盖原记录，成功打开外部文件后可以写入', async () => {
    vi.useFakeTimers();
    const read = readSessionFiles(['/a.md', '/b.md'], () => new Promise<never>(() => {}));
    await vi.advanceTimersByTimeAsync(SESSION_RESTORE_TIMEOUT_MS);
    const results = await read;
    expect(results.map(r => r.status)).toEqual(['timeout_or_error', 'timeout_or_error']);
    expect(shouldSaveAfterRestore(results, false)).toBe(false);
    expect(shouldSaveAfterRestore(results, true)).toBe(true);
  });
});
