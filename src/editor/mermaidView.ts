import type { Editor } from '@tiptap/core';
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import { isMermaidLanguage, mountMermaid, renderMermaid, type DiagramTheme } from '../services/mermaid';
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
  preview.setAttribute('aria-label', '图表预览，可横向滚动');
  const status = document.createElement('div');
  status.className = 'blue-diagram-status';
  status.contentEditable = 'false';
  status.setAttribute('role', 'status');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'blue-diagram-toggle';
  head.append(toggle);
  dom.dataset.blueDiagram = 'mermaid';
  dom.append(preview, status);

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
    toggle.textContent = editing ? '完成' : editor.isEditable ? '编辑' : '查看源码';
    toggle.setAttribute('aria-label', toggle.textContent);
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
      preview.scrollLeft = x;
      last = { source: body, palette: key };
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
  let down: PointerEvent | undefined, dragged = false;
  preview.onpointerdown = e => {
    down = e;
    dragged = e.button !== 0 || (e.target === preview && (e.offsetY >= preview.clientHeight || e.offsetX >= preview.clientWidth));
  };
  preview.onmousedown = e => {
    // 只阻止点图时预览抢焦点，保留滚动条拖动和 Tab 键聚焦。
    if (e.button === 0 && !dragged && editor.isEditable) e.preventDefault();
  };
  preview.onpointermove = e => {
    if (down && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > 5) dragged = true;
  };
  preview.onpointercancel = () => { dragged = true; };
  preview.onclick = e => {
    if (!dragged && (!down || Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) <= 5)) enter();
    down = undefined;
    dragged = false;
  };

  const block: DiagramBlock = {
    pause() {
      paused = true;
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
      if (reset || tab !== options.getTabId?.() || last?.source !== source) {
        last = undefined;
        preview.replaceChildren();
      }
      tab = options.getTabId?.();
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
      unregister?.();
      preview.remove();
      status.remove();
      toggle.remove();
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
