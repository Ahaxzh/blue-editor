import type { PreviewAnchor } from '../services/markdown';
import { clearMirrors, sourceMirror } from './sourceMirror';

type Point = [number, number];
type Side = 0 | 1;

export function scrollMap(points: Point[], a: number, b: number) {
  if (!(a > 0 && b > 0)) return [];
  const map: Point[] = [[0, 0]];
  for (const [x, y] of points) {
    const last = map[map.length - 1];
    if (x > last[0] && y > last[1] && x < a && y < b) map.push([x, y]);
  }
  map.push([a, b]);
  return map;
}

export function interpolate(map: Point[], side: Side, value: number): number | null {
  if (map.length < 2) return null;
  let lo = 0, hi = map.length - 1;
  const other = 1 - side;
  if (value <= 0) return 0;
  if (value >= map[hi][side]) return map[hi][other];
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (map[mid][side] <= value) lo = mid;
    else hi = mid;
  }
  const from = map[lo], to = map[hi];
  return from[other] + (to[other] - from[other]) * (value - from[side]) / (to[side] - from[side]);
}

type Hit = { line: number; y: number };
type Viewport = { top: number; height: number; scrollTop: number; scrollHeight: number };

export function locateScroll(hit: Hit, points: Point[], active: Viewport, follower: Viewport) {
  if (!points.length || !active.height) return null;
  const first = points[0], last = points[points.length - 1];
  const otherY = hit.line <= first[0] ? first[1] : hit.line >= last[0] ? last[1]
    : interpolate(points, 0, hit.line)!;
  const offset = hit.y - active.scrollTop;
  const stacked = active.top + active.height <= follower.top || follower.top + follower.height <= active.top;
  const localY = stacked ? offset * follower.height / active.height : active.top + offset - follower.top;
  return Math.max(0, Math.min(otherY - localY, follower.scrollHeight - follower.height));
}

function viewport(el: HTMLElement): Viewport {
  return { top: el.getBoundingClientRect().top + el.clientTop, height: el.clientHeight,
    scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
}

// 定位时直接量目标附近的锚点，避免长文滚动采样跳过标题。
function nearby(line: number, pane: HTMLElement, view: Viewport, anchors: PreviewAnchor[]): Point[] {
  if (pane instanceof HTMLTextAreaElement) return [[line, sourceMirror(pane).line(line)]];
  const points: Point[] = [];
  let index = 0;
  while (index < anchors.length && anchors[index].line < line) index++;
  for (const step of [1, -1]) {
    for (let i = step === 1 ? index : index - 1; anchors[i]; i += step) {
      const anchor = anchors[i];
      const rect = anchor.element.getBoundingClientRect();
      if (!rect.height) continue;
      points.unshift([anchor.line, rect.top + view.scrollTop - view.top]);
      if (anchor.line === line) return points;
      break;
    }
  }
  return points;
}

export class ScrollIntent {
  leader: Side = 0;
  expected: number | null = null;
  constructor(private cancel: () => void) {}
  take(side: Side) {
    this.cancel();
    this.leader = side;
    this.expected = null;
  }
  accepts(side: Side, top: number) {
    if (this.leader === side) return true;
    if (this.expected !== null && Math.abs(this.expected - top) <= 1) this.expected = null;
    // 内容重建也可能触发滚动，只有明确的用户操作或定位才能换手。
    return false;
  }
}

function measure(left: HTMLElement, right: HTMLElement, blocks: PreviewAnchor[], preview: PreviewAnchor[]) {
  const panes = [left, right];
  const tops = panes.map(p => p.getBoundingClientRect().top + p.clientTop);
  const start = Math.max(...tops);
  const end = Math.min(...panes.map((p, i) => tops[i] + p.clientHeight));
  const refs = panes.map((p, i) => end > start ? start + (end - start) * 0.35 - tops[i] : p.clientHeight * 0.35);
  function coordinates(pane: HTMLElement, i: number, anchors: PreviewAnchor[]) {
    if (pane instanceof HTMLTextAreaElement) {
      const mirror = sourceMirror(pane);
      return { length: mirror.length, y: mirror.line };
    }
    const coords = new Map<number, number>();
    const delta = pane.scrollTop - tops[i];
    for (const { element, line } of anchors) {
      const rect = element.getBoundingClientRect();
      if (rect.height > 0) coords.set(line, rect.top + delta);
    }
    return { length: 0, y: (line: number) => coords.get(line) ?? NaN };
  }
  const a = coordinates(left, 0, blocks), b = coordinates(right, 1, preview);
  const points: Point[] = [];
  const add = (line: number) => points.push([a.y(line) - refs[0], b.y(line) - refs[1]]);
  if (a.length && b.length) {
    for (let i = 0; i < a.length; i += Math.ceil(a.length / 800)) add(i);
  } else {
    const anchors = a.length ? preview : blocks;
    for (let i = 0; i < anchors.length; i += Math.ceil(anchors.length / 800)) add(anchors[i].line);
  }
  return scrollMap(points, left.scrollHeight - left.clientHeight, right.scrollHeight - right.clientHeight);
}

export function createSplitScroll(elements: HTMLElement[], cancel: () => void) {
  let pair: [HTMLElement, HTMLElement] | undefined;
  let getBlocks: () => PreviewAnchor[];
  let preview: PreviewAnchor[] = [];
  let map: Point[] = [];
  let frame = 0, pending = false;
  const intent = new ScrollIntent(cancel);
  let located: (Hit & { top: number }) | undefined;
  function takeSide(side: Side) {
    located = undefined;
    intent.take(side);
  }
  function follow() {
    if (!pair) return;
    const side = intent.leader;
    const active = pair[side], follower = pair[1 - side];
    // 源码居中后还会异步触发滚动，不能让普通参考线把命中行挪走。
    if (located && located.top !== active.scrollTop) located = undefined;
    let target: number | null = null;
    if (located && !pending) {
      const view = viewport(follower);
      const points = nearby(located.line, follower, view, side === 0 ? preview : getBlocks());
      target = locateScroll(located, points, viewport(active), view);
    }
    target ??= interpolate(map, side, active.scrollTop);
    if (target === null) return;
    if (Math.abs(follower.scrollTop - target) < 0.5) return;
    intent.expected = target;
    follower.scrollTop = target;
  }
  function invalidate() {
    map = [];
    if (!pair || frame || pending) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!pair || pending) return;
      map = measure(pair[0], pair[1], getBlocks(), preview);
      follow();
    });
  }
  function stop() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    pair = undefined;
    map = [];
    preview = [];
    pending = false;
    takeSide(0);
    clearMirrors();
  }
  const resize = new ResizeObserver(invalidate);
  for (const el of elements) {
    resize.observe(el);
    el.addEventListener('scroll', () => {
      if (!pair) return;
      const side = pair.indexOf(el);
      if (side >= 0 && intent.accepts(side as Side, el.scrollTop)) follow();
    });
    function take() {
      if (pair?.includes(el)) takeSide(pair[0] === el ? 0 : 1);
      else if (!pair) cancel();
    }
    el.addEventListener('wheel', e => {
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && e.deltaY) take();
    }, { passive: true, capture: true });
    for (const name of ['pointerdown', 'touchstart', 'keydown']) el.addEventListener(name, take, { capture: true, passive: true });
    el.addEventListener('load', invalidate, true);
    el.addEventListener('toggle', invalidate, true);
    el.addEventListener('split-locate', event => {
      take();
      if (pair?.includes(el) && event instanceof CustomEvent && event.detail) {
        located = { ...event.detail, top: el.scrollTop };
      }
      follow();
    });
  }
  const style = new MutationObserver(invalidate);
  for (const el of [document.documentElement, document.body, ...elements]) style.observe(el, { attributes: true });
  style.observe(document.head, { childList: true, subtree: true, characterData: true });
  document.fonts?.addEventListener('loadingdone', () => { clearMirrors(); invalidate(); });
  return {
    stop, invalidate,
    editing(side: Side) {
      takeSide(side);
      pending = true;
      map = [];
    },
    attach(left: HTMLElement, right: HTMLElement, blocks: () => PreviewAnchor[], anchors: PreviewAnchor[]) {
      pair = [left, right];
      getBlocks = blocks;
      preview = anchors;
      pending = false;
      invalidate();
    },
  };
}
