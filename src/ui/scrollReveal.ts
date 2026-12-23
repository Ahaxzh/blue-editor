// 滚动条只在滚动时浮现：滚动事件挂 is-scrolling 类，停止约 800ms 后摘除。
// 配合 CSS 让自定义（常驻占位）滚动条模拟 macOS overlay 行为。
const SCROLL_IDLE_MS = 800;
const timers = new WeakMap<HTMLElement, number>();

export function attachScrollingIndicator(el: HTMLElement): void {
  el.classList.add('scroll-reveal');
  el.addEventListener('scroll', () => {
    el.classList.add('is-scrolling');
    window.clearTimeout(timers.get(el));
    timers.set(el, window.setTimeout(() => el.classList.remove('is-scrolling'), SCROLL_IDLE_MS));
  }, { passive: true });
}
