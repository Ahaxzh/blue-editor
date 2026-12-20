import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderSplitPreview } from '../../services/markdown';
import * as renderer from '../../services/mermaid';
import * as themes from '../../services/mermaidTheme';
import { prepareSplitDiagrams, type SplitDiagrams } from '../splitDiagrams';

const chart = '```mermaid\nflowchart LR\nA-->B\n```';
const frame = (label: string) => ({ width: 20, height: 10, diagramType: 'flowchart',
  svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${label}</text></svg>` });
const host = document.createElement('div');
const controllers: SplitDiagrams[] = [];
let notify: (theme: renderer.DiagramTheme) => void;
const unsubscribe = vi.fn();
beforeEach(() => {
  document.body.append(host);
  vi.spyOn(themes, 'readDiagramTheme').mockReturnValue({ key: '日', variables: {} });
  vi.spyOn(themes, 'subscribeDiagramTheme').mockImplementation(fn => { notify = fn; return unsubscribe; });
  vi.spyOn(renderer, 'renderMermaid').mockImplementation(async (_, options) => ({ ok: true, frame: frame(options.theme.key) }));
});
afterEach(() => {
  controllers.splice(0).forEach(c => c.dispose());
  host.replaceChildren();
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function prepare(markdown: string, previous: SplitDiagrams | null = null, tabId = 'A') {
  const { fragment, anchors } = renderSplitPreview(markdown);
  const original = anchors.map(a => ({ ...a }));
  const controller = prepareSplitDiagrams(fragment, anchors, previous, { tabId, preview: host });
  controllers.push(controller);
  return { fragment, anchors, original, controller, start() {
    previous?.dispose();
    host.replaceChildren(fragment);
    controller.start();
  } };
}

it('只重定向代码块的行号锚点，列表和引用内的图原地替换', async () => {
  const page = prepare(`${chart}\n\n> ${chart.replaceAll('\n', '\n> ')}\n\n- 项目\n\n  ${chart.replaceAll('\n', '\n  ')}`);
  const layout = vi.fn();
  host.addEventListener('blue-diagram-layout', layout, { once: true });
  page.start();
  expect(page.anchors[0].element).toBe(host.querySelector('.blue-diagram'));
  for (const [i, anchor] of page.anchors.entries()) {
    expect(anchor.line).toBe(page.original[i].line);
    if (!page.original[i].element.matches('pre')) expect(anchor.element).toBe(page.original[i].element);
  }
  await vi.waitFor(() => expect(host.querySelectorAll('svg')).toHaveLength(3));
  expect(host.querySelector('li .blue-diagram')).not.toBeNull();
  expect(host.querySelector('blockquote .blue-diagram')).not.toBeNull();
  expect(layout).toHaveBeenCalled();
});

it('同标签的重复帧在插入前复用，每个横滚位置分别恢复，换标签不复用', async () => {
  const md = `${chart}\n\n${chart}`;
  const first = prepare(md);
  first.start();
  await vi.waitFor(() => expect(host.querySelectorAll('svg')).toHaveLength(2));
  host.querySelectorAll('.blue-diagram').forEach((box, i) => { box.scrollLeft = 10 + i; });
  const second = prepare(md, first.controller);
  expect(second.fragment.querySelectorAll('svg')).toHaveLength(2);
  second.start();
  expect([...host.children].map(box => box.scrollLeft)).toEqual([10, 11]);
  expect(renderer.renderMermaid).toHaveBeenCalledTimes(2);
  expect(prepare(chart, second.controller, 'B').fragment.querySelector('svg')).toBeNull();
});

it('失败回退原始节点和错误原因，换肤后重新绘制', async () => {
  vi.mocked(renderer.renderMermaid).mockResolvedValueOnce({ ok: false, reason: 'syntax', message: '语法错误' });
  const page = prepare(chart);
  page.start();
  await vi.waitFor(() => expect(host.querySelector('pre')).toBe(page.original[0].element));
  expect(host.textContent).toContain('语法错误');
  notify({ key: '夜', variables: {} });
  await vi.waitFor(() => expect(host.querySelector('.blue-diagram')?.textContent).toBe('夜'));
});

it('没有可见性观察器时两次超时后六张图立即显示源码，显式重试恢复', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.mocked(renderer.renderMermaid).mockRestore();
  const started = vi.fn();
  vi.stubGlobal('Worker', class {
    postMessage = started;
    terminate() {}
  });
  const source = Array.from({ length: 6 }, (_, i) => chart.replace('A-->', `A${i}-->`)).join('\n\n');
  const page = prepare(source);
  page.start();
  await vi.advanceTimersByTimeAsync(10000);
  expect(started).toHaveBeenCalledTimes(2);
  expect(host.querySelectorAll('pre')).toHaveLength(6);
  vi.spyOn(renderer, 'renderMermaid').mockResolvedValue({ ok: true, frame: frame('恢复') });
  host.querySelector('button').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(host.querySelectorAll('svg')).toHaveLength(6);
});

it('语法错误中断连续失败计数，切换文档重新绘制', async () => {
  const unavailable = { ok: false, reason: 'unavailable', message: '无法启动' } as const;
  const render = vi.mocked(renderer.renderMermaid).mockResolvedValueOnce(unavailable)
    .mockResolvedValueOnce({ ok: false, reason: 'syntax', message: '语法错误' })
    .mockResolvedValueOnce(unavailable).mockResolvedValueOnce(unavailable);
  const page = prepare(Array(6).fill(chart).join('\n\n'));
  page.start();
  await vi.waitFor(() => expect(host.querySelectorAll('pre')).toHaveLength(6));
  expect(render).toHaveBeenCalledTimes(4);
  prepare(chart, page.controller, 'B').start();
  await vi.waitFor(() => expect(host.querySelector('svg')).toBeTruthy());
});

it('销毁取消订阅及未完成任务，晚到结果不能写回仍连接的容器', async () => {
  let finish!: (value: renderer.DiagramResult) => void;
  vi.mocked(renderer.renderMermaid).mockReturnValueOnce(new Promise(done => { finish = done; }));
  const page = prepare(chart);
  page.start();
  page.controller.dispose();
  expect(vi.mocked(renderer.renderMermaid).mock.calls[0][1].signal?.aborted).toBe(true);
  expect(unsubscribe).toHaveBeenCalled();
  finish({ ok: true, frame: frame('过期') });
  await Promise.resolve();
  expect(host.querySelector('.blue-diagram')?.textContent).toBe('');
});
