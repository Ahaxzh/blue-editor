// 预览台 overlay 滚动指示条：滚动时浮现、静止约 800ms 后淡出。
// 不依赖 ::-webkit-scrollbar 伪元素（WebKit 对其动态 restyle 不可靠），用真实 DOM 元素定位。
// 关键：指示条挂在滚动容器的父元素上（绝对定位会随滚动容器内容滚走），按滚动比例换算位置。
const SCROLL_IDLE_MS = 800;
const MIN_THUMB_HEIGHT = 40;
const timers = new WeakMap<HTMLElement, number>();

export function attachOverlayScrollbar(el: HTMLElement): void {
  if (el.dataset.overlayScroll === '1') return;
  el.dataset.overlayScroll = '1';
  const host = el.parentElement;
  if (!host) return;
  el.classList.add('overlay-scroll');
  host.classList.add('overlay-thumb-host');
  const thumb = document.createElement('div');
  thumb.className = 'overlay-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  host.append(thumb);
  const layout = () => {
    const cs = getComputedStyle(el);
    const padTop = parseFloat(cs.paddingTop) || 0;
    const padBottom = parseFloat(cs.paddingBottom) || 0;
    const trackHeight = el.clientHeight - padTop - padBottom;
    if (trackHeight <= 0 || el.scrollHeight <= el.clientHeight) {
      thumb.style.opacity = '0';
      return;
    }
    const thumbHeight = Math.max(MIN_THUMB_HEIGHT, Math.round(trackHeight * (el.clientHeight / el.scrollHeight)));
    const progress = el.scrollTop / (el.scrollHeight - el.clientHeight);
    // stage 在 host 内的位置 + 进度映射；thumb 贴 stage 右缘内缩 3px。
    thumb.style.height = `${thumbHeight}px`;
    thumb.style.top = `${el.offsetTop + padTop + Math.round(progress * (trackHeight - thumbHeight))}px`;
    thumb.style.left = `${el.offsetLeft + el.offsetWidth - 9}px`;
  };
  let idle = 0;
  const reveal = () => {
    layout();
    // is-scrolling 同时挂到 host：显隐 CSS 规则（.is-scrolling > .overlay-thumb）作用在 host 上
    el.classList.add('is-scrolling');
    host.classList.add('is-scrolling');
    window.clearTimeout(idle);
    idle = window.setTimeout(() => {
      el.classList.remove('is-scrolling');
      host.classList.remove('is-scrolling');
    }, SCROLL_IDLE_MS);
  };
  el.addEventListener('scroll', reveal, { passive: true });
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (el.classList.contains('is-scrolling')) layout();
    }).observe(el);
  }
}
