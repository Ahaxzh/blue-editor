import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachOverlayScrollbar } from '../overlayScrollbar';

function setup(): HTMLElement {
  const el = document.createElement('div');
  document.body.append(el);
  attachOverlayScrollbar(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('attachOverlayScrollbar', () => {
  it('挂载 overlay-scroll 类，指示条创建在滚动容器的父元素上，重复挂载只创建一次', () => {
    const el = setup();
    expect(el.classList.contains('overlay-scroll')).toBe(true);
    expect(el.dataset.overlayScroll).toBe('1');
    expect(document.body.classList.contains('overlay-thumb-host')).toBe(true);
    expect(document.querySelectorAll('.overlay-thumb')).toHaveLength(1);
    attachOverlayScrollbar(el);
    expect(document.querySelectorAll('.overlay-thumb')).toHaveLength(1);
  });

  it('滚动时挂 is-scrolling，静止 800ms 后摘除（指示条随之淡出）', () => {
    vi.useFakeTimers();
    const el = setup();
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    expect(el.classList.contains('is-scrolling')).toBe(true);
    expect(thumb.style.opacity).toBe('0');
    vi.advanceTimersByTime(800);
    expect(el.classList.contains('is-scrolling')).toBe(false);
  });

  it('内容不足一屏时不移动指示条也不报错', () => {
    const el = setup();
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    el.dispatchEvent(new Event('scroll'));
    expect(el.classList.contains('is-scrolling')).toBe(true);
    expect(thumb.style.top).toBe('');
  });

  it('无溢出时置灰的内联透明度会在出现溢出后被清除（弹窗初始 display:none 场景）', () => {
    const el = setup();
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    // 挂载/初始布局时容器不可见（0 尺寸）→ 走隐藏分支，写入内联 opacity。
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.opacity).toBe('0');
    // 之后弹窗打开、内容超出一屏：滚动时应清除内联值，交给 CSS 淡入规则。
    const host = el.parentElement!;
    const rect = (top: number, left: number, width: number, height: number) =>
      ({ top, left, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 800, 600));
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 760, 600));
    Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(el, 'scrollHeight', { value: 1800, configurable: true });
    Object.defineProperty(el, 'scrollTop', { value: 0, configurable: true });
    el.dispatchEvent(new Event('scroll'));
    expect(thumb.style.opacity).toBe('');
    expect(thumb.style.height).toBeTruthy();
  });

  it('按滚动进度定位指示条（rect 差值 + 进度映射）', () => {
    const el = setup();
    const host = el.parentElement!;
    const rect = (top: number, left: number, width: number, height: number) =>
      ({ top, left, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(rect(10, 5, 1000, 1000));
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect(110, 5, 300, 500));
    Object.defineProperty(el, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(el, 'scrollTop', { value: 250, configurable: true });
    el.dispatchEvent(new Event('scroll'));
    const thumb = document.querySelector<HTMLElement>('.overlay-thumb')!;
    expect(thumb.style.height).toBe('250px');
    expect(thumb.style.top).toBe('225px');
    expect(thumb.style.left).toBe('291px');
  });
});
