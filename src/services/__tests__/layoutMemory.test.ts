import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { bridge } from '../bridge';
import {
  clampSidebarDragWidth, clampSidebarPreference, normalizeSidebarPane, sidebarDragPreference,
} from '../../ui/sidebarState';

describe('浏览器预览', () => {
  it.each(['null', '"不是设置对象"', '[]', '[1]', '42', 'false', '{bad json'])('异常设置 %s 按默认值运行，不覆盖原文', async raw => {
    const key = 'blue-editor-v1-settings';
    localStorage.setItem(key, raw);
    try {
      expect(await bridge.settingsGet()).toEqual({});
      expect(localStorage.getItem(key)).toBe(raw);
      await bridge.settingsSet({ sidebarWidth: 320 });
      expect(localStorage.getItem(key)).toBe(raw);
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('底栏版本与项目版本一致', async () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(await bridge.getAppVersion()).toBe(pkg.version);
  });

  it('底栏和设置中心的松烟缩略图与实际主题一致', () => {
    const style = document.createElement('style');
    style.textContent = ['themes', 'app'].map(name => readFileSync(`src/styles/${name}.css`, 'utf8')).join('\n');
    document.head.append(style);
    document.documentElement.dataset.skin = 'dusk';
    try {
      const theme = getComputedStyle(document.documentElement);
      for (const attr of ['data-skin-card', 'data-skin-opt']) {
        const button = document.createElement('button');
        button.setAttribute(attr, 'dusk');
        document.body.append(button);
        const thumb = getComputedStyle(button);
        for (const part of ['bg', 'panel', 'card', 'text', 'accent', 'border']) {
          const color = theme.getPropertyValue(`--ui-${part}`).trim();
          expect(color).toMatch(/^#[0-9a-f]{6}$/i);
          expect(thumb.getPropertyValue(`--thumb-${part}`).trim()).toBe(color);
        }
        button.remove();
      }
    } finally {
      style.remove();
      delete document.documentElement.dataset.skin;
    }
  });
});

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
