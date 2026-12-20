// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isMermaidLanguage, mountMermaid, renderMermaid } from '../mermaid';
import { findMermaidBlocks } from '../mermaidDom';
import { loadEngine, renderDiagram, type RenderRequest } from '../mermaid.worker';
import { paperDiagramTheme } from '../mermaidTheme';

const theme = paperDiagramTheme();
const options = { theme, priority: 'visible' } as const;
const now = new Date(2026, 6, 1, 14).getTime();
const engine = loadEngine();
const draw = async (source: string) => renderDiagram(await engine, source, theme, now);

it('只识别完整的语言名，不改变原文和标签', () => {
  for (const name of ['mermaid', 'MerMaid', 'MERMAID']) expect(isMermaidLanguage(name)).toBe(true);
  for (const name of [null, {}, 1, ' mermaid', 'mmd', 'mermaid-js', 'mermaid2', '']) expect(isMermaidLanguage(name)).toBe(false);
  const root = document.createElement('section');
  root.innerHTML = '<pre><code class="abc language-MeRmAiD">  图<span>&lt;中文&gt;</span>\n</code></pre>'
    + '<pre><code class="language-mermaid"></code><i></i></pre><code class="language-mermaid"></code><pre><code class="language-mmd"></code></pre>';
  const before = root.innerHTML;
  expect(findMermaidBlocks(root)).toEqual([{ pre: root.firstChild, code: root.querySelector('code'), source: '  图<中文>\n' }]);
  expect(root.innerHTML).toBe(before);
});
it('测试环境不安装消息监听', () => expect(window.onmessage).toBeNull());
it.each([
  'flowchart LR\n A[写初稿] --> B{读着顺吗？}', 'graph TD\n A[开始] --> B[结束]',
  'sequenceDiagram\n 用户->>服务器: 请求', 'stateDiagram\n 草稿 --> 审核', 'stateDiagram-v2\n 草稿 --> 发布',
  'classDiagram\n 用户 <|-- 管理员', 'erDiagram\n 用户 ||--o{ 订单 : 拥有',
  'gantt\n title 计划\n section 设计\n 调研 :a1, 2026-06-01, 3d', 'mindmap\n  root((主题))\n    分支',
  'gitGraph\n commit id:"初始化"\n branch "功能"\n commit', 'pie title 时间\n "工作" : 2',
])('真实引擎绘制 %s', async source => {
  const result = await draw(source);
  expect(result).toMatchObject({ ok: true, frame: { svg: expect.stringMatching(/[\u4e00-\u9fff]/) } });
  if (result.ok) expect(result.frame.svg).toContain('data-mermaid-version="13.0.0"');
});
it('保留中文和尖括号的字面含义，忽略危险链接', async () => {
  const result = await draw('%% 注释\nflowchart LR\n A["中文<script>文字</script>"]\n click A "javascript:alert(1)"');
  expect(result).toMatchObject({ ok: true });
  if (result.ok) {
    expect(result.frame.svg).toContain('&lt;script&gt;');
    expect(result.frame.svg).not.toMatch(/<script|href="javascript:/);
  }
});
it.each([
  ['sankey-beta\nA,B,10', 'unsupported', '桑基图'], ['胡乱写', 'unknown', '第一行'],
  ['gitGraph\n commit\n branch 功能', 'syntax', '双引号'],
  ['gantt\n dateFormat YYYY-MM-DD\n 任务 :a, 2026-13-45, 3d', 'semantic', '日期'],
])('中文错误提示 %s', async (source, reason, hint) => {
  expect(await draw(source)).toMatchObject({ ok: false, reason, message: expect.stringContaining(hint) });
});
it('语法错误保留相对正文的行列', async () => {
  expect(await draw('flowchart LR\n  A[开始 --> B')).toEqual({ ok: false, reason: 'syntax', line: 2, column: 4, message: '第 2 行第 4 列，方括号还没合上' });
});

const instances: FakeWorker[] = [];
class FakeWorker {
  requests: RenderRequest[] = [];
  onmessage: (event: { data: unknown }) => void;
  terminate = vi.fn();
  constructor() { instances.push(this); }
  postMessage(request: RenderRequest) { this.requests.push(request); }
  get last() { return this.requests.at(-1); }
  ready() { this.onmessage({ data: { kind: 'ready', epoch: this.last.epoch } }); }
  reply(svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 25"><text>中文</text></svg>') {
    const frame = { svg, width: 0, height: 0, diagramType: 'pie' };
    this.onmessage({ data: { ...this.last, kind: 'result', result: { ok: true, frame } } });
  }
}

describe('调度', () => {
  beforeEach(() => { instances.length = 0; vi.useFakeTimers(); vi.stubGlobal('Worker', FakeWorker); });
  afterEach(() => { vi.runAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  it.each([
    '\uFEFF---\ntheme: base\n---', '\n\n---\ntheme: base\n---', '  \t---  \n  theme: base\n  ---',
    '---\r\ntheme: base\r\n---', '\uFEFF\n  %%{init:\n {"theme":"base"}\n}%%',
  ])('配置头在创建线程前被拒绝 %s', async header => {
    const result = renderMermaid(`${header}\nflowchart LR\n A-->B`, options);
    expect(instances).toHaveLength(0);
    expect(await result).toMatchObject({ ok: false, reason: 'config' });
  });
  it('空白、配置指令、超限都不创建线程', async () => {
    for (const [source, reason] of [[' \n', 'empty'], ['graph TD\n %%{init: {}}%%', 'config'], ['\r\n---\rtheme: base\r---', 'config'], ['中'.repeat(50001), 'limit'], ['\r\n'.repeat(1000), 'limit']]) {
      expect(await renderMermaid(source, options)).toMatchObject({ reason });
    }
    expect(instances).toHaveLength(0);
    const edge = renderMermaid('中'.repeat(49001) + '\n'.repeat(999), options);
    instances[0].reply();
    expect(await edge).toMatchObject({ ok: true });
  });
  it('同键合并、独立取消，缓存返回的图可重复挂载', async () => {
    const control = new AbortController();
    const first = renderMermaid('  %% 注释\r\n图\r', { ...options, signal: control.signal, now });
    const next = renderMermaid('  %% 注释\n图\n', { ...options, now: now + 1000 });
    control.abort();
    expect(await first).toMatchObject({ reason: 'cancelled' });
    const worker = instances[0];
    expect(worker.last.now).toBe(new Date(now).setHours(0, 0, 0, 0));
    expect(worker.last.source).toBe('  %% 注释\n图\n');
    worker.reply();
    const result = await next;
    expect(result).toMatchObject({ ok: true, frame: { width: 20, height: 25 } });
    expect(await renderMermaid(worker.last.source, { ...options, now })).toEqual(result);
    expect(worker.requests).toHaveLength(1);
    if (result.ok) {
      const a = document.createElement('div'), b = document.createElement('div');
      mountMermaid(result.frame, a); mountMermaid(result.frame, b);
      expect(a.firstChild).not.toBe(b.firstChild);
      expect(a.textContent).toBe('中文');
    }
    vi.advanceTimersByTime(60000);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
  it('取消最后一个排队者，连续四个前台任务后优先导出', async () => {
    const abort = new AbortController();
    const order = ['visible', 'nearby', 'export', 'visible', 'editing', 'editing', 'editing', 'editing'] as const;
    const tasks = order.map((priority, i) =>
      renderMermaid('排队' + i, { theme, priority, signal: i === 6 ? abort.signal : undefined }));
    abort.abort();
    const worker = instances[0];
    for (let i = 0; i < 7; i++) worker.reply();
    expect(worker.requests.map(r => r.source.at(-1))).toEqual(['0', '4', '5', '7', '2', '3', '1']);
    expect((await Promise.all(tasks))[6]).toMatchObject({ reason: 'cancelled' });
  });
  it('启动与绘制独立计时，忽略旧回复，两次超时后停止本批任务', async () => {
    const jobs = ['甲', '乙', '丙'].map(s => renderMermaid(s, { theme, priority: 'export', now }));
    vi.advanceTimersByTime(5000);
    expect(instances[0].terminate).toHaveBeenCalledOnce();
    instances[0].reply();
    instances[1].ready();
    vi.advanceTimersByTime(2000);
    expect(instances[1].terminate).toHaveBeenCalledOnce();
    expect(await Promise.all(jobs)).toMatchObject([{ reason: 'timeout' }, { reason: 'timeout' }, { reason: 'unavailable' }]);
    expect(await renderMermaid('丁', { theme, priority: 'export', now })).toMatchObject({ reason: 'unavailable' });
    const retry = renderMermaid('丁', { theme, priority: 'export', now: now + 1 });
    instances[2].reply();
    expect(await retry).toMatchObject({ ok: true });
  });
  it('不缓存净化失败结果', async () => {
    const bad = renderMermaid('坏图', options);
    instances[0].reply('<svg/>');
    expect(await bad).toMatchObject({ reason: 'unsafe' });
    const good = renderMermaid('坏图', options);
    instances[0].reply();
    expect(await good).toMatchObject({ ok: true });
  });
  it('队列满时让预取腾位，前台等候空位时仍可取消', async () => {
    const jobs = Array.from({ length: 64 }, (_, i) => renderMermaid('占位' + i, options));
    const nearby = renderMermaid('预取', { theme, priority: 'nearby' });
    jobs.push(renderMermaid('编辑', { theme, priority: 'editing' }));
    expect(await nearby).toMatchObject({ reason: 'cancelled' });
    const control = new AbortController();
    const dropped = renderMermaid('放弃', { ...options, signal: control.signal });
    jobs.push(renderMermaid('等候', { theme, priority: 'export' }));
    control.abort();
    expect(await dropped).toMatchObject({ reason: 'cancelled' });
    const worker = instances[0];
    for (let i = 0; i < jobs.length; i++) worker.reply();
    expect(worker.requests[1].source).toBe('编辑');
    expect(worker.requests[4].source).toBe('等候');
    expect((await Promise.all(jobs)).every(job => job.ok)).toBe(true);
  });
  it('缓存按键和图片的双字节长度限制到 8 MiB', async () => {
    const big = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text>' + 'a'.repeat(1450000) + '</text></svg>';
    for (let i = 0; i < 3; i++) {
      const job = renderMermaid('大图' + i, options);
      instances[0].reply(big);
      expect((await job).ok).toBe(true);
    }
    const oldest = renderMermaid('大图0', options);
    expect(instances[0].requests).toHaveLength(4);
    instances[0].reply();
    await oldest;
  });
  it('缓存只保留最近访问的 64 张', async () => {
    for (let i = 0; i < 65; i++) {
      if (i === 64) await renderMermaid('缓存0', options);
      const job = renderMermaid('缓存' + i, options);
      instances[0].reply();
      await job;
    }
    await renderMermaid('缓存0', options);
    const first = renderMermaid('缓存1', options);
    expect(instances[0].requests).toHaveLength(66);
    instances[0].reply();
    await first;
  });
});
