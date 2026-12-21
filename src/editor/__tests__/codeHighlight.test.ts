import { afterEach, expect, it, vi } from 'vitest';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { history, redo, undo } from '@tiptap/pm/history';
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import type { DecorationSet } from '@tiptap/pm/view';
import { common, createLowlight } from 'lowlight';
import { blockDecorations, codeHighlight, codeHighlightKey, fullHighlight } from '../codeHighlight';
import { lowlight } from '../extensions';

const schema = getSchema([StarterKit]);
const reference = createLowlight(common);
reference.registerAlias('plaintext', 'mermaid');
const code = (text: string, language = 'js') => schema.node('codeBlock', { language }, text ? schema.text(text) : null);
const ranges = (set: DecorationSet) => set.find().map(item => [item.from, item.to, Reflect.get(item, 'type').attrs.class]);
afterEach(() => { vi.restoreAllMocks(); });

function setup() {
  const doc = schema.node('doc', null, [code('const a = 1'), schema.node('paragraph', null, schema.text('正文')),
    schema.node('blockquote', null, [code('let b = 2')])]);
  let state = EditorState.create({ doc, plugins: [history(), codeHighlight(lowlight)] });
  const highlight = vi.spyOn(lowlight, 'highlight');
  const auto = vi.spyOn(lowlight, 'highlightAuto');
  function apply(tr: Transaction, count?: number) {
    highlight.mockClear();
    auto.mockClear();
    const previous = codeHighlightKey.getState(state);
    state = state.apply(tr);
    const actual = codeHighlightKey.getState(state)!;
    if (!tr.docChanged) expect(actual).toBe(previous);
    if (count !== undefined) expect(highlight.mock.calls.length + auto.mock.calls.length).toBe(count);
    const expected = fullHighlight(state.doc, reference);
    // 当前版本的类型声明隐藏了运行时的 eq 方法。
    expect((actual as DecorationSet & { eq(other: DecorationSet): boolean }).eq(expected)).toBe(true);
    expect(ranges(actual)).toEqual(ranges(expected));
  }
  function select(from: number, to = from) {
    apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)), 0);
  }
  return { get state() { return state; }, get tr() { return state.tr; }, apply, select };
}

it('块首、块尾、删空、表情和嵌套代码只重算当前块，正文和纯选区不高亮', () => {
  const ctx = setup();
  ctx.apply(ctx.tr.insertText('😀'), 1);
  ctx.select(ctx.state.doc.firstChild!.nodeSize - 1);
  ctx.apply(ctx.tr.insertText(';'), 1);
  ctx.apply(ctx.tr.delete(1, ctx.state.doc.firstChild!.nodeSize - 1), 1);
  ctx.apply(ctx.tr.insertText('let x = 3'), 1);
  ctx.select(ctx.state.doc.firstChild!.nodeSize + 1);
  ctx.apply(ctx.tr.insertText('甲'), 0);
  ctx.apply(ctx.tr.addMark(ctx.state.selection.from - 1, ctx.state.selection.from, schema.mark('bold')), 0);
  ctx.select(ctx.state.doc.content.size - 2);
  ctx.apply(ctx.tr.insertText('0'), 1);
});

it('语言、分拆、合并、跨块、选区替换、异块写入和多步编辑都全算', () => {
  const ctx = setup();
  ctx.apply(ctx.tr.setNodeMarkup(0, undefined, { language: 'python' }), 2);
  ctx.apply(ctx.tr.split(5), 3);
  ctx.apply(ctx.tr.join(ctx.state.doc.firstChild!.nodeSize), 2);
  ctx.select(1, 3);
  ctx.apply(ctx.tr.insertText('x'), 2);
  ctx.apply(ctx.tr.insertText('a', 2).insertText('b', 3), 2);
  ctx.apply(ctx.tr.insertText('x', ctx.state.doc.content.size - 2), 2);
  ctx.apply(ctx.tr.delete(2, ctx.state.doc.firstChild!.nodeSize + 2), 2);
});

it('粘贴、拖放、批量、历史和历史附加事务都全算', () => {
  const ctx = setup();
  for (const [key, value] of [['paste', true], ['uiEvent', 'paste'], ['uiEvent', 'drop'], ['blueBulkEdit', true]] as const) {
    ctx.apply(ctx.tr.insertText('a').setMeta(key, value), 2);
  }
  let root: Transaction | undefined;
  expect(undo(ctx.state, tr => { root = tr; ctx.apply(tr, 2); })).toBe(true);
  expect(redo(ctx.state, tr => ctx.apply(tr, 2))).toBe(true);
  ctx.apply(ctx.tr.insertText('x').setMeta('appendedTransaction', root), 2);
});

it('别名按注册语言处理，未知语言和未指定语言自动检测', () => {
  const known = vi.spyOn(lowlight, 'highlight');
  const auto = vi.spyOn(lowlight, 'highlightAuto');
  for (const lang of ['js', 'mermaid', 'blue-unknown', '']) blockDecorations(code('let x = 2', lang), 0, lowlight);
  expect(known.mock.calls.map(call => call[0])).toEqual(['js', 'mermaid']);
  expect(auto).toHaveBeenCalledTimes(2);
});

it('嵌套类从外到内叠加，普通文字和表情按 UTF-16 占位', () => {
  vi.spyOn(lowlight, 'highlight').mockReturnValueOnce({ type: 'root', children: [
    { type: 'text', value: '😀 ' }, { type: 'element', tagName: 'span', properties: { className: ['outer'] }, children: [
      { type: 'element', tagName: 'span', properties: { className: ['inner'] }, children: [{ type: 'text', value: 'x' }] },
    ] },
  ] });
  const doc = schema.node('doc', null, [code('😀 x')]);
  expect(ranges(fullHighlight(doc, lowlight))).toEqual([[4, 5, 'outer inner']]);
});

it('抛错或区间错位只丢弃出错块的颜色', () => {
  const doc = schema.node('doc', null, [code('let x'), code('let y'), code('const a = 1')]);
  vi.spyOn(lowlight, 'highlight').mockImplementationOnce(() => { throw Error('解析失败'); })
    .mockReturnValueOnce(reference.highlight('js', 'const a = 42'));
  const actual = fullHighlight(doc, lowlight).find();
  expect(actual.length).toBeGreaterThan(0);
  expect(actual.every(item => item.from > 14)).toBe(true);
});
