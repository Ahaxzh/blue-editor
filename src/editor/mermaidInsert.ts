import type { Editor, Range } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { Fragment, type ResolvedPos } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';

export const MERMAID_EXAMPLE = `flowchart LR
  A[写初稿] --> B{读着顺吗？}
  B -->|顺| C[发布]
  B -->|再改改| A
`;

export function inTableCell(pos: ResolvedPos): boolean {
  for (let depth = pos.depth; depth > 0; depth--) {
    const name = pos.node(depth).type.name;
    if (name === 'tableCell' || name === 'tableHeader') return true;
  }
  return false;
}

export function insertMermaid(editor: Editor, range?: Range): boolean {
  if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return false;
  const fail = () => {
    editor.view.dom.dispatchEvent(new Event('blue-diagram-insert-failed'));
    return false;
  };
  const { doc, selection, schema } = editor.state;
  let { from, to } = range ?? { from: selection.to, to: selection.to };
  if (from < 0 || from > to || to > doc.content.size || !schema.nodes.codeBlock) return fail();
  const $end = doc.resolve(to);
  if (inTableCell(selection.$from) || inTableCell(selection.$to)
    || (range && (inTableCell(doc.resolve(from)) || inTableCell($end)))) return fail();
  const block = $end.parent;
  const container = block.isTextblock ? $end.node(-1) : block;
  const index = block.isTextblock ? $end.index(-1) : $end.index();
  const diagram = schema.nodes.codeBlock.create({ language: 'mermaid' }, schema.text(MERMAID_EXAMPLE));
  let pos = from;
  if (block.isTextblock) {
    if (from < $end.start()) return fail();
    const code = block.type.name === 'codeBlock';
    const left = code ? block : block.cut(0, from - $end.start());
    const right = block.cut(code ? block.content.size : $end.parentOffset);
    const pieces = [diagram];
    if (code || left.content.size) pieces.unshift(left);
    if (right.content.size) pieces.push(right);
    if (!container.canReplace(index, index + 1, Fragment.fromArray(pieces))) return fail();
    pos = $end.before() + (pieces[0] === diagram ? 0 : left.nodeSize);
    if (code) from = to = $end.after();
    else {
      if (!left.content.size) from = $end.before();
      if (!right.content.size) to = $end.after();
    }
  } else if (from !== to || !container.canReplaceWith(index, index, diagram.type)) return fail();

  // 先在同一事务里检查实际插入位置，避免自动调整层级时误删正文。
  const ok = editor.commands.command(({ commands, tr }) => {
    closeHistory(tr).setTime(0);
    if (!commands.insertContentAt({ from, to }, diagram.toJSON(), { updateSelection: false })
      || !tr.docChanged || !tr.doc.nodeAt(pos)?.eq(diagram)) {
      tr.setMeta('preventDispatch', true);
      return false;
    }
    tr.setSelection(TextSelection.create(tr.doc, pos + 1));
    return true;
  });
  if (!ok) return fail();
  editor.view.focus();
  return true;
}
