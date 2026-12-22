import type { Editor } from '@tiptap/core';
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import { isMermaidLanguage, mountMermaid, renderMermaid, type DiagramTheme } from '../services/mermaid';
import { iconSvg } from '../utils/icons';
import { applyDiagramScale, diagramScale, MIN_SCALE, stepDiagramZoom, type DiagramZoom } from '../services/mermaidZoom';
import { readDiagramTheme, subscribeDiagramTheme } from '../services/mermaidTheme';

export interface DiagramOptions {
  getTabId?: () => string;
  getGeneration?: () => number;
  diagramsPaused?: () => boolean;
  registerDiagram?: (dom: HTMLElement, block: DiagramBlock, switched: boolean) => () => void;
}
export interface DiagramBlock {
  pause(): void;
  resume(reset: boolean, initialTheme?: DiagramTheme): void;
  find(open: boolean): void;
  selection(enter: boolean): HTMLElement | undefined;
  composition(active: boolean): void;
  update(source: string, language: string): void;
  destroy(): void;
}

const visibility = new WeakMap<Element, (near: boolean, visible: boolean) => void>();
let nearby: IntersectionObserver, visible: IntersectionObserver, resize: ResizeObserver;
function layout(dom: Element) {
  dom.dispatchEvent(new Event('blue-diagram-layout', { bubbles: true }));
}
// 老 WebView 没有交叉观察器，按出现顺序每批最多启动八个请求。
const pending = new Map<HTMLElement, () => void>();
function runBatch() {
  let count = 0;
  for (const [dom, start] of pending) {
    pending.delete(dom);
    start();
    if (++count === 8) break;
  }
  if (pending.size) window.setTimeout(runBatch, 0);
}
function observe(dom: HTMLElement, change: (near: boolean, visible: boolean) => void) {
  if (typeof ResizeObserver !== 'undefined') {
    resize ??= new ResizeObserver(entries => entries.forEach(entry => layout(entry.target)));
    resize.observe(dom);
  }
  if (typeof IntersectionObserver === 'undefined') {
    if (!pending.size) queueMicrotask(runBatch);
    pending.set(dom, () => change(true, true));
    return;
  }
  let inRange = false, onScreen = false;
  visibility.set(dom, (near, seen) => {
    if (near) inRange = seen;
    else onScreen = seen;
    change(inRange || onScreen, onScreen);
  });
  nearby ??= new IntersectionObserver(entries => {
    for (const e of entries) visibility.get(e.target)?.(true, e.isIntersecting);
  }, { rootMargin: '600px' });
  visible ??= new IntersectionObserver(entries => {
    for (const e of entries) visibility.get(e.target)?.(false, e.isIntersecting);
  });
  nearby.observe(dom);
  visible.observe(dom);
}

// 普通代码不创建控制器。切回普通语言时完整释放，原来的 code 始终由编辑器管理。
export function createDiagramBlock(editor: Editor, getPos: () => number | undefined,
  dom: HTMLElement, head: HTMLElement, pre: HTMLElement, options: DiagramOptions,
  source: string, language: string, switched: boolean): DiagramBlock {
  const preview = document.createElement('div');
  preview.className = 'blue-diagram';
  preview.contentEditable = 'false';
  preview.tabIndex = 0;
  preview.setAttribute('role', 'region');
  preview.setAttribute('aria-label', '图表预览，可缩放拖动查看');
  const status = document.createElement('div');
  status.className = 'blue-diagram-status';
  status.contentEditable = 'false';
  status.setAttribute('role', 'status');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'blue-diagram-toggle';
  // 缩放控件：适宽为默认档，手动档配合拖拽平移查看宽图。
  const zoomBox = document.createElement('div');
  zoomBox.className = 'blue-diagram-zoom';
  zoomBox.contentEditable = 'false';
  zoomBox.setAttribute('role', 'group');
  zoomBox.setAttribute('aria-label', '缩放图表');
  const zoomValue = document.createElement('span');
  zoomValue.className = 'blue-diagram-zoom-val';
  const zoomButton = (content: string, act: string, aria: string) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.innerHTML = content;
    button.dataset.act = act;
    button.setAttribute('aria-label', aria);
    button.title = aria;
    return button;
  };
  const fitButton = zoomButton(iconSvg('fitWidth', 13), 'fit', '按页宽缩放图表');
  fitButton.classList.add('blue-diagram-fit');
  // 簇首是适宽（先复位再调节），放大缩小分列百分比两侧；整簇贴近图内容，
  // 复制/编辑是文档级动作放最右，与普通代码块的复制位置一致。
  zoomBox.append(
    fitButton,
    zoomButton(iconSvg('zoomOut', 13), 'out', '缩小图表'),
    zoomValue,
    zoomButton(iconSvg('zoomIn', 13), 'in', '放大图表'),
  );
  // 排序：缩放簇贴近图内容，复制/编辑靠右（复制普通代码块仍悬停浮现，图表块常显）。
  head.insertBefore(zoomBox, head.querySelector('.code-copy-btn'));
  head.append(toggle);
  dom.dataset.blueDiagram = 'mermaid';
  dom.append(preview, status);

  let zoom: DiagramZoom = 'fit';
  let natW = 0, natH = 0;
  // 超宽图适宽后可能远小于常规最小比例，此时手动缩放下限跟随适宽比例，避免点“缩小”反而跳大。
  const minZoom = () => Math.min(MIN_SCALE, diagramScale(preview, natW, 'fit'));
  function applyZoom() {
    const svg = preview.querySelector('svg');
    if (!svg || !natW || !natH) return;
    const scale = diagramScale(preview, natW, zoom, minZoom());
    applyDiagramScale(svg, natW, natH, scale);
    zoomValue.textContent = `${Math.round(scale * 100)}%`;
    fitButton.classList.toggle('is-fit', zoom === 'fit');
  }
  zoomBox.onmousedown = e => e.preventDefault();
  zoomBox.onclick = e => {
    const button = (e.target as HTMLElement).closest('button');
    if (!button?.dataset.act) return;
    if (button.dataset.act === 'fit') zoom = 'fit';
    else zoom = stepDiagramZoom(diagramScale(preview, natW, zoom, minZoom()), button.dataset.act === 'in' ? 1 : -1, minZoom());
    applyZoom();
  };
  preview.addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) return;
    // 按住 Ctrl/⌘ 滚轮只缩放图表，拦住默认页面缩放并阻止冒泡去改正文字号。
    e.preventDefault();
    e.stopPropagation();
    if (e.deltaY === 0) return;
    zoom = stepDiagramZoom(diagramScale(preview, natW, zoom, minZoom()), e.deltaY < 0 ? 1 : -1, minZoom());
    applyZoom();
  }, { passive: false });
  const onLayout = () => {
    if (zoom === 'fit') applyZoom();
  };
  dom.addEventListener('blue-diagram-layout', onLayout);

  let mode: 'view' | 'edit' = 'view';
  let readingSource = false;
  let state: 'waiting' | 'ready' | 'failed' = 'waiting';
  let findOpen = false, spanning = false, composing = false, paused = true;
  let inRange = false, onScreen = false, revision = 0;
  let last: { source: string; palette: string } | undefined;
  let tab: string | undefined, theme: DiagramTheme;
  let timer: number | undefined, hint: number | undefined;
  let job: AbortController | undefined, unsubscribe: (() => void) | undefined;
  function sync() {
    const editing = mode === 'edit' || readingSource;
    pre.hidden = !(editing || findOpen || spanning || (!last && state === 'failed'));
    preview.hidden = !last && state === 'failed';
    dom.classList.toggle('diagram-view', pre.hidden);
    // 状态即图标：编辑中显示完成（对勾），只读模式显示查看源码（尖括号）。
    const label = editing ? '完成' : editor.isEditable ? '编辑' : '查看源码';
    toggle.innerHTML = iconSvg(editing ? 'check' : editor.isEditable ? 'edit' : 'code', 13);
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    zoomBox.classList.toggle('hidden', !last);
    applyZoom();
    if (!resize) layout(dom);
  }
  function invalidate() {
    revision++;
    job?.abort();
    job = undefined;
    window.clearTimeout(timer);
    window.clearTimeout(hint);
    timer = hint = undefined;
  }
  function palette() {
    const date = new Date();
    return `${theme.key}/${date.toDateString()}/${date.getTimezoneOffset()}`;
  }
  function fail(message: string, retry: boolean) {
    state = 'failed';
    status.textContent = (last ? '图表还没更新。' : '') + message;
    if (retry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '重试';
      button.setAttribute('aria-label', '重试');
      button.onclick = () => schedule();
      status.append(button);
    }
    sync();
  }
  async function draw() {
    timer = undefined;
    if (paused || composing || editor.view.composing || (!inRange && mode !== 'edit')) return;
    const version = revision, batch = options.getGeneration?.(), key = palette(), text = source;
    const priority = mode === 'edit' ? 'editing' : onScreen ? 'visible' : 'nearby';
    job = new AbortController();
    const request = { theme, priority, signal: job.signal } as const;
    function current() {
      if (version !== revision || paused || tab !== options.getTabId?.() || batch !== options.getGeneration?.()
        || key !== palette() || editor.isDestroyed || !dom.isConnected || !editor.view.dom.contains(dom)) return false;
      const pos = getPos();
      if (pos == null || editor.view.nodeDOM(pos) !== dom) return false;
      const node = editor.state.doc.nodeAt(pos);
      return node?.type.name === 'codeBlock' && node.attrs.language === language && isMermaidLanguage(language)
        && node.textContent === text;
    }
    function mount(frame: Parameters<typeof mountMermaid>[0], body: string) {
      const x = preview.scrollLeft;
      mountMermaid(frame, preview);
      natW = frame.width;
      natH = frame.height;
      preview.scrollLeft = x;
      last = { source: body, palette: key };
      applyZoom();
    }
    if (!last) hint = window.setTimeout(() => {
      if (current()) status.textContent = '正在绘图…';
    }, 180);
    try {
      const result = await renderMermaid(text, request);
      if (!current()) return;
      window.clearTimeout(hint);
      if (result.ok === true) {
        mount(result.frame, text);
        state = 'ready';
        status.replaceChildren();
        sync();
      } else if (result.reason !== 'cancelled') {
        fail(result.message, result.reason === 'timeout' || result.reason === 'unavailable');
        // 换肤时，错误中的图也按新配色重画最后一次正确的源码。
        if (last && last.palette !== key && last.source !== text) {
          const previous = last.source;
          const fallback = await renderMermaid(previous, request);
          if (current() && fallback.ok) mount(fallback.frame, previous);
        }
      } else status.replaceChildren();
    } catch {
      if (current() && state !== 'failed') fail('这张图包含无法显示的内容，已保留源码', false);
    } finally {
      if (version === revision) {
        window.clearTimeout(hint);
        job = undefined;
      }
    }
  }
  function schedule(delay = 0) {
    invalidate();
    state = 'waiting';
    if (!last) status.replaceChildren();
    sync();
    if (paused || composing || (!inRange && mode !== 'edit')) return;
    if (delay) timer = window.setTimeout(draw, delay);
    else void draw();
  }
  function enter() {
    const pos = getPos();
    if (paused || pos == null) return;
    readingSource = !editor.isEditable;
    if (!readingSource) mode = 'edit';
    sync();
    if (state === 'waiting' && !timer && !job) schedule();
    if (!editor.isEditable) return;
    // 先让编辑器接管已显示的源码，再同步选区。重开宽图时原位置可能在视口外。
    editor.view.focus();
    const { selection, tr } = editor.state;
    const inside = selection instanceof TextSelection && selection.$from.start() === pos + 1
      && selection.$from.sameParent(selection.$to);
    if (!inside || !selection.empty) {
      tr.setSelection(TextSelection.create(tr.doc, inside ? selection.head : pos + 1));
      editor.view.dispatch(tr.setMeta('addToHistory', false));
    }
    // 选区更新会同步折叠上一张图的源码，等布局稳定后再定位光标。
    editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false).scrollIntoView());
  }
  function finish() {
    const pos = getPos();
    if (paused || pos == null) return;
    if (state === 'waiting' && !job) schedule();
    mode = 'view';
    readingSource = false;
    sync();
    if (!editor.isEditable) return;
    const { tr } = editor.state;
    const after = pos + tr.doc.nodeAt(pos)!.nodeSize;
    const next = Selection.findFrom(tr.doc.resolve(after), 1, true)
      ?? Selection.findFrom(tr.doc.resolve(pos), -1, true);
    tr.setSelection(next ?? NodeSelection.create(tr.doc, pos));
    editor.view.dispatch(tr.setMeta('addToHistory', false));
    if (next) editor.view.focus();
    else toggle.focus({ preventScroll: true });
  }
  toggle.onmousedown = e => e.preventDefault();
  toggle.onclick = () => mode === 'edit' || readingSource ? finish() : enter();
  let down: { pointerId: number; clientX: number; clientY: number } | undefined;
  let dragged = false, pannable = false, suppressClick = false;
  let panFrom = { x: 0, y: 0 };
  // 老 WebView 或测试环境可能不支持指针捕获，失败时照常拖拽平移。
  const capturePointer = (pointerId: number) => {
    try { preview.setPointerCapture?.(pointerId); } catch { /* 指针捕获不可用时忽略 */ }
  };
  const releasePointer = (pointerId: number) => {
    try {
      if (preview.hasPointerCapture?.(pointerId)) preview.releasePointerCapture?.(pointerId);
    } catch { /* 已经失去捕获时忽略 */ }
  };
  // 结束当前拖拽：清掉按下与平移状态并释放指针捕获；拖拽后松手时标记吞掉紧随其后的 click。
  const endPan = (pointerId: number | undefined, afterDrag: boolean) => {
    if (!down || pointerId !== down.pointerId) return;
    const wasDrag = dragged;
    down = undefined;
    dragged = false;
    pannable = false;
    releasePointer(pointerId);
    if (afterDrag && wasDrag) suppressClick = true;
  };
  preview.onpointerdown = e => {
    down = { pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY };
    panFrom = { x: e.clientX, y: e.clientY };
    // 滚动条区域（点在 preview 自身上）走原生滚动，只有点在图内容上才拖拽平移。
    pannable = e.button === 0 && e.target !== preview;
    dragged = e.button !== 0 || (e.target === preview && (e.offsetY >= preview.clientHeight || e.offsetX >= preview.clientWidth));
    // 新的一次按下开启新手势，清掉上一次拖拽可能残留的 click 抑制。
    suppressClick = false;
  };
  preview.onmousedown = e => {
    // 只阻止点图时预览抢焦点，保留滚动条拖动和 Tab 键聚焦。
    if (e.button === 0 && !dragged && editor.isEditable) e.preventDefault();
  };
  preview.onpointermove = e => {
    if (!down || e.pointerId !== down.pointerId) return;
    const dx = e.clientX - panFrom.x, dy = e.clientY - panFrom.y;
    if (!dragged && Math.hypot(dx, dy) > 5) {
      dragged = true;
      if (pannable) capturePointer(e.pointerId);
    }
    if (dragged && pannable) {
      preview.scrollLeft -= dx;
      preview.scrollTop -= dy;
      panFrom = { x: e.clientX, y: e.clientY };
    }
  };
  preview.onpointerup = e => endPan(e.pointerId, true);
  preview.onpointercancel = e => endPan(e.pointerId, false);
  preview.onlostpointercapture = e => endPan(e.pointerId, false);
  // 窗口失焦时浏览器不一定补发 pointercancel，主动收尾避免拖拽状态残留。
  const onWindowBlur = () => endPan(down?.pointerId, false);
  window.addEventListener('blur', onWindowBlur);
  preview.onclick = e => {
    // 拖拽松手后浏览器补发的 click 只消费抑制标记，不进入源码编辑。
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (!dragged && (!down || Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) <= 5)) enter();
    down = undefined;
    dragged = false;
    pannable = false;
  };

  const block: DiagramBlock = {
    pause() {
      paused = true;
      endPan(down?.pointerId, false);
      invalidate();
      unsubscribe?.();
      unsubscribe = undefined;
      nearby?.unobserve(dom);
      visible?.unobserve(dom);
      resize?.unobserve(dom);
      pending.delete(dom);
      visibility.delete(dom);
      inRange = onScreen = composing = false;
    },
    resume(reset, initialTheme) {
      // 历史替换可能直接复用正在绘制的视图，先取消旧任务和订阅。
      if (!paused && unsubscribe) block.pause();
      paused = false;
      mode = 'view';
      readingSource = findOpen = spanning = false;
      theme = initialTheme ?? readDiagramTheme();
      const nextTab = options.getTabId?.();
      // 显式重置或跨标签切换时回到适宽；同一标签内只改源码时保留用户手动调好的比例。
      if (reset || tab !== nextTab) zoom = 'fit';
      if (reset || tab !== nextTab || last?.source !== source) {
        last = undefined;
        preview.replaceChildren();
      }
      tab = nextTab;
      state = last?.palette === palette() ? 'ready' : 'waiting';
      status.replaceChildren();
      sync();
      unsubscribe = subscribeDiagramTheme(next => { theme = next; schedule(); });
      observe(dom, (near, seen) => {
        const promoted = seen && !onScreen;
        inRange = near;
        onScreen = seen;
        if (state !== 'waiting' || timer || mode === 'edit') return;
        if (!near) invalidate();
        else if (!job || promoted) schedule();
      });
    },
    find(open) { findOpen = open; sync(); },
    selection(entering) {
      if (paused) return;
      const pos = getPos();
      if (pos == null) return;
      const sel = editor.state.selection;
      const inside = sel instanceof TextSelection && sel.$from.start() === pos + 1 && sel.$from.sameParent(sel.$to);
      const cross = !inside && !(sel instanceof NodeSelection) && sel.from < pos + source.length + 2 && sel.to > pos;
      const next = inside && entering && editor.isEditable ? 'edit' : inside || cross ? mode : 'view';
      if (mode === next && cross === spanning) return;
      const revealStart = pre.hidden && next === 'edit' && sel.empty && sel.from === pos + 1;
      mode = next;
      spanning = cross;
      sync();
      if (mode === 'edit' && state === 'waiting' && !timer && !job) schedule();
      return revealStart ? pre : undefined;
    },
    composition(active) {
      if (composing === active && (active || state !== 'waiting' || job || timer)) return;
      composing = active;
      if (state === 'waiting') schedule(260);
    },
    update(text, lang) {
      if (text === source && lang === language) return;
      source = text;
      language = lang;
      schedule(260);
    },
    destroy() {
      block.pause();
      window.removeEventListener('blur', onWindowBlur);
      dom.removeEventListener('blue-diagram-layout', onLayout);
      unregister?.();
      preview.remove();
      status.remove();
      toggle.remove();
      zoomBox.remove();
      delete dom.dataset.blueDiagram;
      dom.classList.remove('diagram-view');
      pre.hidden = false;
    },
  };
  const unregister = options.registerDiagram?.(dom, block, switched);
  if (!options.diagramsPaused?.()) {
    block.resume(true);
    if (!source && editor.isEditable) {
      mode = 'edit';
      sync();
      if (!job) schedule();
    }
  }
  return block;
}
