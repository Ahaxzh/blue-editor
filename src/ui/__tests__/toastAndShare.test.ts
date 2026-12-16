import { afterEach, expect, it, vi } from 'vitest';
import { bridge } from '../../services/bridge';
import {
  copyProjectRecommendation, openProjectRepo, presentToast, PROJECT_REPO_URL, PROJECT_SHARE_TEXT,
} from '../projectShare';

const originalCopy = Object.getOwnPropertyDescriptor(document, 'execCommand');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalCopy) Object.defineProperty(document, 'execCommand', originalCopy);
  else Reflect.deleteProperty(document, 'execCommand');
  document.body.replaceChildren();
});

it('重复提示先关再开，旧计时器不提前关闭新提示', () => {
  vi.useFakeTimers();
  const el = document.createElement('div');
  el.className = 'hidden';
  el.setAttribute('popover', 'manual');
  const calls: string[] = [];
  let open = false;
  el.matches = selector => selector === ':popover-open' && open;
  el.showPopover = () => { open = true; calls.push('显示'); };
  el.hidePopover = () => { open = false; calls.push('隐藏'); };
  presentToast(el, '第一条');
  vi.advanceTimersByTime(1000);
  presentToast(el, '第二条');
  vi.advanceTimersByTime(2399);
  expect(el.textContent).toBe('第二条');
  expect(el.classList.contains('hidden')).toBe(false);
  expect(calls).toEqual(['显示', '隐藏', '显示']);
  vi.advanceTimersByTime(1);
  expect(calls).toEqual(['显示', '隐藏', '显示', '隐藏']);
  expect(el.classList.contains('hidden')).toBe(true);
});

it('不支持弹出层时仍按时显示和隐藏', () => {
  vi.useFakeTimers();
  const el = document.createElement('div');
  Object.defineProperty(el, 'showPopover', { value: undefined });
  el.className = 'hidden';
  presentToast(el, '完成', 100);
  expect(el.classList.contains('hidden')).toBe(false);
  vi.advanceTimersByTime(100);
  expect(el.classList.contains('hidden')).toBe(true);
});

it('通过系统浏览器打开项目地址', async () => {
  const open = vi.spyOn(bridge, 'openExternal').mockResolvedValue(undefined);
  await openProjectRepo();
  expect(open).toHaveBeenCalledWith('https://github.com/betterblueblue/blue-editor');
});

it('优先向剪贴板写入完整推荐文案', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const toast = vi.fn();
  await copyProjectRecommendation(toast);
  expect(writeText).toHaveBeenCalledWith(PROJECT_SHARE_TEXT);
  expect(PROJECT_SHARE_TEXT.endsWith(PROJECT_REPO_URL)).toBe(true);
  expect(toast).toHaveBeenCalledWith('已复制推荐文案，感谢分享');
});

it.each([true, false])('剪贴板拒绝时在弹窗内尝试复制并恢复焦点：%s', async success => {
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error()) } });
  const toast = vi.fn();
  document.body.innerHTML = '<dialog open><button>复制</button></dialog>';
  const button = document.querySelector('button')!;
  button.focus();
  let text: string | undefined;
  document.execCommand = vi.fn(() => {
    text = document.querySelector<HTMLTextAreaElement>('dialog textarea')?.value;
    return success;
  });
  await copyProjectRecommendation(toast);
  expect(document.execCommand).toHaveBeenCalledWith('copy');
  expect(text).toBe(PROJECT_SHARE_TEXT);
  expect(document.querySelector('textarea')).toBeNull();
  expect(document.activeElement).toBe(button);
  expect(toast).toHaveBeenCalledWith(success ? '已复制推荐文案，感谢分享' : '复制失败，请手动复制仓库地址');
});
