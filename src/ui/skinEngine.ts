// 皮肤引擎：6 套内置皮肤、明暗模式、自定义 CSS 与外部主题、原生顶栏采色

import { bridge, type AppSettings, type CustomThemeMeta } from '../services/bridge';
import {
  DEFAULT_DARK_SKIN,
  DEFAULT_LIGHT_SKIN,
  SKINS,
  getSkinMeta,
  migrateSkinId,
  type SkinId,
  type ThemeMode,
} from '../styles/skins';
import { iconSvg } from '../utils/icons';
import { $ } from './dom';

export interface SkinEngineDeps {
  /** main 持有的同一份设置对象，模块只读写字段 */
  getSettings: () => AppSettings;
  showToast: (msg: string) => void;
}

let deps: SkinEngineDeps | null = null;

function d(): SkinEngineDeps {
  if (!deps) throw new Error('皮肤引擎尚未初始化');
  return deps;
}

export function initSkinEngine(next: SkinEngineDeps): void {
  deps = next;
}

// ---------- 自定义 CSS 语法校验 ----------
export type CssCheckLevel = 'ok' | 'warn' | 'error';
export interface CssCheck {
  level: CssCheckLevel;
  message: string;
}

const DEFAULT_CSS_STATUS = '输入后防抖 220ms 实时生效并保存；写坏了可按 Ctrl+Alt+Shift+0 一键重置';
const DEFAULT_THEME_HINT = '主题叠加在当前基础皮肤之上，可随时切回内置皮肤。';
const SAMPLE_CUSTOM_CSS = `/* 示例：主色、背景与正文行高，可随手改数值 */
:root {
  --ui-accent: #1f7a5c;
  --ui-bg: #fbfcfd;
}
.ProseMirror {
  line-height: 1.9;
}
`;
const CSS_SNIPPETS: Record<string, string> = {
  accent: `/* 自定义强调色 */
:root {
  --ui-accent: #1f7a5c;
  --ui-accent-soft: rgba(31, 122, 92, 0.12);
}`,
  'line-height': `/* 调整正文行距与字距 */
.ProseMirror {
  line-height: 1.92;
  letter-spacing: 0.015em;
}`,
  bg: `/* 修改画布底色 */
:root {
  --ui-bg: #f6f8fb;
}`,
  'minimal-chrome': `/* 隐藏顶栏非高频按钮（仍可通过快捷键或 Ctrl+K 呼出） */
#btn-split,
#btn-source,
#btn-help {
  display: none;
}`,
};

function matchesShellSelector(selector: string): boolean {
  const cleaned = selector.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return cleaned.split(',').some((part) => {
    const trimmed = part.trim();
    // 仅当选择器末段直接作用于 html / body / #shell 时预警，避免误伤隐藏单个子按钮
    return /(?:^|[\s>+~])(?:html|body|#shell)(?:[.:#\[][^\s>+~]*)?$/i.test(trimmed);
  });
}

function hasDangerousDecl(body: string): boolean {
  return (
    /display\s*:\s*none(?=\s|;|}|!|$)/i.test(body) ||
    /visibility\s*:\s*hidden(?=\s|;|}|!|$)/i.test(body) ||
    /opacity\s*:\s*0(?:\.0+)?(?=\s|;|}|!|$)/i.test(body)
  );
}

/** 纯函数：轻量 CSS 语法体检，跳过字符串字面量与注释，避免误报 */
export function validateCustomCss(css: string): CssCheck {
  let inComment = false;
  let commentLine = 1;
  let quote = '';
  let escaped = false;
  let line = 1;
  let segmentStart = 0;
  let extraCloseLine = 0;
  const braceLines: number[] = [];
  const rules: Array<{ selector: string; bodyStart: number }> = [];
  let dangerous = false;

  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '\n') line += 1;
    if (inComment) {
      if (ch === '*' && css[i + 1] === '/') {
        inComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      inComment = true;
      commentLine = line;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      rules.push({ selector: css.slice(segmentStart, i), bodyStart: i + 1 });
      braceLines.push(line);
      continue;
    }
    if (ch === '}') {
      if (!braceLines.length) {
        if (!extraCloseLine) extraCloseLine = line;
        continue;
      }
      braceLines.pop();
      const rule = rules.pop();
      if (rule && matchesShellSelector(rule.selector) && hasDangerousDecl(css.slice(rule.bodyStart, i))) {
        dangerous = true;
      }
      segmentStart = i + 1;
    }
  }

  if (inComment) {
    return { level: 'error', message: `第 ${commentLine} 行存在未闭合的注释 /*，本次未应用` };
  }
  if (extraCloseLine) {
    return {
      level: 'error',
      message: `第 ${extraCloseLine} 行花括号不匹配，请检查 { } 后自动生效`,
    };
  }
  if (braceLines.length) {
    return {
      level: 'error',
      message: `第 ${braceLines[braceLines.length - 1]} 行花括号不匹配，请检查 { } 后自动生效`,
    };
  }
  if (dangerous) {
    return {
      level: 'warn',
      message: '检测到可能隐藏主界面的规则；若误操作可随时按 Ctrl+Alt+Shift+0 一键重置',
    };
  }
  return { level: 'ok', message: '' };
}

// ---------- 外观状态 ----------
export interface AppearanceSnapshot {
  skin: SkinId;
  themeMode: ThemeMode;
  lightSkin: SkinId;
  darkSkin: SkinId;
  customThemeId: string;
}

let customThemes: CustomThemeMeta[] = [];
let customCssTimer: number | null = null;
let currentThemeMode: ThemeMode = 'light';
let currentLightSkin: SkinId = DEFAULT_LIGHT_SKIN;
let currentDarkSkin: SkinId = DEFAULT_DARK_SKIN;
const customThemeCssCache = new Map<string, string>();
const systemDarkMq = window.matchMedia('(prefers-color-scheme: dark)');

let activePreviewToken = 0;
// 悬停和离开只取消预览，不能中断用户点选的主题。
let themeSelection = 0;
let isSkinPreviewing = false;
let skinPopoverCommittedSnap: AppearanceSnapshot | null = null;
let skinPopoverOpen = false;
let closeSkinPopoverFn: (() => void) | null = null;

export function getSystemTone(): 'light' | 'dark' {
  return systemDarkMq.matches ? 'dark' : 'light';
}

export function getThemeMode(): ThemeMode {
  return currentThemeMode;
}

export function getLightSkin(): SkinId {
  return currentLightSkin;
}

export function getDarkSkin(): SkinId {
  return currentDarkSkin;
}

export function getCustomThemes(): CustomThemeMeta[] {
  return customThemes;
}

export function normalizeLightSkin(id?: string | null): SkinId {
  const m = migrateSkinId(id || DEFAULT_LIGHT_SKIN);
  return getSkinMeta(m).tone === 'light' ? m : DEFAULT_LIGHT_SKIN;
}

export function normalizeDarkSkin(id?: string | null): SkinId {
  const m = id ? migrateSkinId(id) : DEFAULT_DARK_SKIN;
  return getSkinMeta(m).tone === 'dark' ? m : DEFAULT_DARK_SKIN;
}

export function captureAppearanceSnapshot(): AppearanceSnapshot {
  const settings = d().getSettings();
  return {
    skin: migrateSkinId(settings.skin),
    themeMode: currentThemeMode,
    lightSkin: currentLightSkin,
    darkSkin: currentDarkSkin,
    customThemeId: settings.customThemeId || '',
  };
}

function syncThemeToggleBtn(isDarkOverride?: boolean): void {
  const settings = d().getSettings();
  const btn = document.getElementById('btn-theme-toggle');
  if (!btn) return;
  const activeSkin = migrateSkinId(document.documentElement.dataset.skin || settings.skin);
  const isDark =
    isDarkOverride !== undefined
      ? isDarkOverride
      : settings.customThemeId
        ? sampleWindowChrome().isDark
        : getSkinMeta(activeSkin).tone === 'dark';
  btn.innerHTML = iconSvg(isDark ? 'sun' : 'moon', 13);
  const label = isDark ? '切换到浅色模式 (Ctrl+Shift+D)' : '切换到深色模式 (Ctrl+Shift+D)';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function syncSettingsSkinCards(): void {
  const settings = d().getSettings();
  const activeSkin = migrateSkinId(document.documentElement.dataset.skin || settings.skin);
  document.querySelectorAll<HTMLElement>('.skin-card').forEach((btn) => {
    btn.classList.toggle('active', !settings.customThemeId && btn.dataset.skinCard === activeSkin);
  });
}

export function syncSkinUi(): void {
  const settings = d().getSettings();
  const activeSkin = migrateSkinId(document.documentElement.dataset.skin || settings.skin);
  const meta = getSkinMeta(activeSkin);
  const activeCustom = customThemes.find((t) => t.id === settings.customThemeId);

  const labelEl = document.getElementById('skin-label');
  if (labelEl) labelEl.textContent = activeCustom ? activeCustom.name : meta.name;

  const pillBtn = document.getElementById('btn-skin-popover');
  if (pillBtn) {
    pillBtn.title = `当前皮肤：${activeCustom ? activeCustom.name : `${meta.name} (${meta.enName})`} · 点击打开调色盘`;
  }

  document.querySelectorAll<HTMLElement>('#skin-popover [data-theme-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeMode === currentThemeMode);
  });
  document.querySelectorAll<HTMLElement>('#skin-popover-grid .skin-opt').forEach((btn) => {
    btn.classList.toggle('active', !settings.customThemeId && btn.dataset.skinOpt === activeSkin);
  });
  document.querySelectorAll<HTMLElement>('#skin-popover-custom .skin-custom-item').forEach((btn) => {
    const isCur = btn.dataset.customTheme === (settings.customThemeId || '');
    btn.classList.toggle('active', isCur);
    btn.querySelector('.skin-custom-check')?.classList.toggle('hidden', !isCur);
  });

  syncSettingsSkinCards();
  const followBox = document.getElementById('set-theme-follow-system') as HTMLInputElement | null;
  if (followBox) followBox.checked = currentThemeMode === 'system';
  const lightSel = document.getElementById('set-light-skin') as HTMLSelectElement | null;
  if (lightSel) lightSel.value = currentLightSkin;
  const darkSel = document.getElementById('set-dark-skin') as HTMLSelectElement | null;
  if (darkSel) darkSel.value = currentDarkSkin;

  if (!activeCustom) syncThemeToggleBtn(meta.tone === 'dark');
}

export function previewBuiltInSkin(skinId: SkinId): void {
  activePreviewToken += 1;
  isSkinPreviewing = true;
  const valid = migrateSkinId(skinId);
  const meta = getSkinMeta(valid);
  document.documentElement.dataset.skin = valid;
  removeStyleById('blue-custom-theme-style');
  const labelEl = document.getElementById('skin-label');
  if (labelEl) labelEl.textContent = meta.name;
  syncThemeToggleBtn(meta.tone === 'dark');
  scheduleSyncWindowChrome();
}

async function readCustomThemeCached(id: string, token: number): Promise<string> {
  if (customThemeCssCache.has(id)) return customThemeCssCache.get(id)!;
  const css = await bridge.themesRead(id);
  if (token === activePreviewToken) customThemeCssCache.set(id, css);
  return css;
}

export async function previewCustomTheme(id: string): Promise<void> {
  const settings = d().getSettings();
  const token = ++activePreviewToken;
  isSkinPreviewing = true;
  try {
    const css = await readCustomThemeCached(id, token);
    if (token !== activePreviewToken) return;
    if (validateCustomCss(css).level === 'error') return;
    document.documentElement.dataset.skin = migrateSkinId(settings.skin);
    setCustomThemeCss(css);
    const theme = customThemes.find((t) => t.id === id);
    const labelEl = document.getElementById('skin-label');
    if (labelEl) labelEl.textContent = theme?.name || id;
  } catch {
    // 悬停预览失败时静默忽略，不弹窗打扰
  }
}

export async function restoreAppearanceSnapshot(snap: AppearanceSnapshot): Promise<void> {
  const settings = d().getSettings();
  const token = ++activePreviewToken;
  isSkinPreviewing = false;
  // 预览只改页面。期间若有正式选择，按最新设置恢复，不把旧快照写回设置。
  if (snap.skin !== settings.skin || snap.customThemeId !== (settings.customThemeId || '')) {
    snap = captureAppearanceSnapshot();
  }
  document.documentElement.dataset.skin = snap.skin;

  if (snap.customThemeId) {
    try {
      const css = await readCustomThemeCached(snap.customThemeId, token);
      if (token !== activePreviewToken) return;
      setCustomThemeCss(css);
    } catch {
      if (token !== activePreviewToken) return;
      removeStyleById('blue-custom-theme-style');
    }
  } else {
    removeStyleById('blue-custom-theme-style');
  }
  syncSkinUi();
  scheduleSyncWindowChrome();
}

// ---------- 原生窗口标题栏实时同步 ----------
// 1×1 离屏画布复用，按真实图层顺序合成出 #topbar 肉眼所见的颜色
const chromeCanvas = document.createElement('canvas');
chromeCanvas.width = 1;
chromeCanvas.height = 1;
const chromeCtx = chromeCanvas.getContext('2d', { willReadFrequently: true });
let lastChromeSig = '';
let chromeFrame = 0;

/** 把任意 CSS 颜色画进复用画布，返回该颜色自身的 alpha（0~255） */
function chromeColorAlpha(color: string): number {
  if (!chromeCtx) return 0;
  chromeCtx.clearRect(0, 0, 1, 1);
  chromeCtx.fillStyle = '#000000';
  chromeCtx.fillStyle = color;
  chromeCtx.fillRect(0, 0, 1, 1);
  return chromeCtx.getImageData(0, 0, 1, 1).data[3];
}

/** 画一层颜色并读回精确 RGB，用于文字色等单层采样 */
function chromeColorToRgb(color: string, fallback: [number, number, number]): [number, number, number] {
  if (!chromeCtx) return fallback;
  chromeCtx.clearRect(0, 0, 1, 1);
  chromeCtx.fillStyle = '#000000';
  chromeCtx.fillStyle = color;
  chromeCtx.fillRect(0, 0, 1, 1);
  const d = chromeCtx.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2]];
}

/**
 * 运行时真实采样顶栏颜色：不认皮肤名，六套内置皮肤、外部 themes/*.css
 * 与内联自定义 CSS 改出来的颜色都能被如实读回。
 */
export function sampleWindowChrome(): {
  bg: [number, number, number];
  text: [number, number, number];
  isDark: boolean;
} {
  const rootStyle = getComputedStyle(document.documentElement);
  const topbar = $('topbar');
  const topbarStyle = topbar ? getComputedStyle(topbar) : null;
  const panelVar = rootStyle.getPropertyValue('--ui-panel').trim();
  const textVar = rootStyle.getPropertyValue('--ui-text').trim();
  let topbarColor = topbarStyle ? topbarStyle.backgroundColor : '';

  // 渐变会令 backgroundColor 完全透明，此时退回 --ui-panel；纯透明仍按图层自然合成
  const hasGradient = !!topbarStyle && topbarStyle.backgroundImage !== 'none';
  if (!topbarColor || (hasGradient && chromeColorAlpha(topbarColor) === 0)) {
    topbarColor = panelVar || topbarColor;
  }

  let bg: [number, number, number] = [241, 245, 251];
  if (chromeCtx) {
    chromeCtx.clearRect(0, 0, 1, 1);
    // 最底层兜底纯色 → body → #topbar，半透明层自然与下层合成
    chromeCtx.fillStyle = rootStyle.getPropertyValue('--ui-bg').trim() || '#ffffff';
    chromeCtx.fillRect(0, 0, 1, 1);
    chromeCtx.fillStyle = getComputedStyle(document.body).backgroundColor;
    chromeCtx.fillRect(0, 0, 1, 1);
    if (topbarColor) {
      chromeCtx.fillStyle = topbarColor;
      chromeCtx.fillRect(0, 0, 1, 1);
    }
    const d = chromeCtx.getImageData(0, 0, 1, 1).data;
    bg = [d[0], d[1], d[2]];
  }

  let textColor = topbarStyle ? topbarStyle.color : '';
  if (!textColor || chromeColorAlpha(textColor) === 0) textColor = textVar || textColor;
  const text: [number, number, number] = chromeColorToRgb(textColor, [19, 27, 46]);

  const isDark = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2] < 140;
  return { bg, text, isDark };
}

/** 合并同一帧内的多次样式变更，颜色签名不变则不重复 IPC */
export function scheduleSyncWindowChrome(): void {
  const settings = d().getSettings();
  if (chromeFrame) return;
  chromeFrame = requestAnimationFrame(() => {
    chromeFrame = 0;
    const { bg, text, isDark } = sampleWindowChrome();
    if (settings.customThemeId || settings.customCss?.trim()) {
      syncThemeToggleBtn(isDark);
    }
    const sig = `${bg.join(',')}|${text.join(',')}|${isDark}`;
    if (sig === lastChromeSig) return;
    lastChromeSig = sig;
    void bridge.syncWindowChrome(bg, text, isDark);
  });
}

function hasDarkCustomBg(css: string): boolean {
  const matches = [...css.matchAll(/--ui-bg\s*:\s*([^;}\n]+)/gi)];
  const last = matches.length ? matches[matches.length - 1][1].trim() : '';
  if (!last || /^(var\(|transparent|inherit|initial|unset)/i.test(last)) return false;
  if (chromeColorAlpha(last) < 80) return false;
  const [r, g, b] = chromeColorToRgb(last, [255, 255, 255]);
  return 0.299 * r + 0.587 * g + 0.114 * b < 140;
}

export function evaluateCustomCssStatus(css: string): CssCheck {
  const check = validateCustomCss(css);
  if (check.level !== 'ok') return check;
  if (!css.trim()) return check;
  const hasColorSchemeDark = /color-scheme\s*:\s*dark/i.test(css);
  if (!hasColorSchemeDark && (getSkinMeta(d().getSettings().skin).tone === 'dark' || hasDarkCustomBg(css))) {
    return {
      level: 'warn',
      message: '提示：深色底座或深背景自定义 CSS 中建议加上 color-scheme: dark;，滚动条与系统控件才会同步呈暗色',
    };
  }
  return check;
}

export function applySkin(
  skin?: string | null,
  opts: { persist?: boolean; clearCustom?: boolean; preserveMode?: boolean } = {}
): void {
  const settings = d().getSettings();
  activePreviewToken += 1;
  isSkinPreviewing = false;
  const valid = migrateSkinId(skin);
  const meta = getSkinMeta(valid);
  document.documentElement.dataset.skin = valid;
  settings.skin = valid;

  if (meta.tone === 'light') {
    currentLightSkin = valid;
    settings.lightSkin = valid;
  } else {
    currentDarkSkin = valid;
    settings.darkSkin = valid;
  }

  if (!opts.preserveMode) {
    if (currentThemeMode === 'system') {
      if (meta.tone !== getSystemTone()) currentThemeMode = meta.tone;
    } else {
      currentThemeMode = meta.tone;
    }
  }
  settings.themeMode = currentThemeMode;

  const clearCustom = opts.clearCustom !== false;
  if (clearCustom) {
    themeSelection += 1;
    settings.customThemeId = '';
    removeStyleById('blue-custom-theme-style');
    setThemeHint(DEFAULT_THEME_HINT, 'ok');
    const sel = document.getElementById('set-theme-select') as HTMLSelectElement | null;
    if (sel) sel.value = '';
  }

  if (opts.persist !== false) {
    void bridge.settingsSet({
      skin: valid,
      themeMode: currentThemeMode,
      lightSkin: currentLightSkin,
      darkSkin: currentDarkSkin,
      ...(clearCustom ? { customThemeId: '' } : {}),
    });
  }
  if (skinPopoverOpen) skinPopoverCommittedSnap = captureAppearanceSnapshot();
  syncSkinUi();
  if (settings.customCss?.trim()) setCssStatus(evaluateCustomCssStatus(settings.customCss));
  scheduleSyncWindowChrome();
}

export function setPreferredSkin(tone: 'light' | 'dark', id: string): void {
  const next = tone === 'light' ? normalizeLightSkin(id) : normalizeDarkSkin(id);
  const active = currentThemeMode === 'system' ? getSystemTone() : currentThemeMode;
  if (tone === active) {
    applySkin(next, { preserveMode: true });
    return;
  }
  const settings = d().getSettings();
  if (tone === 'light') {
    currentLightSkin = settings.lightSkin = next;
    void bridge.settingsSet({ lightSkin: next });
  } else {
    currentDarkSkin = settings.darkSkin = next;
    void bridge.settingsSet({ darkSkin: next });
  }
}

export function setThemeMode(mode: ThemeMode, persist = true): void {
  const settings = d().getSettings();
  currentThemeMode = mode;
  settings.themeMode = mode;
  const targetSkin =
    mode === 'system'
      ? getSystemTone() === 'dark'
        ? currentDarkSkin
        : currentLightSkin
      : mode === 'dark'
        ? currentDarkSkin
        : currentLightSkin;
  applySkin(targetSkin, { persist, clearCustom: true, preserveMode: true });
}

export function toggleLightDarkSkin(): void {
  const settings = d().getSettings();
  const currentlyDark = settings.customThemeId
    ? sampleWindowChrome().isDark
    : getSkinMeta(document.documentElement.dataset.skin || settings.skin).tone === 'dark';
  const nextMode: ThemeMode = currentlyDark ? 'light' : 'dark';
  setThemeMode(nextMode);
  const nextMeta = getSkinMeta(nextMode === 'dark' ? currentDarkSkin : currentLightSkin);
  d().showToast(`已切换到${nextMode === 'dark' ? '深色' : '浅色'}皮肤：${nextMeta.name}`);
}

// ---------- 自定义 CSS 主题注入 ----------
function ensureStyleById(id: string): HTMLStyleElement {
  const exists = document.getElementById(id) as HTMLStyleElement | null;
  if (exists) return exists;
  const el = document.createElement('style');
  el.id = id;
  document.head.appendChild(el);
  return el;
}

function removeStyleById(id: string): void {
  document.getElementById(id)?.remove();
}

export function setCssStatus(check: CssCheck): void {
  const el = document.getElementById('set-custom-css-status');
  if (!el) return;
  el.classList.remove('ok', 'warn', 'error');
  el.textContent = check.level === 'ok' ? DEFAULT_CSS_STATUS : check.message;
  el.classList.add(check.level);
}

function setThemeHint(message: string, level: CssCheckLevel = 'ok'): void {
  const el = document.getElementById('set-theme-hint');
  if (!el) return;
  el.classList.remove('ok', 'warn', 'error');
  el.textContent = message;
  el.classList.add(level);
}

function setCustomThemeCss(css: string): void {
  if (!css.trim()) {
    removeStyleById('blue-custom-theme-style');
    scheduleSyncWindowChrome();
    return;
  }
  const el = ensureStyleById('blue-custom-theme-style');
  // 保证外部主题始终位于内联附加 CSS 之前，确保「基础皮肤 → 外部主题 → 内联微调」层级恒定
  const inlineCssEl = document.getElementById('blue-custom-css-style');
  if (inlineCssEl && el.compareDocumentPosition(inlineCssEl) & Node.DOCUMENT_POSITION_PRECEDING) {
    document.head.insertBefore(el, inlineCssEl);
  }
  el.textContent = css;
  scheduleSyncWindowChrome();
}

export function applyCustomCss(css: string, persist = true): void {
  const settings = d().getSettings();
  settings.customCss = css;
  const check = evaluateCustomCssStatus(css);
  setCssStatus(check);
  // 语法残缺时保留用户输入但暂不注入，避免把界面写坏；补全后自动热生效
  if (check.level === 'error') {
    if (persist) void bridge.settingsSet({ customCss: css });
    return;
  }
  if (!css.trim()) {
    removeStyleById('blue-custom-css-style');
  } else {
    ensureStyleById('blue-custom-css-style').textContent = css;
  }
  scheduleSyncWindowChrome();
  if (persist) void bridge.settingsSet({ customCss: css });
}

export function clearCustomTheme(persist = true): void {
  const settings = d().getSettings();
  themeSelection += 1;
  activePreviewToken += 1;
  isSkinPreviewing = false;
  document.documentElement.dataset.skin = migrateSkinId(settings.skin);
  settings.customThemeId = '';
  removeStyleById('blue-custom-theme-style');
  setThemeHint(DEFAULT_THEME_HINT, 'ok');
  if (persist) void bridge.settingsSet({ customThemeId: '' });
  const sel = document.getElementById('set-theme-select') as HTMLSelectElement | null;
  if (sel) sel.value = '';
  if (skinPopoverOpen) skinPopoverCommittedSnap = captureAppearanceSnapshot();
  syncSkinUi();
  scheduleSyncWindowChrome();
}

export async function activateCustomTheme(id: string, persist = true): Promise<boolean> {
  const selection = ++themeSelection;
  activePreviewToken += 1;
  isSkinPreviewing = false;
  try {
    const css = await bridge.themesRead(id);
    if (selection !== themeSelection) return false;
    const settings = d().getSettings();
    activePreviewToken += 1;
    isSkinPreviewing = false;
    customThemeCssCache.set(id, css);
    const check = validateCustomCss(css);
    if (check.level === 'error') {
      clearCustomTheme(persist || settings.customThemeId === id);
      const msg = `主题「${id}」存在 CSS 语法错误：${check.message}，已跳过注入`;
      setThemeHint(`${msg}。请修正文件后重新选择。`, 'error');
      d().showToast(msg);
      return false;
    }
    setThemeHint(check.level === 'warn' ? check.message : DEFAULT_THEME_HINT, check.level);
    document.documentElement.dataset.skin = migrateSkinId(settings.skin);
    setCustomThemeCss(css);
    settings.customThemeId = id;
    if (skinPopoverOpen) skinPopoverCommittedSnap = captureAppearanceSnapshot();
    if (persist) await bridge.settingsSet({ customThemeId: id });
    if (selection !== themeSelection) return false;
    const sel = document.getElementById('set-theme-select') as HTMLSelectElement | null;
    if (sel) sel.value = id;
    syncSkinUi();
    return true;
  } catch (err) {
    if (selection !== themeSelection) return false;
    d().showToast(`启用主题失败：${err}`);
    clearCustomTheme(persist || d().getSettings().customThemeId === id);
    return false;
  }
}

/** 重置全部自定义外观，作为写坏 CSS 的救命入口 */
export function resetCustomAppearance(): void {
  const settings = d().getSettings();
  themeSelection += 1;
  activePreviewToken += 1;
  isSkinPreviewing = false;
  document.documentElement.dataset.skin = migrateSkinId(settings.skin);
  settings.customThemeId = '';
  settings.customCss = '';
  removeStyleById('blue-custom-theme-style');
  removeStyleById('blue-custom-css-style');
  const ta = document.getElementById('set-custom-css') as HTMLTextAreaElement | null;
  if (ta) ta.value = '';
  const sel = document.getElementById('set-theme-select') as HTMLSelectElement | null;
  if (sel) sel.value = '';
  if (customCssTimer !== null) window.clearTimeout(customCssTimer);
  customCssTimer = null;
  setCssStatus({ level: 'ok', message: '' });
  setThemeHint(DEFAULT_THEME_HINT, 'ok');
  void bridge.settingsSet({ customThemeId: '', customCss: '' });
  if (skinPopoverOpen) skinPopoverCommittedSnap = captureAppearanceSnapshot();
  syncSkinUi();
  scheduleSyncWindowChrome();
  d().showToast('已重置自定义 CSS，恢复默认外观');
}

function renderSkinPopoverContents(): void {
  const settings = d().getSettings();
  const grid = document.getElementById('skin-popover-grid');
  if (grid) {
    grid.innerHTML = '';
    const activeSkin = migrateSkinId(document.documentElement.dataset.skin || settings.skin);
    for (const s of SKINS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `skin-opt${!settings.customThemeId && activeSkin === s.id ? ' active' : ''}`;
      btn.dataset.skinOpt = s.id;
      btn.title = `${s.name} · ${s.desc}`;
      btn.innerHTML = `
        <span class="skin-thumb" data-skin="${s.id}" aria-hidden="true"></span>
        <span class="skin-opt-meta">
          <span class="skin-opt-name">${s.name}</span>
          <span class="skin-opt-sub">${s.enName}</span>
        </span>`;
      btn.addEventListener('mouseenter', () => {
        if (!skinPopoverCommittedSnap) skinPopoverCommittedSnap = captureAppearanceSnapshot();
        previewBuiltInSkin(s.id);
      });
      btn.addEventListener('focus', () => {
        if (!skinPopoverCommittedSnap) skinPopoverCommittedSnap = captureAppearanceSnapshot();
        previewBuiltInSkin(s.id);
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        isSkinPreviewing = false;
        applySkin(s.id);
        skinPopoverCommittedSnap = captureAppearanceSnapshot();
        syncSkinUi();
      });
      grid.appendChild(btn);
    }
  }

  const customEl = document.getElementById('skin-popover-custom');
  if (customEl) {
    customEl.innerHTML = '';
    customEl.classList.toggle('hidden', !customThemes.length);
    for (const theme of customThemes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isCur = settings.customThemeId === theme.id;
      btn.className = `skin-custom-item${isCur ? ' active' : ''}`;
      btn.dataset.customTheme = theme.id;
      btn.title = `外部主题：${theme.name}`;
      const nameSpan = document.createElement('span');
      nameSpan.textContent = theme.name;
      const ico = document.createElement('span');
      ico.className = `skin-custom-check${isCur ? '' : ' hidden'}`;
      ico.innerHTML = iconSvg('check', 12);
      btn.append(nameSpan, ico);
      btn.addEventListener('mouseenter', () => {
        if (!skinPopoverCommittedSnap) skinPopoverCommittedSnap = captureAppearanceSnapshot();
        void previewCustomTheme(theme.id);
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        void activateCustomTheme(theme.id);
      });
      customEl.appendChild(btn);
    }
  }
  syncSkinUi();
}

export function renderSettingsThemeOptions(): void {
  const settings = d().getSettings();
  const sel = $<HTMLSelectElement>('set-theme-select');
  if (!sel) return;
  sel.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '不使用外部主题';
  sel.appendChild(none);
  for (const theme of customThemes) {
    const opt = document.createElement('option');
    opt.value = theme.id;
    opt.textContent = theme.name;
    sel.appendChild(opt);
  }
  sel.value = settings.customThemeId || '';
}

export async function refreshCustomThemes(): Promise<void> {
  customThemeCssCache.clear();
  try {
    customThemes = await bridge.themesList();
  } catch (err) {
    customThemes = [];
    d().showToast(`读取主题列表失败：${err}`);
  }
  renderSkinPopoverContents();
  renderSettingsThemeOptions();
}

export function closeSkinPopover(): void {
  closeSkinPopoverFn?.();
}

export function bindSkinControls(): void {
  const btn = $('btn-skin-popover');
  const pop = $('skin-popover');
  const grid = $('skin-popover-grid');
  const customBox = $('skin-popover-custom');

  const restoreIfPreviewing = () => {
    if (!skinPopoverCommittedSnap || !isSkinPreviewing) return;
    void restoreAppearanceSnapshot(skinPopoverCommittedSnap);
  };

  const setOpen = (open: boolean) => {
    if (open === skinPopoverOpen) return;
    skinPopoverOpen = open;
    if (open) {
      skinPopoverCommittedSnap = captureAppearanceSnapshot();
      isSkinPreviewing = false;
      renderSkinPopoverContents();
    } else {
      restoreIfPreviewing();
      skinPopoverCommittedSnap = null;
      isSkinPreviewing = false;
    }
    pop.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
  };
  closeSkinPopoverFn = () => setOpen(false);

  btn.addEventListener('click', () => setOpen(pop.classList.contains('hidden')));

  pop.querySelectorAll<HTMLElement>('[data-theme-mode]').forEach((modeBtn) => {
    modeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const mode = modeBtn.dataset.themeMode as ThemeMode;
      isSkinPreviewing = false;
      setThemeMode(mode);
      skinPopoverCommittedSnap = captureAppearanceSnapshot();
      syncSkinUi();
    });
  });

  grid.addEventListener('mouseleave', restoreIfPreviewing);
  customBox.addEventListener('mouseleave', restoreIfPreviewing);
  pop.addEventListener('mouseleave', restoreIfPreviewing);

  $('btn-theme-toggle').addEventListener('click', toggleLightDarkSkin);

  document.addEventListener('click', (e) => {
    if (!skinPopoverOpen) return;
    const target = e.target as Node;
    if (!pop.contains(target) && !btn.contains(target)) setOpen(false);
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && skinPopoverOpen) setOpen(false);
  });

  const onSystemThemeChange = (e: MediaQueryListEvent) => {
    if (currentThemeMode !== 'system') return;
    const nextSkin = e.matches ? currentDarkSkin : currentLightSkin;
    applySkin(nextSkin, { persist: true, clearCustom: !d().getSettings().customThemeId, preserveMode: true });
    if (skinPopoverOpen) {
      skinPopoverCommittedSnap = captureAppearanceSnapshot();
      syncSkinUi();
    }
  };
  if (typeof systemDarkMq.addEventListener === 'function') {
    systemDarkMq.addEventListener('change', onSystemThemeChange);
  }
}

/** 顶栏「发布 / 导出」按钮显隐：隐藏只影响入口，快捷键与命令面板照常可用 */
export function applyShowPublishButton(show: boolean, persist = true): void {
  const settings = d().getSettings();
  settings.showPublishButton = show;
  $('btn-publish').classList.toggle('hidden', !show);
  const box = $<HTMLInputElement>('set-show-publish');
  if (box) box.checked = show;
  if (persist) void bridge.settingsSet({ showPublishButton: show });
}

/** 设置中心里的自定义 CSS 片段、示例与清空按钮 */
export function bindCustomCssControls(): void {
  document.querySelectorAll<HTMLElement>('.css-snippets [data-css-snippet]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.cssSnippet || '';
      const snippet = CSS_SNIPPETS[key];
      if (!snippet) return;
      const ta = $<HTMLTextAreaElement>('set-custom-css');
      const prev = ta.value.trimEnd();
      ta.value = prev ? `${prev}\n\n${snippet}\n` : `${snippet}\n`;
      if (customCssTimer !== null) {
        window.clearTimeout(customCssTimer);
        customCssTimer = null;
      }
      applyCustomCss(ta.value);
      ta.focus();
      ta.scrollTop = ta.scrollHeight;
      d().showToast('已追加 CSS 片段并生效');
    });
  });
  $<HTMLTextAreaElement>('set-custom-css').addEventListener('input', (e) => {
    const css = (e.target as HTMLTextAreaElement).value;
    if (customCssTimer !== null) window.clearTimeout(customCssTimer);
    customCssTimer = window.setTimeout(() => {
      customCssTimer = null;
      applyCustomCss(css);
    }, 220);
  });
  $('btn-custom-css-sample').addEventListener('click', () => {
    const ta = $<HTMLTextAreaElement>('set-custom-css');
    if (ta.value.trim()) {
      d().showToast('当前已有自定义 CSS，请先清空后再填入示例');
      return;
    }
    if (customCssTimer !== null) window.clearTimeout(customCssTimer);
    customCssTimer = null;
    ta.value = SAMPLE_CUSTOM_CSS;
    applyCustomCss(SAMPLE_CUSTOM_CSS);
  });
  $('btn-custom-css-clear').addEventListener('click', () => {
    if (customCssTimer !== null) window.clearTimeout(customCssTimer);
    customCssTimer = null;
    $<HTMLTextAreaElement>('set-custom-css').value = '';
    applyCustomCss('');
    setCssStatus({ level: 'ok', message: '' });
    d().showToast('已清空附加自定义 CSS');
  });
}

/** 启动时恢复整套外观：皮肤、明暗、外部主题与内联 CSS */
export async function bootstrapAppearance(): Promise<void> {
  const settings = d().getSettings();
  const migratedSkin = migrateSkinId(settings.skin);
  currentLightSkin = normalizeLightSkin(settings.lightSkin);
  currentDarkSkin = normalizeDarkSkin(settings.darkSkin);
  currentThemeMode =
    settings.themeMode === 'system' || settings.themeMode === 'light' || settings.themeMode === 'dark'
      ? settings.themeMode
      : getSkinMeta(migratedSkin).tone;
  const initialSkin =
    currentThemeMode === 'system'
      ? getSystemTone() === 'dark'
        ? currentDarkSkin
        : currentLightSkin
      : migratedSkin;

  await refreshCustomThemes();
  applySkin(initialSkin, { persist: false, clearCustom: false, preserveMode: true });
  applyShowPublishButton(settings.showPublishButton !== false, false);
  applyCustomCss(settings.customCss || '', false);
  if (settings.customThemeId) await activateCustomTheme(settings.customThemeId, false);
  // 主题恢复完成后再兜底同步一次，覆盖外部主题与内联 CSS 的组合结果
  scheduleSyncWindowChrome();
}

