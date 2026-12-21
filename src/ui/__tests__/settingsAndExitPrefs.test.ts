import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { createBlueEditor } from '../../editor/createEditor';
import type { AppSettings } from '../../services/bridge';
import { $ } from '../dom';

const rawIndex = readFileSync('index.html', 'utf8');
const page = new DOMParser().parseFromString(rawIndex, 'text/html');
const bootCode = readFileSync('public/boot.js', 'utf8');
const LS_SIDEBAR = 'blue-editor:boot-sidebar';
const LS_IMMERSIVE = 'blue-editor:boot-immersive';
const cleanup: (() => void)[] = [];

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
async function flush(times = 12) {
  for (let i = 0; i < times; i++) await vi.advanceTimersByTimeAsync(0);
}
const box = (id: string) => $<HTMLInputElement>(id);
function toggle(id: string, checked: boolean) {
  const el = box(id);
  el.checked = checked;
  el.dispatchEvent(new Event('change'));
}
function editSource(value: string) {
  const el = $<HTMLTextAreaElement>('source-editor');
  el.value = value;
  el.dispatchEvent(new Event('input'));
}
const closeShortcut = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true }));

function runBootScript(win: unknown = window) {
  new Function('window', 'document', bootCode)(win, document);
}

beforeEach(() => {
  document.body.replaceChildren(...page.body.cloneNode(true).childNodes);
  document.querySelectorAll('dialog').forEach(dlg => {
    dlg.showModal = () => { dlg.open = true; };
    dlg.close = () => { dlg.open = false; dlg.dispatchEvent(new Event('close')); };
  });
  localStorage.clear();
});

afterEach(() => {
  cleanup.splice(0).reverse().forEach(fn => fn());
  document.body.replaceChildren();
  document.body.className = '';
  document.documentElement.className = '';
  delete document.documentElement.dataset.skin;
  delete document.documentElement.dataset.immersiveWing;
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

interface BootOptions {
  desktop?: boolean;
  startupFiles?: string[];
  contents?: Record<string, string>;
  failBoot?: boolean;
  motion?: boolean;
}

async function boot(settings: AppSettings = {}, opts: BootOptions = {}) {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', (query?: string) => {
    // 仅「减少动态效果」查询按需放行过渡动画，其余查询（如深色模式）保持 false
    if (opts.motion && String(query).includes('prefers-reduced-motion')) {
      return Object.assign(new EventTarget(), { matches: true });
    }
    return media;
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  // jsdom 没有实现 Range 的布局矩形，补一个空矩形让 ProseMirror 的光标定位可运行
  if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => ({
      top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
    }) as DOMRect;
  }
  for (const target of [window as EventTarget, document as EventTarget]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      cleanup.push(() => target.removeEventListener(type, listener, options));
      add(type, listener, options);
    });
  }
  const runtime = await import('../../services/bridge');
  const { bridge } = runtime;
  const prefs: AppSettings = { autoSave: false, autoCheckUpdate: false, ...settings };
  vi.spyOn(bridge, 'settingsGet').mockResolvedValue(prefs);
  const saveSettings = vi.spyOn(bridge, 'settingsSet').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'consumeStartupFiles').mockResolvedValue(opts.startupFiles ?? []);
  vi.spyOn(bridge, 'draftList').mockResolvedValue([]);
  vi.spyOn(bridge, 'draftSave').mockResolvedValue(undefined);
  const draftClear = vi.spyOn(bridge, 'draftClear').mockResolvedValue(undefined);
  vi.spyOn(bridge, 'themesList').mockResolvedValue([]);
  vi.spyOn(bridge, 'onWindowCloseRequested').mockResolvedValue(() => {});
  const saveSession = vi.spyOn(bridge, 'sessionSave').mockResolvedValue(true);
  const error = opts.failBoot ? vi.spyOn(console, 'error').mockImplementation(() => {}) : undefined;
  if (opts.failBoot) {
    vi.spyOn(bridge, 'onExternalFileChanged').mockRejectedValue(new Error('模拟启动异常'));
  } else {
    vi.spyOn(bridge, 'onExternalFileChanged').mockResolvedValue(() => {});
  }
  if (opts.desktop) vi.spyOn(bridge, 'isDesktop').mockReturnValue(true);
  const read = vi.spyOn(bridge, 'readTextFile').mockImplementation(async (path: string) => ({
    path,
    name: path.split('/').pop() || path,
    content: opts.contents?.[path] ?? '原文\n',
    eol: 'LF' as const,
    encoding: 'utf8',
    fingerprint: 'a',
  }));
  const write = vi.spyOn(bridge, 'writeTextFile').mockResolvedValue({ fingerprint: 'b', snapshotStatus: 'saved' });
  const destroy = vi.spyOn(bridge, 'windowDestroy').mockResolvedValue(undefined);
  const win = window as unknown as {
    __blueV1?: {
      editor: ReturnType<typeof createBlueEditor>;
      openSettingsDialog: (tab?: string) => Promise<void>;
      getMarkdown: () => string;
    };
  };
  delete win.__blueV1;
  await import('../../main');
  if (opts.failBoot) {
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    vi.useFakeTimers();
    return { runtime, bridge, app: undefined as never, prefs, saveSettings, saveSession, write, read, destroy, draftClear, media, error };
  }
  await vi.waitFor(() => expect(win.__blueV1).toBeTruthy());
  const app = win.__blueV1!;
  app.editor.editor.view.setProps({ handleScrollToSelection: () => true });
  cleanup.push(() => app.editor.destroy());
  vi.useFakeTimers();
  return { runtime, bridge, app, prefs, saveSettings, saveSession, write, read, destroy, draftClear, media, error };
}
describe('设置中心轻整理', () => {
  it('严格保持 3 个页签，第二个页签更名为「写作与文件」', () => {
    const tabs = [...page.querySelectorAll<HTMLElement>('.settab')];
    expect(tabs.map(tab => [tab.dataset.set, tab.textContent])).toEqual([
      ['appearance', '外观与主题'],
      ['writing', '写作与文件'],
      ['about', '更新与关于'],
    ]);
    for (const id of ['set-pane-appearance', 'set-pane-writing', 'set-pane-about']) {
      expect(page.getElementById(id)).toBeTruthy();
    }
  });

  it('「外观与主题」分为 4 个清晰小节，界面显示与高级外观就位', () => {
    const pane = page.getElementById('set-pane-appearance')!;
    const sections = [...pane.querySelectorAll(':scope > .set-section')];
    expect(sections).toHaveLength(4);

    const [skin, typography, display, advanced] = sections;
    expect(sections.map(section => section.querySelector('.set-section-title')!.textContent)).toEqual([
      '皮肤与明暗', '正文排版', '界面显示', '高级外观',
    ]);
    expect(skin.querySelector('.set-section-title')!.textContent).toBe('皮肤与明暗');
    expect(skin.querySelectorAll('.skin-card')).toHaveLength(6);
    expect(skin.querySelector('#set-theme-follow-system')).toBeTruthy();
    expect(skin.querySelector('#set-light-skin')).toBeTruthy();
    expect(skin.querySelector('#set-dark-skin')).toBeTruthy();

    expect(typography.querySelector('.set-section-title')!.textContent).toBe('正文排版');
    expect(typography.querySelector('#set-font-size')).toBeTruthy();
    expect(typography.querySelectorAll('[data-set-lh]')).toHaveLength(3);
    expect(typography.querySelector('#set-editor-width')).toBeTruthy();
    expect(typography.querySelector('#set-editor-full-width')).toBeTruthy();

    expect(display.querySelector('.set-section-title')!.textContent).toBe('界面显示');
    expect([...display.querySelectorAll<HTMLElement>('[data-wing]')].map(btn => btn.dataset.wing)).toEqual(['mist', 'desk']);
    expect(display.querySelector('#set-show-publish')).toBeTruthy();
    expect(display.querySelector('#set-show-reading-time')).toBeTruthy();
    expect(display.querySelector('.set-note')!.textContent).toBe(
      '侧边栏、专注模式和打字机模式可直接在顶栏、底栏「写作偏好」或 Ctrl+K 中切换，软件会自动记住上次状态。'
    );

    const fold = advanced.querySelector('details.set-fold')!;
    expect(fold).toBeTruthy();
    expect(fold.hasAttribute('open')).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe('自定义 CSS 主题与附加样式（高级）');
    expect(fold.querySelector('#set-theme-select')).toBeTruthy();
    expect(fold.querySelector('#set-custom-css')).toBeTruthy();
  });

  it('「写作与文件」分为编辑与保存、启动与关闭、图片保存 3 个小节，新开关默认关闭', () => {
    const pane = page.getElementById('set-pane-writing')!;
    const sections = [...pane.querySelectorAll(':scope > .set-section')];
    expect(sections.map(section => section.querySelector('.set-section-title')!.textContent)).toEqual([
      '编辑与保存', '启动与关闭', '图片保存',
    ]);

    const [save, startup, assets] = sections;
    expect([...save.querySelectorAll('.set-toggle input')].map(el => el.id)).toEqual(['set-soft-line-breaks', 'set-auto-save']);
    expect([...startup.querySelectorAll('.set-toggle input')].map(el => el.id)).toEqual([
      'set-restore-session', 'set-launch-immersive', 'set-close-last-tab-exits',
    ]);

    const immersiveLabel = box('set-launch-immersive').closest('label')!;
    expect(immersiveLabel.querySelector('strong')!.textContent).toBe('启动时默认进入沉浸模式');
    expect(immersiveLabel.querySelector('small')!.textContent).toBe('打开软件时收起侧边栏并精简顶栏与底栏，专注阅读或写作，按 F11 可随时退出');
    expect(box('set-launch-immersive').hasAttribute('checked')).toBe(false);
    expect(box('set-launch-immersive').checked).toBe(false);

    const exitLabel = box('set-close-last-tab-exits').closest('label')!;
    expect(exitLabel.querySelector('strong')!.textContent).toBe('关闭最后一个标签页时直接退出应用');
    expect(exitLabel.querySelector('small')!.textContent).toBe(
      '看完文档按关闭键即可直接退出，不再自动新建空白「未命名.md」（有未保存修改时仍会先确认）'
    );
    expect(box('set-close-last-tab-exits').hasAttribute('checked')).toBe(false);
    expect(box('set-close-last-tab-exits').checked).toBe(false);

    expect(assets.querySelectorAll('[data-asset-mode]')).toHaveLength(2);
    expect(assets.querySelector('#set-asset-name')).toBeTruthy();
    expect(assets.querySelector('#asset-hint')).toBeTruthy();
  });

  it('移除 4 处冗余控件，但顶栏与底栏的对应入口原样保留', () => {
    for (const id of ['set-focus-mode', 'set-typewriter-mode', 'set-sidebar', 'btn-about-open-themes']) {
      expect(page.getElementById(id)).toBeNull();
    }
    expect(page.getElementById('btn-focus')).toBeTruthy();
    expect(page.getElementById('btn-typewriter')).toBeTruthy();
    expect(page.getElementById('btn-sidebar')).toBeTruthy();
    expect(page.getElementById('width-popover')!.querySelectorAll('[data-wing]')).toHaveLength(2);
  });

  it('首屏脚本只引用同源 /boot.js，没有内联脚本，高级折叠样式独立于正文 details', () => {
    const scripts = [...page.querySelectorAll('script')];
    expect(scripts.map(script => script.getAttribute('src'))).toEqual(['/boot.js', '/src/main.ts']);
    expect(scripts.every(script => !script.textContent?.trim())).toBe(true);
    expect(page.head.querySelector('script[src="/boot.js"]')).toBeTruthy();
    const css = readFileSync('src/styles/app.css', 'utf8');
    expect(css).toContain('html.boot-sidebar-hidden #sidebar');
    expect(css).toContain('html.boot-immersive #topbar');
    expect(css).toContain('.set-fold > summary');
    expect(css).toMatch(/\.raw-html-block-preview details\s*\{[^}]*margin: 0\.9em 0;/);
  });
});

describe('public/boot.js 首帧防闪标记', () => {
  it('按缓存添加侧边栏隐藏与沉浸首帧类名', () => {
    localStorage.setItem(LS_SIDEBAR, '0');
    localStorage.setItem(LS_IMMERSIVE, '1');
    runBootScript();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(true);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(true);
  });

  it('缓存为 1 / 0 或未设置时不添加任何类', () => {
    runBootScript();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    localStorage.setItem(LS_SIDEBAR, '1');
    localStorage.setItem(LS_IMMERSIVE, '0');
    runBootScript();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
  });

  it('localStorage 不可用时安静跳过', () => {
    const blocked = { get localStorage() { throw new Error('denied'); } };
    expect(() => runBootScript(blocked)).not.toThrow();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
  });
});

describe('启动与退出偏好', () => {
  it('设置中心回显两个新开关，切换后保存偏好并同步首帧缓存，不打断当前界面', async () => {
    const { app, saveSettings, prefs } = await boot();
    await app.openSettingsDialog('writing');
    expect(box('set-launch-immersive').checked).toBe(false);
    expect(box('set-close-last-tab-exits').checked).toBe(false);
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('0');

    toggle('set-launch-immersive', true);
    await flush();
    expect(prefs.launchImmersive).toBe(true);
    expect(saveSettings).toHaveBeenCalledWith({ launchImmersive: true });
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('1');
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($<HTMLDialogElement>('settings-dialog').open).toBe(true);

    toggle('set-launch-immersive', false);
    await flush();
    expect(prefs.launchImmersive).toBe(false);
    expect(saveSettings).toHaveBeenLastCalledWith({ launchImmersive: false });
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('0');

    toggle('set-close-last-tab-exits', true);
    await flush();
    expect(prefs.closeLastTabExits).toBe(true);
    expect(saveSettings).toHaveBeenLastCalledWith({ closeLastTabExits: true });
    toggle('set-close-last-tab-exits', false);
    await flush();
    expect(prefs.closeLastTabExits).toBe(false);
    expect(saveSettings).toHaveBeenLastCalledWith({ closeLastTabExits: false });
  });

  it('已保存的两个偏好会在设置中心与启动缓存中正确回显', async () => {
    const { app } = await boot({ launchImmersive: true, closeLastTabExits: true });
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('1');
    await app.openSettingsDialog('writing');
    expect(box('set-launch-immersive').checked).toBe(true);
    expect(box('set-close-last-tab-exits').checked).toBe(true);
  });

  it('启动默认沉浸模式生效：老用户侧边栏、专注、打字机与沉浸两翼记忆照常恢复，F11 可退出', async () => {
    localStorage.setItem(LS_IMMERSIVE, '1');
    localStorage.setItem(LS_SIDEBAR, '0');
    runBootScript();
    const { app } = await boot({
      launchImmersive: true, sidebar: false, focusMode: true, typewriterMode: true, immersiveWing: 'desk',
    });
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect($('btn-immersive').querySelector('span')!.textContent).toBe('退出沉浸');
    expect($('btn-immersive').getAttribute('aria-label')).toBe('退出沉浸');
    expect($('sidebar').inert).toBe(true);
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    expect($('btn-sidebar').classList.contains('active')).toBe(false);
    expect(document.body.classList.contains('focus-mode')).toBe(true);
    expect($('btn-focus').getAttribute('aria-checked')).toBe('true');
    expect(document.body.classList.contains('typewriter-mode')).toBe(true);
    expect($('btn-typewriter').getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.dataset.immersiveWing).toBe('desk');
    document.querySelectorAll<HTMLElement>('[data-wing="desk"]').forEach(btn => expect(btn.classList.contains('active')).toBe(true));
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('1');
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('btn-immersive').querySelector('span')!.textContent).toBe('沉浸');
    expect($('sidebar').inert).toBe(false);
    expect($('sidebar').classList.contains('hidden')).toBe(true);
  });

  it('缓存与 settings.json 不一致时，启动完成会按真实状态纠正并撤下防闪类', async () => {
    localStorage.setItem(LS_SIDEBAR, '0');
    localStorage.setItem(LS_IMMERSIVE, '1');
    runBootScript();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(true);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(true);
    await boot({ launchImmersive: false, sidebar: true });
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('1');
    expect(localStorage.getItem(LS_IMMERSIVE)).toBe('0');
  });

  it('切换侧边栏会同步刷新首帧缓存', async () => {
    await boot();
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('1');
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('1');
  });

  it('隐藏侧边栏后按 Ctrl+Shift+F 临时展开，不污染下次启动的首帧缓存', async () => {
    await boot();
    $('btn-sidebar').click();
    expect($('sidebar').classList.contains('hidden')).toBe(true);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true }));
    await flush();
    expect($('sidebar').classList.contains('hidden')).toBe(false);
    expect(localStorage.getItem(LS_SIDEBAR)).toBe('0');
  });

  it('启动默认沉浸跳过位移动画且无异常，撤下防闪类后再同步布局，按 F11 仍可正常退出', async () => {
    localStorage.setItem(LS_IMMERSIVE, '1');
    runBootScript();
    const panes = $('panes');
    const animate = vi.fn(() => ({ cancel() {}, onfinish: null } as unknown as Animation));
    Object.defineProperty(panes, 'animate', { configurable: true, writable: true, value: animate });
    vi.spyOn(panes, 'getBoundingClientRect').mockImplementation(() => {
      const left = document.body.classList.contains('immersive-mode') ? 0 : 240;
      return {
        left, top: 0, right: left + 800, bottom: 600, width: 800, height: 600, x: left, y: 0, toJSON: () => ({}),
      } as DOMRect;
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { app } = await boot({ launchImmersive: true, sidebar: true }, { motion: true });
    expect(document.body.classList.contains('immersive-mode')).toBe(true);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(error).not.toHaveBeenCalled();
    expect(animate).not.toHaveBeenCalled();
    expect($('btn-immersive').querySelector('span')!.textContent).toBe('退出沉浸');
    expect(app).toBeTruthy();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11' }));
    expect(document.body.classList.contains('immersive-mode')).toBe(false);
    expect($('btn-immersive').querySelector('span')!.textContent).toBe('沉浸');
    expect($('sidebar').inert).toBe(false);
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it('bootstrap 异常兜底也会移除 boot-* 标记，避免界面元素永久隐藏', async () => {
    document.documentElement.classList.add('boot-sidebar-hidden', 'boot-immersive');
    const { error } = await boot({}, { failBoot: true });
    expect(error).toHaveBeenCalled();
    expect(document.documentElement.classList.contains('boot-sidebar-hidden')).toBe(false);
    expect(document.documentElement.classList.contains('boot-immersive')).toBe(false);
  });
});

describe('关闭最后一个标签页直接退出', () => {
  it('偏好关闭时仍新建「未命名.md」，不退出', async () => {
    const { destroy } = await boot({ closeLastTabExits: false }, { desktop: true, startupFiles: ['/notes/a.md'] });
    expect($('tabbar').textContent).toContain('a.md');
    closeShortcut();
    await flush(20);
    expect(destroy).not.toHaveBeenCalled();
    expect($('tabbar').textContent).toContain('未命名.md');
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
  });

  it('开启且桌面端：最后一个干净文档关闭后直接退出，不新建空白文档、不二次弹窗，并清空会话快照', async () => {
    const { destroy, saveSession } = await boot(
      { closeLastTabExits: true, restoreSession: true },
      { desktop: true, startupFiles: ['/notes/a.md'] },
    );
    const order: string[] = [];
    saveSession.mockImplementation(async () => { order.push('session'); return true; });
    destroy.mockImplementation(async () => { order.push('destroy'); });
    const showModal = vi.spyOn($<HTMLDialogElement>('confirm-dialog'), 'showModal');
    closeShortcut();
    await flush(20);
    expect(destroy).toHaveBeenCalledOnce();
    expect(showModal).not.toHaveBeenCalled();
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
    expect($('tabbar').textContent).not.toContain('未命名.md');
    expect(saveSession).toHaveBeenCalledWith({ workspaceDir: '/notes', files: [], activePath: null });
    expect(order).toEqual(['session', 'destroy']);
  });

  it('开启且桌面端：未保存文档点「取消」既不关标签也不退出', async () => {
    const { destroy, write } = await boot({ closeLastTabExits: true }, { desktop: true, startupFiles: ['/notes/a.md'] });
    $('btn-source').click();
    editSource('未保存的新内容\n');
    expect(document.querySelector('.tab-dirty')).not.toBeNull();
    closeShortcut();
    await flush();
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(true);
    expect($('confirm-btn-primary').textContent).toBe('保存并关闭');
    $('confirm-btn-cancel').click();
    await flush(20);
    expect(destroy).not.toHaveBeenCalled();
    expect($<HTMLDialogElement>('confirm-dialog').open).toBe(false);
    expect($('tabbar').textContent).toContain('a.md');
    expect(document.querySelector('.tab-dirty')).not.toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect($('tabbar').textContent).not.toContain('未命名.md');
  });

  it('开启且桌面端：未保存文档点「不保存直接关闭」会丢弃草稿并退出，只确认一次', async () => {
    const { destroy, write, draftClear } = await boot({ closeLastTabExits: true }, { desktop: true, startupFiles: ['/notes/a.md'] });
    $('btn-source').click();
    editSource('丢弃的内容\n');
    const showModal = vi.spyOn($<HTMLDialogElement>('confirm-dialog'), 'showModal');
    closeShortcut();
    await flush();
    expect(showModal).toHaveBeenCalledTimes(1);
    $('confirm-btn-secondary').click();
    await flush(20);
    expect(showModal).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(draftClear).toHaveBeenCalledWith(expect.any(String));
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
    expect($('tabbar').textContent).not.toContain('未命名.md');
  });

  it('开启且桌面端：未保存文档点「保存并关闭」会先保存再退出', async () => {
    const { destroy, write } = await boot({ closeLastTabExits: true }, { desktop: true, startupFiles: ['/notes/a.md'] });
    $('btn-source').click();
    editSource('保存后的内容\n');
    const order: string[] = [];
    write.mockImplementation(async () => { order.push('write'); return { fingerprint: 'b', snapshotStatus: 'saved' }; });
    destroy.mockImplementation(async () => { order.push('destroy'); });
    const showModal = vi.spyOn($<HTMLDialogElement>('confirm-dialog'), 'showModal');
    closeShortcut();
    await flush();
    expect(showModal).toHaveBeenCalledTimes(1);
    $('confirm-btn-primary').click();
    await flush(30);
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0][0]).toBe('/notes/a.md');
    expect(write.mock.calls[0][1]).toBe('保存后的内容\n');
    expect(destroy).toHaveBeenCalledOnce();
    expect(order).toEqual(['write', 'destroy']);
    expect(showModal).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
    expect($('tabbar').textContent).not.toContain('未命名.md');
  });

  it('开启但非桌面网页模式：不退出，照旧新建「未命名.md」', async () => {
    const { destroy } = await boot({ closeLastTabExits: true }, { desktop: false, startupFiles: ['/notes/a.md'] });
    closeShortcut();
    await flush(20);
    expect(destroy).not.toHaveBeenCalled();
    expect($('tabbar').textContent).toContain('未命名.md');
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
  });

  it('开启且桌面端：还有多个标签时只关闭当前标签，关到最后一个才退出', async () => {
    const { destroy } = await boot(
      { closeLastTabExits: true },
      { desktop: true, startupFiles: ['/notes/a.md', '/notes/b.md'] },
    );
    expect(document.querySelectorAll('.tab-item')).toHaveLength(2);
    closeShortcut();
    await flush(20);
    expect(destroy).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
    expect($('tabbar').textContent).not.toContain('未命名.md');
    closeShortcut();
    await flush(20);
    expect(destroy).toHaveBeenCalledOnce();
    expect(document.querySelectorAll('.tab-item')).toHaveLength(0);
  });

  it('开启且桌面端：标签已关闭但窗口销毁失败时，提示手动关闭窗口并补回空白文档', async () => {
    const { destroy } = await boot({ closeLastTabExits: true }, { desktop: true, startupFiles: ['/notes/a.md'] });
    destroy.mockRejectedValueOnce(new Error('模拟窗口关闭失败'));
    closeShortcut();
    await flush(30);
    expect(destroy).toHaveBeenCalledOnce();
    expect($('toast').textContent).toBe('标签已关闭，但窗口未能自动退出，请手动关闭窗口');
    expect($('toast').textContent).not.toContain('文档已保留');
    expect(document.querySelectorAll('.tab-item')).toHaveLength(1);
    expect($('tabbar').textContent).toContain('未命名.md');
  });
});
