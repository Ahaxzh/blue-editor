import { bridge } from '../services/bridge';

export const PROJECT_REPO_URL = 'https://github.com/betterblueblue/blue-editor';
export const PROJECT_ISSUES_URL = `${PROJECT_REPO_URL}/issues`;
export const PROJECT_SHARE_TEXT = `推荐一款轻量清爽的本地 Markdown 编辑器 Blue Editor（所见即所得、书页多主题、支持一稿多发公众号/Word/PDF）：${PROJECT_REPO_URL}`;

export function openProjectRepo(): Promise<void> {
  return bridge.openExternal(PROJECT_REPO_URL);
}

function copyWithSelection(): boolean {
  const focused = document.activeElement;
  const field = document.createElement('textarea');
  field.value = PROJECT_SHARE_TEXT;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;opacity:0;pointer-events:none';
  // 模态弹窗外的控件无法选中，临时输入框也要放在弹窗里。
  const host = focused?.closest('dialog[open]') ?? document.querySelector('dialog[open]') ?? document.body;
  host.append(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export async function copyProjectRecommendation(showToast: (message: string) => void): Promise<void> {
  let copied = true;
  try {
    await navigator.clipboard.writeText(PROJECT_SHARE_TEXT);
  } catch {
    copied = copyWithSelection();
  }
  showToast(copied ? '已复制推荐文案，感谢分享' : '复制失败，请手动复制仓库地址');
}

const timers = new WeakMap<HTMLElement, number>();

export function presentToast(el: HTMLElement, msg: string, durationMs = 2400): void {
  window.clearTimeout(timers.get(el));
  el.textContent = msg;
  el.classList.remove('hidden');
  if (typeof el.showPopover === 'function') {
    try {
      // 再次打开，让提示出现在最近打开的弹窗上方。
      if (el.matches(':popover-open')) el.hidePopover();
      el.showPopover();
    } catch {
      el.removeAttribute('popover');
    }
  }
  timers.set(el, window.setTimeout(() => {
    try {
      el.hidePopover?.();
    } catch {
      // 提示可能已随页面关闭。
    }
    el.classList.add('hidden');
    timers.delete(el);
  }, durationMs));
}
