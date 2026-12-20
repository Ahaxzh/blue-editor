import type { DiagramTheme, DiagramResult } from './mermaid';

export type RenderRequest = {
  kind: 'render'; epoch: number; jobId: number; source: string; theme: DiagramTheme; now: number;
};
export type RenderReply = { kind: 'ready'; epoch: number }
  | { kind: 'result'; epoch: number; jobId: number; result: DiagramResult };

export async function loadEngine() {
  const { createMermaid } = await import('@mermaid-js/mermaid-base');
  const engine = createMermaid();
  engine.initialize({ startOnLoad: false, deterministic: true, securityLevel: 'strict' });
  await engine.registerPlugins([
    // 显式取插件对象，避免模块代理暴露同名 id 后被当成插件。
    { id: 'flowchart', loader: async () => (await import('@mermaid-js/diagram-flowchart')).flowchart },
    { id: 'sequence', loader: async () => (await import('@mermaid-js/diagram-sequence')).sequence },
    { id: 'state', loader: async () => (await import('@mermaid-js/diagram-state')).state },
    { id: 'class', loader: async () => (await import('@mermaid-js/diagram-class')).classDiagram },
    { id: 'er', loader: async () => (await import('@mermaid-js/diagram-er')).er },
    { id: 'gantt', loader: async () => (await import('@mermaid-js/diagram-gantt')).gantt },
    { id: 'mindmap', loader: async () => (await import('@mermaid-js/diagram-mindmap')).mindmap },
    { id: 'gitGraph', loader: async () => (await import('@mermaid-js/diagram-gitgraph')).gitGraph },
    { id: 'pie', loader: async () => (await import('@mermaid-js/diagram-pie')).pie },
  ]);
  return engine;
}

type Engine = Awaited<ReturnType<typeof loadEngine>>;
const unavailable = { ok: false, reason: 'unavailable', message: '图表暂时打不开，请重试' } as const;
const names = new Map([['sankey', '桑基图'], ['journey', '用户旅程图'], ['quadrantChart', '象限图'], ['timeline', '时间线']]);

function describeError(engine: Engine, source: string, error: unknown): DiagramResult {
  const e = error as { code?: string; shortMessage?: string; line?: number; column?: number };
  if (e?.code === 'LIMIT') return { ok: false, reason: 'limit', message: '图表太大了，请拆成几张小图' };
  if (e?.code === 'UNSUPPORTED_DIAGRAM') {
    let type: string;
    try { type = engine.detectType(source); } catch { type = ''; }
    if (!type) return { ok: false, reason: 'unknown', message: '在第一行写上图表类型，例如 flowchart LR' };
    return { ok: false, reason: 'unsupported', message: `这版还不支持${names.get(type) ?? '这种图'}，源码已保留` };
  }
  if (e?.code !== 'SYNTAX' && e?.code !== 'SEMANTIC') return unavailable;
  const line = Number.isSafeInteger(e.line) && e.line > 0 ? e.line : undefined;
  const column = line && Number.isSafeInteger(e.column) && e.column > 0 ? e.column : undefined;
  const location = line ? `第 ${line} 行` + (column ? `第 ${column} 列` : '') : '';
  const hint = e.shortMessage ?? '';
  const detail = /Unclosed node label.*`\[`/.test(hint) ? '方括号还没合上'
    : /invalid date/i.test(hint) ? '请检查日期'
    : /branch name/.test(hint) ? '中文分支名请加双引号，例如 branch "功能"' : '';
  const message = detail ? (location ? location + '，' : '') + detail : (location ? location + '附近的' : '') + '写法有误，请检查';
  return { ok: false, reason: e.code === 'SYNTAX' ? 'syntax' : 'semantic', message, line, column };
}

// 此处返回的绘图数据尚未净化，只交给主线程校验。
export async function renderDiagram(engine: Engine, source: string, theme: DiagramTheme, now: number, jobId = 1): Promise<DiagramResult> {
  try {
    const { svg, width, height, diagramType, warnings } = await engine.render(`blue-mm-${jobId}`, source, {
      now, config: { theme: 'base', themeVariables: theme.variables, securityLevel: 'strict' },
    });
    if (warnings.some(w => /^(THEME_UNAVAILABLE|CONFIG_|SECURITY_LEVEL)/.test(w.code))) return unavailable;
    if (svg.length > 2097152 || new TextEncoder().encode(svg).length > 2097152) {
      return { ok: false, reason: 'limit', message: '图表太大了，请拆成几张小图' };
    }
    return { ok: true, frame: { svg, width, height, diagramType } };
  } catch (error) {
    return describeError(engine, source, error);
  }
}

if (typeof self !== 'undefined' && typeof document === 'undefined' && 'importScripts' in self) {
  let loading: Promise<Engine>;
  self.onmessage = async ({ data }: MessageEvent<RenderRequest>) => {
    if (data.kind !== 'render') return;
    const { epoch, jobId, source, theme, now } = data;
    let result: DiagramResult;
    try {
      loading ??= loadEngine().then(engine => {
        self.postMessage({ kind: 'ready', epoch });
        return engine;
      });
      result = await renderDiagram(await loading, source, theme, now, jobId);
    } catch {
      loading = undefined;
      result = unavailable;
    }
    self.postMessage({ kind: 'result', epoch, jobId, result });
  };
}
