import { describe, expect, it, vi } from 'vitest';
import { bridge } from '../bridge';
import {
  clampSidebarDragWidth, clampSidebarPreference, normalizeSidebarPane, sidebarDragPreference,
} from '../../ui/sidebarState';

describe('侧栏偏好', () => {
  it.each(['files', 'outline', 'search'])('保留合法标签 %s', (pane) => {
    expect(normalizeSidebarPane(pane)).toBe(pane);
  });

  it.each(['other', null, undefined])('无效标签 %s 回退到文件树', (pane) => {
    expect(normalizeSidebarPane(pane)).toBe('files');
  });

  it('恢复宽度只检查数字和固定范围', () => {
    expect([NaN, Infinity, 120, 480, 600].map(clampSidebarPreference)).toEqual([248, 248, 180, 480, 520]);
  });

  it('仅拖动时按窗口宽度限制上限', () => {
    expect(clampSidebarDragWidth(600, 1600)).toBe(520);
    expect(clampSidebarDragWidth(120, 1600)).toBe(180);
    expect(clampSidebarDragWidth(480, 602)).toBe(270);
    expect(clampSidebarDragWidth(480, 320)).toBe(180);
  });

  it('窄窗向外拖或回到起点时保留大宽度，向内拖才改变偏好', () => {
    expect(sidebarDragPreference(480, 270.9, 50, 602)).toBe(480);
    expect(sidebarDragPreference(480, 270.9, 0, 602)).toBe(480);
    expect(sidebarDragPreference(480, 270, -30, 600)).toBe(240);
  });

  it('浏览器连续保存宽度和标签时两个字段都保留', async () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    });
    try {
      await Promise.all([
        bridge.settingsSet({ sidebarWidth: 320 }),
        bridge.settingsSet({ sidebarPane: 'outline' }),
      ]);
      expect(await bridge.settingsGet()).toEqual({ sidebarWidth: 320, sidebarPane: 'outline' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
