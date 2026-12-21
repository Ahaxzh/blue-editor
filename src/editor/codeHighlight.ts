import { isHistoryTransaction } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { AddMarkStep, RemoveMarkStep, ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { createLowlight } from 'lowlight';

type Highlighter = ReturnType<typeof createLowlight>;
export const codeHighlightKey = new PluginKey<DecorationSet>('codeHighlight');

export function blockDecorations(node: PMNode, pos: number, low: Highlighter): Decoration[] {
  const result: Decoration[] = [];
  let offset = pos + 1;
  try {
    const { language } = node.attrs;
    const tree = language && low.registered(language)
      ? low.highlight(language, node.textContent) : low.highlightAuto(node.textContent);
    function visit(children: typeof tree.children, classes: string[]) {
      for (const child of children) {
        if (child.type === 'element') {
          const names = child.properties.className;
          visit(child.children, Array.isArray(names) ? classes.concat(names.map(String)) : classes);
        } else if (child.type === 'text') {
          // 未着色的文字也占用位置，和编辑器一样按 UTF-16 计数。
          const end = offset + child.value.length;
          if (end > offset && classes.length) result.push(Decoration.inline(offset, end, { class: classes.join(' ') }));
          offset = end;
        }
      }
    }
    visit(tree.children, []);
    return offset === pos + 1 + node.content.size ? result : [];
  } catch {
    // 单块解析失败时保留纯文本，继续处理后面的代码块。
    return [];
  }
}

export function fullHighlight(doc: PMNode, low: Highlighter): DecorationSet {
  const all: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'codeBlock') return;
    for (const item of blockDecorations(node, pos, low)) all.push(item);
    return false;
  });
  return DecorationSet.create(doc, all);
}

export function isBulkEdit(tr: Transaction): boolean {
  const event = tr.getMeta('uiEvent');
  return !!(tr.getMeta('paste') || event === 'paste' || event === 'drop' || tr.getMeta('blueBulkEdit'));
}

function editedBlock(tr: Transaction, state: EditorState) {
  const step = tr.steps[0];
  if (!(step instanceof ReplaceStep) || step.slice.openStart || step.slice.openEnd) return;
  for (let i = 0; i < step.slice.content.childCount; i++) if (!step.slice.content.child(i).isText) return;
  const old = state.doc.resolve(step.from);
  const next = tr.doc.resolve(tr.mapping.map(step.from, -1));
  if (!old.parent.isTextblock || !old.sameParent(state.doc.resolve(step.to))
    || !next.sameParent(tr.doc.resolve(tr.mapping.map(step.to, 1)))
    || old.start() !== next.start() || !old.parent.sameMarkup(next.parent)) return;
  if (!(state.selection instanceof TextSelection) || !state.selection.$cursor?.sameParent(old)
    || !(tr.selection instanceof TextSelection) || !tr.selection.$cursor?.sameParent(next)) return;
  return next;
}

export function codeHighlight(low: Highlighter): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: codeHighlightKey,
    state: {
      init: (_, state) => fullHighlight(state.doc, low),
      apply(tr, previous, state) {
        if (!tr.docChanged) return previous;
        const root = tr.getMeta('appendedTransaction');
        if (tr.steps.length !== 1 || isBulkEdit(tr) || isHistoryTransaction(tr)
          || (root && (isHistoryTransaction(root) || isBulkEdit(root)))) return fullHighlight(tr.doc, low);
        if (tr.steps[0] instanceof AddMarkStep || tr.steps[0] instanceof RemoveMarkStep) {
          return previous.map(tr.mapping, tr.doc);
        }
        const block = editedBlock(tr, state);
        if (!block) return fullHighlight(tr.doc, low);
        const mapped = previous.map(tr.mapping, tr.doc);
        if (block.parent.type.name !== 'codeBlock') return mapped;
        const from = block.start(), to = block.end();
        const old = mapped.find(from, to).filter(item => item.from >= from && item.to <= to);
        return mapped.remove(old).add(tr.doc, blockDecorations(block.parent, block.before(), low));
      },
    },
    props: { decorations: state => codeHighlightKey.getState(state) },
  });
}
