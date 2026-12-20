// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { sanitizeMermaidSvg } from '../mermaidSvg';
import { loadEngine, renderDiagram } from '../mermaid.worker';
import { checkDiagramDate, diagramContrast, paperDiagramTheme, readDiagramTheme, scheduleDiagramThemeRead, subscribeDiagramTheme } from '../mermaidTheme';

const root = document.documentElement;
const engine = loadEngine();
const sources = [
  'flowchart LR\n A[开始] -->|确认| B[结束]', 'sequenceDiagram\n 甲->>乙: 提交\n Note over 甲: 等待',
  'stateDiagram-v2\n [*] --> 草稿\n 草稿 --> 发布: 确认', 'classDiagram\n 用户 <|-- 管理员',
  'erDiagram\n 用户 ||--o{ 订单 : 拥有', 'gantt\n title 计划\n section 设计\n 调研 :a1, 2026-06-01, 3d',
  'mindmap\n  root((主题))\n    分支一\n    分支二',
  'gitGraph\n commit id:"初始化"\n branch "功能"\n commit id:"开发"\n checkout main\n merge "功能"',
  'pie title 时间\n "工作" : 2\n "休息" : 1',
  `sequenceDiagram
 autonumber
 A->>B: 发送
 activate B
 Note over A,B: 等待
 loop 重试
 alt 成功
 B-->>A: 回执
 else 失败
 B-->>A: 重试
 end
 end
 deactivate B`,
  'sequenceDiagram\n A->>+B: 发送\n B-->>-A: 回执',
  'erDiagram\n USER {\n int id PK\n string name\n }\n USER ||--o{ ORDER : owns',
  `gantt
 title 计划
 excludes weekends
 section 设计
 调研 :done, a1, 2026-06-01, 3d
 制作 :active, a2, after a1, 5d
 section 发布
 完成 :crit, a3, after a2, 2d
 上线 :milestone, after a3, 0d
 section 维护
 跟进 :crit, active, after a3, 1d`,
  'flowchart LR\n subgraph 分组\n A-->B\n end\n B-.->C\n linkStyle 0 stroke:#4477AA,stroke-width:2px',
  'stateDiagram-v2\n [*] --> 工作\n state 工作 {\n [*] --> 初稿\n 初稿 --> 完成\n }',
  'classDiagram\n User <|-- Admin\n User : +String name\n Admin : +save() int\n Admin --> User : 管理',
  'gitGraph\n commit\n branch dev\n commit tag:"原型"\n checkout main\n commit\n merge dev',
  'mindmap\n  root((主题))\n    一级\n      二级\n        三级\n    其他',
  'pie showData title 时间\n "工作" : 4\n "休息" : 2\n "其他" : 1',
];
afterEach(() => {
  root.removeAttribute('style'); root.removeAttribute('data-skin');
  vi.restoreAllMocks(); vi.useRealTimers();
});
it.each([
  ['porcelain', '#FCFEFF'], ['paper', '#FFF4DB'], ['editorial', '#F5F6EC'], ['midnight', '#182740'],
  ['obsidian', '#1C1E1B'], ['dusk', '#201C18'], ['print', '#FFFFFF'],
])('%s 九种图原始颜色全兼容，编号完整且文字可读', async (skin, bg) => {
  root.dataset.skin = skin;
  const theme = skin === 'print' ? paperDiagramTheme() : readDiagramTheme();
  const v = theme.variables as Record<string, string>;
  expect(v.background).toBe(bg);
  for (let i = 0; i < 12; i++) {
    expect(v[`pie${i + 1}`]).toMatch(/^#[0-9A-F]{6}$/);
    expect(diagramContrast(v[`pie${i + 1}`], v.pieSectionTextColor)).toBeGreaterThanOrEqual(4.5);
    expect(v[`cScaleLabel${i}`]).toBe(v[`cScaleInv${i}`]);
    expect(diagramContrast(v[`cScale${i}`], v[`cScaleLabel${i}`])).toBeGreaterThanOrEqual(4.5);
    if (i < 8) {
      expect(diagramContrast(v[`git${i}`], bg)).toBeGreaterThanOrEqual(3);
      expect(v[`gitBranchLabel${i}`]).toBe(v[`gitInv${i}`]);
      expect(diagramContrast(v[`git${i}`], v[`gitInv${i}`])).toBeGreaterThanOrEqual(4.5);
    }
  }
  for (const key of ['pie0', 'pie13', 'git8', 'cScale12']) expect(v[key]).toBeUndefined();
  for (const [fill, label] of [['signalColor', 'sequenceNumberColor'], ['rowOdd', 'erRowOddTextColor'],
    ['rowEven', 'erRowEvenTextColor'], ['activeTaskBkgColor', 'taskTextDarkColor'],
    ['compositeTitleBackground', 'compositeTitleColor'], ['altBackground', 'stateLabelColor'],
    ['doneTaskBkgColor', 'taskTextDarkColor'], ['critBkgColor', 'critTextColor']]) {
    expect(diagramContrast(v[fill], v[label]), label).toBeGreaterThanOrEqual(4.5);
  }
  for (const source of sources) {
    const result = await renderDiagram(await engine, source, theme, Date.now());
    expect(result, source).toMatchObject({ ok: true });
    if (result.ok) {
      const { svg, width, height } = result.frame;
      expect(svg, source).toContain('data-mermaid-version="13.0.0"');
      expect(svg, source).not.toMatch(/color-mix\s*\(|color\(\s*from\s/i);
      const clean = sanitizeMermaidSvg(svg, width, height);
      expect(clean, source).toContain('<svg');
      if (source.startsWith('pie showData')) {
        const doc = new DOMParser().parseFromString(clean, 'image/svg+xml');
        const slices = [...doc.querySelectorAll('path')];
        const labels = [...doc.querySelectorAll('text')].filter(node => node.textContent.endsWith('%'));
        expect(slices).toHaveLength(3);
        expect(labels.map(node => node.textContent)).toEqual(['57%', '29%', '14%']);
        slices.forEach((slice, i) => {
          const opacity = Number(slice.getAttribute('opacity') ?? 1);
          const fill = slice.getAttribute('fill');
          const ink = labels[i].getAttribute('fill');
          expect(fill).toBe(v[`pie${i + 1}`]);
          expect(ink).toBe(v.pieSectionTextColor);
          const blended = '#' + [1, 3, 5].map(start => {
            const channel = (hex: string) => parseInt(hex.slice(start, start + 2), 16);
            return Math.round(channel(fill) * opacity + channel(bg) * (1 - opacity)).toString(16).padStart(2, '0');
          }).join('');
          expect(diagramContrast(blended, ink)).toBeGreaterThanOrEqual(4.5);
          expect(opacity).toBe(1);
        });
      }
    }
  }
});
it('单改底色自动换明暗，冲突的节点和文字保持可读', () => {
  root.style.setProperty('--ui-bg', '#111');
  expect(readDiagramTheme().variables).toMatchObject({ darkMode: true, cScale0: '#7DCFFF' });
  for (const token of ['text', 'heading', 'accent', 'border2', 'muted']) root.style.setProperty('--ui-' + token, '#111');
  root.style.setProperty('--ui-card', '#FAFAFA');
  const v = readDiagramTheme().variables as Record<string, string>;
  for (const bg of [v.background, v.primaryColor, v.secondaryColor, v.tertiaryColor]) expect(diagramContrast(v.textColor, bg)).toBeGreaterThanOrEqual(4.5);
  expect(diagramContrast(v.titleColor, v.background)).toBeGreaterThanOrEqual(4.5);
  for (const line of [v.lineColor, v.nodeBorder]) expect(diagramContrast(line, v.background)).toBeGreaterThanOrEqual(3);
  expect(paperDiagramTheme().variables.background).toBe('#FFFFFF');
});
it('合成半透明颜色，移除取色元素', () => {
  const ctx = { fillStyle: '', fillRect: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray([128, 128, 128, 255]) }) };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  root.style.setProperty('--ui-accent', 'rgba(0,0,0,0.5)');
  expect(readDiagramTheme().variables.cScale0).toBe('#808080');
  expect(ctx.fillRect).toHaveBeenCalledTimes(2);
  expect(document.body.children).toHaveLength(0);
});
it('悬停撤回不通知，最后一次变化满 100 毫秒才通知，跨日另发一次', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 0, 1, 23, 59, 59));
  const fn = vi.fn();
  const stop = subscribeDiagramTheme(fn);
  try {
    root.dataset.skin = 'paper'; scheduleDiagramThemeRead();
    root.dataset.skin = 'porcelain'; scheduleDiagramThemeRead();
    vi.advanceTimersByTime(100);
    root.dataset.skin = 'dusk'; scheduleDiagramThemeRead();
    vi.advanceTimersByTime(99); scheduleDiagramThemeRead(); vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(fn).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(701); checkDiagramDate(); expect(fn).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date(2026, 0, 6)); document.dispatchEvent(new Event('visibilitychange'));
    expect(fn).toHaveBeenCalledTimes(3);
  } finally { stop(); }
  scheduleDiagramThemeRead(); expect(vi.getTimerCount()).toBe(0);
});
