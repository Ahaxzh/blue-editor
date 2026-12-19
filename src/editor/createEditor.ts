// 编辑器组装工厂：整合 TipTap 真所见即所得内核、图片自动压缩落盘、专注/打字机模式与大纲提取

import { createDocument, Editor, type Range } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { EditorState, Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import {
  Callout,
  EnhancedCodeBlock,
  MathBlock,
  MathInline,
  RawHtmlBlock,
  ResizableImage,
  refreshEditorImages,
  SmartClipboard,
} from './extensions';
import { SlashMenuController } from './slash';
import { BubbleToolbarController, TableToolbarController } from './table-bar';
import { bridge, type AppSettings } from '../services/bridge';
import { isAllowedImage, editorJsonToMarkdown, markdownToEditorHtml, type BlockLine, type PreviewAnchor } from '../services/markdown';

const findHighlightKey = new PluginKey<DecorationSet>('findHighlight');

export interface HeadingItem {
  level: number;
  text: string;
  pos: number;
}

export interface EditorHostOptions {
  element: HTMLElement;
  scrollContainer: HTMLElement;
  slashMenuEl: HTMLElement;
  tableBarEl: HTMLElement;
  bubbleBarEl: HTMLElement;
  getDocPath: () => string | null;
  getTabId?: () => string;
  getAssetOptions?: () => Pick<AppSettings, 'assetDirMode' | 'assetDirName'>;
  onSharedAsset?: (docPath: string) => void;
  canInsertImage?: () => boolean;
  isTypewriter: () => boolean;
  isFocusMode: () => boolean;
  onChange: () => void;
  onSelectionChange: () => void;
  onOpenCard: (text: string) => void;
  onOpenLink: (href: string) => void;
  onToast: (msg: string) => void;
}

/** 将粘贴的大图在客户端压缩为轻量 WebP（小图或 GIF 保持原样） */
async function compressImageIfNeeded(file: File): Promise<{ name: string; bytes: Uint8Array }> {
  const raw = new Uint8Array(await file.arrayBuffer());
  if (file.type === 'image/gif' || file.type === 'image/svg+xml' || raw.byteLength < 180 * 1024) {
    return { name: file.name || 'image.png', bytes: raw };
  }
  try {
    const bmp = await createImageBitmap(file);
    const maxW = 1920;
    const scale = bmp.width > maxW ? maxW / bmp.width : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return { name: file.name || 'image.png', bytes: raw };
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/webp', 0.86));
    if (!blob || blob.size >= raw.byteLength) {
      return { name: file.name || 'image.png', bytes: raw };
    }
    const base = (file.name || 'image').replace(/\.[^.]+$/, '');
    return { name: `${base}.webp`, bytes: new Uint8Array(await blob.arrayBuffer()) };
  } catch {
    return { name: file.name || 'image.png', bytes: raw };
  }
}

export function createBlueEditor(opts: EditorHostOptions) {
  let slashCtrl: SlashMenuController;
  let tableCtrl: TableToolbarController;
  let bubbleCtrl: BubbleToolbarController;
  let suppressChange = false;
  // 滚动归位令牌：任何主动滚动都会让它自增，使旧的延后归位立即失效
  let scrollSyncToken = 0;
  let typewriterRafId = 0, restoreFrame = 0;
  function cancelScroll() {
    scrollSyncToken++;
    if (restoreFrame) cancelAnimationFrame(restoreFrame);
    if (typewriterRafId) cancelAnimationFrame(typewriterRafId);
    restoreFrame = typewriterRafId = 0;
  }
  const located = () => opts.scrollContainer.dispatchEvent(new Event('split-locate'));

  const getTopLevelBlockDom = (editor: Editor): HTMLElement | null => {
    const { from } = editor.state.selection;
    const $pos = editor.state.doc.resolve(from);
    if ($pos.depth < 1) return null;
    const domNode = editor.view.nodeDOM($pos.before(1));
    return domNode instanceof HTMLElement ? domNode : null;
  };

  const updateFocusBlock = (editor: Editor) => {
    const pm = editor.view.dom;
    pm.querySelectorAll('.is-active-block').forEach((el) => el.classList.remove('is-active-block'));
    if (!opts.isFocusMode()) return;
    getTopLevelBlockDom(editor)?.classList.add('is-active-block');
  };

  const updateTypewriterLine = (editor: Editor) => {
    const pm = editor.view.dom;
    pm.querySelectorAll('.is-typewriter-line').forEach((el) => el.classList.remove('is-typewriter-line'));
    if (!opts.isTypewriter()) return;
    getTopLevelBlockDom(editor)?.classList.add('is-typewriter-line');
  };

  const syncTypewriterScroll = (editor: Editor) => {
    if (suppressChange || !opts.isTypewriter()) return;
    if (typewriterRafId) cancelAnimationFrame(typewriterRafId);
    const token = scrollSyncToken;
    typewriterRafId = requestAnimationFrame(() => {
      typewriterRafId = 0;
      if (token !== scrollSyncToken || suppressChange || !opts.isTypewriter()) return;
      const { from } = editor.state.selection;
      try {
        const coords = editor.view.coordsAtPos(from);
        const box = opts.scrollContainer.getBoundingClientRect();
        // 顶部留白已扩至 38vh，按行中心对齐容器约 43% 视口高度，首段自然落于舒适甜点位
        const caretCenterY = (coords.top + coords.bottom) / 2;
        const targetY = box.top + box.height * 0.43;
        const delta = caretCenterY - targetY;
        const maxScroll = Math.max(0, opts.scrollContainer.scrollHeight - opts.scrollContainer.clientHeight);
        const currentTop = opts.scrollContainer.scrollTop;
        const desiredTop = Math.max(0, Math.min(maxScroll, currentTop + delta));
        if (Math.abs(desiredTop - currentTop) > 10) {
          opts.scrollContainer.scrollTop = desiredTop;
          located();
        }
      } catch {
        // 忽略离屏坐标异常
      }
    });
  };

  let generation = 0;
  const imageTasks = new Set<Promise<boolean>>();
  async function insertImages(editor: Editor, files: File[]) {
    const docPath = opts.getDocPath();
    const tabId = opts.getTabId?.();
    const started = generation;
    const asset = opts.getAssetOptions?.() ?? {};
    const checkTarget = () => {
      if (editor.isDestroyed || started !== generation || opts.getTabId?.() !== tabId || opts.getDocPath() !== docPath) {
        throw new Error('文档已切换，请回到原文重新插入图片');
      }
    };
    for (const f of files) {
      if (!f.type.startsWith('image/')) continue;
      const { name, bytes } = await compressImageIfNeeded(f);
      checkTarget();
      let src: string;
      if (docPath) {
        const raw = await bridge.saveAsset(docPath, name, bytes, asset);
        if (asset.assetDirMode === 'shared') opts.onSharedAsset?.(docPath);
        src = raw.split('/').map(part => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/');
      } else {
        // 未保存文档先转为 data URL，保存后可继续使用
        const blob = new Blob([bytes as unknown as BlobPart], { type: name.endsWith('.webp') ? 'image/webp' : f.type });
        src = await new Promise<string>((res, reject) => {
          const reader = new FileReader();
          reader.onerror = reader.onabort = () => reject(new Error('无法读取图片，请重试'));
          reader.onload = () => res(String(reader.result || ''));
          reader.readAsDataURL(blob);
        });
      }
      checkTarget();
      if (!src || !isAllowedImage(src)) throw new Error('未命名文档只能嵌入 PNG、JPEG、GIF 或 WebP 图片');
      if (!editor.chain().focus().setImage({ src, alt: name }).run()) throw new Error('请换个位置插入图片');
    }
  }

  function handleImageFiles(editor: Editor, files: File[]) {
    if (opts.canInsertImage?.() === false) return;
    const task = insertImages(editor, files).then(() => true, err => {
      opts.onToast(`插入图片失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    });
    imageTasks.add(task);
    void task.finally(() => imageTasks.delete(task));
  }

  function refreshImages() {
    refreshEditorImages(editor.view.dom, opts.getDocPath());
  }

  const editor = new Editor({
    element: opts.element,
    extensions: [
      StarterKit.configure({
        codeBlock: false,
      }),
      EnhancedCodeBlock,
      Link.configure({
        openOnClick: false,
        autolink: true,
      }),
      Placeholder.configure({
        placeholder: '开始写作，或输入 / 快速插入标题、代码块、表格、公式与提示框…',
      }),
      Table.configure({
        resizable: false,
        renderWrapper: true,
      }),
      TableRow,
      TableHeader,
      TableCell,
      TaskList,
      TaskItem.configure({ nested: true }),
      ResizableImage.configure({
        inline: false,
        allowBase64: true,
        getDocPath: opts.getDocPath,
      }),
      MathInline,
      MathBlock,
      RawHtmlBlock.configure({
        getDocPath: opts.getDocPath,
        onOpenLink: opts.onOpenLink,
      }),
      Callout,
      SmartClipboard,
    ],
    editorProps: {
      handleKeyDown(_view, event) {
        if (event.isComposing || event.keyCode === 229) return false;
        if (slashCtrl?.handleKeyDown(event)) return true;
        // 代码块内按 Tab 插入两个空格，不再切走焦点
        if (event.key === 'Tab' && editor.isActive('codeBlock')) {
          event.preventDefault();
          editor.commands.insertContent('  ');
          return true;
        }
        return false;
      },
      handleClick(_view, _pos, event) {
        const target = event.target as HTMLElement | null;
        const a = target?.closest('a');
        if (a && (event.ctrlKey || event.metaKey || !editor.isEditable)) {
          event.preventDefault();
          const href = a.getAttribute('href') || '';
          if (href) opts.onOpenLink(href);
          return true;
        }
        return false;
      },
      handlePaste(_view, event) {
        const files = [...(event.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
        if (files.length) {
          event.preventDefault();
          void handleImageFiles(editor, files);
          return true;
        }
        return false;
      },
      handleDrop(_view, event) {
        const files = [...(event.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
        if (files.length) {
          event.preventDefault();
          void handleImageFiles(editor, files);
          return true;
        }
        return false;
      },
    },
    onUpdate({ editor: ed }) {
      if (!suppressChange) {
        slashCtrl?.update();
        tableCtrl?.update();
        bubbleCtrl?.update();
        opts.onChange();
      }
      updateFocusBlock(ed);
      updateTypewriterLine(ed);
      syncTypewriterScroll(ed);
    },
    onSelectionUpdate({ editor: ed }) {
      if (!suppressChange) {
        slashCtrl?.update();
        tableCtrl?.update();
        bubbleCtrl?.update();
      }
      updateFocusBlock(ed);
      updateTypewriterLine(ed);
      syncTypewriterScroll(ed);
      opts.onSelectionChange();
    },
    onBlur() {
      setTimeout(() => {
        slashCtrl?.close();
        if (!opts.bubbleBarEl.contains(document.activeElement)) {
          bubbleCtrl?.hide();
        }
      }, 160);
    },
  });

  editor.registerPlugin(new Plugin({
    key: findHighlightKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, previous) {
        const hit: Range | null | undefined = tr.getMeta(findHighlightKey);
        if (hit) return DecorationSet.create(tr.doc, [Decoration.inline(hit.from, hit.to, { class: 'find-match' })]);
        return hit === null || tr.docChanged ? DecorationSet.empty : previous;
      },
    },
    props: { decorations: (state) => findHighlightKey.getState(state) },
  }));

  slashCtrl = new SlashMenuController(opts.slashMenuEl, editor);
  tableCtrl = new TableToolbarController(opts.tableBarEl, editor);
  bubbleCtrl = new BubbleToolbarController(opts.bubbleBarEl, editor, {
    onCard: opts.onOpenCard,
  });

  const onScrollContainerScroll = () => {
    tableCtrl.update();
    bubbleCtrl.hide();
    slashCtrl.close();
  };
  const onScrollContainerWheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && event.deltaY) cancelScroll();
  };

  opts.scrollContainer.addEventListener('scroll', onScrollContainerScroll);
  opts.scrollContainer.addEventListener('wheel', onScrollContainerWheel, { passive: true });
  opts.scrollContainer.addEventListener('pointerdown', cancelScroll);

  return {
    editor,
    cancelScroll,
    refreshImages,
    invalidateImages() { generation++; },
    async waitForImages() { return (await Promise.all(imageTasks)).every(Boolean); },
    blockAnchors(lines: BlockLine[]): PreviewAnchor[] {
      const selected = new Map<number, number>();
      for (let i = 0; i < lines.length; i += Math.ceil(lines.length / 500)) selected.set(lines[i].index, lines[i].line);
      const anchors: PreviewAnchor[] = [];
      editor.state.doc.forEach((_node, offset, index) => {
        const line = selected.get(index);
        if (line === undefined) return;
        const element = editor.view.nodeDOM(offset);
        if (element instanceof Element) anchors.push({ element, line });
      });
      return anchors;
    },
    /** 毫秒级载入 Markdown 并重置撤销栈，返回耗时(ms) */
    setMarkdown(md: string, targetScrollTop = 0): number {
      generation++;
      cancelScroll();
      const t0 = performance.now();
      suppressChange = true;
      try {
        const html = markdownToEditorHtml(md);
        editor.commands.setContent(html, false);
        // 载入新文档后重置历史撤销栈，防止切标签或首次排版修正 Ctrl+Z 串回旧文档
        const fresh = EditorState.create({
          doc: editor.state.doc,
          selection: Selection.atStart(editor.state.doc),
          plugins: editor.state.plugins,
        });
        editor.view.updateState(fresh);
        refreshImages();
      } finally {
        suppressChange = false;
      }
      bubbleCtrl.hide();
      tableCtrl.hide();
      slashCtrl.close();
      const safeTop = Math.max(0, targetScrollTop);
      opts.scrollContainer.scrollTop = safeTop;
      const token = ++scrollSyncToken;
      updateFocusBlock(editor);
      updateTypewriterLine(editor);
      // 等字体/表格/代码块布局完成后再校正一次，期间用户一旦滚动即放弃
      restoreFrame = requestAnimationFrame(() => {
        restoreFrame = 0;
        if (token === scrollSyncToken) opts.scrollContainer.scrollTop = safeTop;
      });
      return Math.round((performance.now() - t0) * 10) / 10;
    },
    replaceMarkdownUndoable(md: string): void {
      generation++;
      const doc = createDocument(markdownToEditorHtml(md), editor.schema);
      cancelScroll();
      // 单独记录这一次整篇替换，不和前后紧挨着的输入合并。
      const tr = closeHistory(editor.state.tr).setTime(0);
      tr.replaceWith(0, tr.doc.content.size, doc.content);
      tr.setSelection(Selection.atStart(tr.doc));
      editor.view.dispatch(tr);
    },
    getMarkdown(): string {
      return editorJsonToMarkdown(editor.getJSON());
    },
    getHeadings(): HeadingItem[] {
      const out: HeadingItem[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'heading') {
          const text = node.textContent.trim();
          if (text) out.push({ level: Number(node.attrs.level || 1), text, pos });
        }
      });
      return out;
    },
    showFindMatch(hit: Range | null): void {
      if (hit) cancelScroll();
      editor.view.dispatch(editor.state.tr.setMeta(findHighlightKey, hit));
      if (hit) {
        editor.view.dom.querySelector('.find-match')?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        located();
      }
    },
    scrollToPos(pos: number): void {
      cancelScroll();
      editor.chain().focus(null, { scrollIntoView: false }).setTextSelection(Math.min(pos + 1, editor.state.doc.content.size)).run();
      try {
        const domAt = editor.view.domAtPos(Math.min(pos + 1, editor.state.doc.content.size));
        const el = domAt.node.nodeType === 1 ? (domAt.node as HTMLElement) : domAt.node.parentElement;
        el?.scrollIntoView({ behavior: 'instant', block: 'center' });
        located();
      } catch {
        // 忽略边界定位异常
      }
    },
    refreshFloatingTools(): void {
      tableCtrl.update();
      if (editor.view.hasFocus()) bubbleCtrl.update();
      else bubbleCtrl.hide();
    },
    refreshFocusBlock(): void {
      updateFocusBlock(editor);
      updateTypewriterLine(editor);
    },
    destroy(): void {
      cancelScroll();
      opts.scrollContainer.removeEventListener('scroll', onScrollContainerScroll);
      opts.scrollContainer.removeEventListener('wheel', onScrollContainerWheel);
      opts.scrollContainer.removeEventListener('pointerdown', cancelScroll);
      slashCtrl.close();
      tableCtrl.destroy();
      bubbleCtrl.destroy();
      editor.destroy();
    },
  };
}
