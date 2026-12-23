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
});
