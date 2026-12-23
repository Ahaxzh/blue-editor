import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachScrollingIndicator } from '../scrollReveal';

function setup(): HTMLElement {
  const el = document.createElement('div');
  Object.defineProperty(el, 'scrollTop', { value: 0, writable: true });
  document.body.append(el);
  attachScrollingIndicator(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('attachScrollingIndicator', () => {
  it('滚动时挂 is-scrolling，停止 800ms 后摘除', () => {
    vi.useFakeTimers();
    const el = setup();
    expect(el.classList.contains('scroll-reveal')).toBe(true);
    expect(el.classList.contains('is-scrolling')).toBe(false);
    el.dispatchEvent(new Event('scroll'));
    expect(el.classList.contains('is-scrolling')).toBe(true);
    vi.advanceTimersByTime(799);
    expect(el.classList.contains('is-scrolling')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(el.classList.contains('is-scrolling')).toBe(false);
  });

  it('连续滚动只保留一个去抖计时器', () => {
    vi.useFakeTimers();
    const el = setup();
    el.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(500);
    el.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(500);
    // 距第二次滚动 500ms，未到 800ms 空闲阈值，指示类仍在。
    expect(el.classList.contains('is-scrolling')).toBe(true);
    vi.advanceTimersByTime(300);
    expect(el.classList.contains('is-scrolling')).toBe(false);
  });
});
