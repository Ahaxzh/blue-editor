import type { RenderReply, RenderRequest } from './mermaid.worker';
import { cleanDiagram } from './mermaidSvg';

export type DiagramTheme = Readonly<{ key: string; variables: Readonly<Record<string, string | number | boolean>> }>;
export type RenderOptions = {
  theme: DiagramTheme;
  priority: 'editing' | 'visible' | 'export' | 'nearby';
  signal?: AbortSignal;
  now?: number;
};
export type DiagramFrame = Readonly<{ svg: string; width: number; height: number; diagramType: string }>;
export type DiagramFailure = 'empty' | 'unknown' | 'unsupported' | 'syntax' | 'semantic' | 'config' | 'limit'
  | 'timeout' | 'unsafe' | 'unavailable' | 'cancelled';
export type DiagramResult = { ok: true; frame: DiagramFrame }
  | { ok: false; reason: DiagramFailure; message: string; line?: number; column?: number };

export function isMermaidLanguage(value: unknown): boolean {
  return typeof value === 'string' && value.toLowerCase() === 'mermaid';
}

export function mountMermaid(frame: DiagramFrame, target: Element): void {
  const root = new DOMParser().parseFromString(frame.svg, 'image/svg+xml').documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('图表无法显示');
  target.replaceChildren(target.ownerDocument.importNode(root, true));
}

const messages = {
  cancelled: '', empty: '在第一行写上图表类型，例如 flowchart LR', config: '请去掉图表开头的配置，保留绘图内容',
  limit: '图表太大了，请拆成几张小图', timeout: '绘制时间过长，请简化图表',
  unsafe: '这张图包含无法显示的内容，已保留源码', unavailable: '图表暂时打不开，请重试',
};
function failure(reason: keyof typeof messages): DiagramResult {
  return { ok: false, reason, message: messages[reason] };
}

const cache = new Map<string, DiagramFrame>();
let cacheBytes = 0;
function remember(key: string, frame: DiagramFrame) {
  cache.set(key, frame);
  cacheBytes += (key.length + frame.svg.length) * 2;
  while (cache.size > 64 || cacheBytes > 8 * 1024 * 1024) {
    const [old, value] = cache.entries().next().value;
    cacheBytes -= (old.length + value.svg.length) * 2;
    cache.delete(old);
  }
}

const rank = { editing: 0, visible: 1, export: 2, nearby: 3 };
type Job = {
  key: string; source: string; theme: DiagramTheme; now: number; jobId: number;
  clients: Map<(result: DiagramResult) => void, number>;
  exportTime?: number;
};
const queue: Job[] = [];
// 前台和导出等候空位，只有获准入队时才创建绘图任务。
const waiting = new Set<(stopped: boolean) => void>();
function admitNext() {
  while (queue.length < 64 && waiting.size) waiting.values().next().value(false);
}
function waitForSlot(source: string, options: RenderOptions): Promise<DiagramResult> {
  return new Promise(resolve => {
    const abort = () => {
      waiting.delete(resume);
      resolve(failure('cancelled'));
    };
    function resume(stopped: boolean) {
      waiting.delete(resume);
      options.signal?.removeEventListener('abort', abort);
      resolve(stopped ? failure('unavailable') : renderMermaid(source, options));
    }
    waiting.add(resume);
    options.signal?.addEventListener('abort', abort, { once: true });
  });
}
let current: Job;
let worker: Worker;
let timer: ReturnType<typeof setTimeout>;
let ready = false;
let epoch = 0;
let serial = 0;
let foreground = 0;
let failures = 0;
let pausedExport: number;

function priority(job: Job) {
  let best = rank.nearby;
  for (const value of job.clients.values()) best = Math.min(best, value);
  return best;
}
function settle(job: Job, result: DiagramResult) {
  for (const done of job.clients.keys()) done(result);
  job.clients.clear();
}
function release() {
  clearTimeout(timer);
  worker?.terminate();
  worker = undefined;
  ready = false;
}
function finish(result: DiagramResult) {
  clearTimeout(timer);
  const job = current;
  current = undefined;
  if (result.ok === false && (result.reason === 'timeout' || result.reason === 'unavailable')) {
    release();
    if (++failures >= 2) {
      // 导出逐张提交，固定的操作时间也能识别尚未入队的同批图。
      pausedExport = job.exportTime;
      for (const pending of queue.splice(0)) {
        pausedExport = pending.exportTime ?? pausedExport;
        settle(pending, failure('unavailable'));
      }
      for (const resume of waiting) resume(true);
      failures = 0;
    }
  } else {
    failures = 0;
    if (result.ok && job.clients.size) {
      try {
        const { svg, width, height, diagramType } = result.frame;
        const frame = Object.freeze({ ...cleanDiagram(svg, width, height), diagramType });
        remember(job.key, frame);
        result = { ok: true, frame };
      } catch { result = failure('unsafe'); }
    }
  }
  settle(job, result);
  dispatch();
}
function deadline() {
  clearTimeout(timer);
  timer = setTimeout(() => finish(failure('timeout')), ready ? 2000 : 5000);
}
function startWorker() {
  epoch++;
  const instance = new Worker(new URL('./mermaid.worker.ts', import.meta.url), { type: 'module' });
  worker = instance;
  instance.onmessage = ({ data }: MessageEvent<RenderReply>) => {
    if (instance !== worker || !current || data.epoch !== epoch) return;
    if (data.kind === 'ready' && !ready) {
      ready = true;
      deadline();
    } else if (data.kind === 'result' && data.jobId === current.jobId) finish(data.result);
  };
  instance.onerror = instance.onmessageerror = () => {
    if (instance !== worker) return;
    if (current) finish(failure('unavailable'));
    else release();
  };
}
function dispatch() {
  if (current) return;
  clearTimeout(timer);
  if (!queue.length) {
    foreground = 0;
    if (worker) timer = setTimeout(release, 60000);
    return;
  }
  queue.sort((a, b) => priority(a) - priority(b) || a.jobId - b.jobId);
  const due = foreground >= 4 ? queue.findIndex(job => priority(job) === rank.export) : -1;
  current = queue.splice(Math.max(0, due), 1)[0];
  admitNext();
  foreground = priority(current) <= rank.visible ? foreground + 1 : 0;
  try {
    if (!worker) startWorker();
    const { jobId, source, theme, now } = current;
    deadline();
    worker.postMessage({ kind: 'render', epoch, jobId, source, theme, now } satisfies RenderRequest);
  } catch {
    finish(typeof Worker === 'undefined'
      ? { ok: false, reason: 'unavailable', message: '当前系统暂时无法显示图表' } : failure('unavailable'));
  }
}

export async function renderMermaid(source: string, options: RenderOptions): Promise<DiagramResult> {
  const { signal, theme } = options;
  if (signal?.aborted) return failure('cancelled');
  if (source.length > 50000) return failure('limit');
  source = source.replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  if (lines.length > 1000) return failure('limit');
  if (!source.trim()) return failure('empty');
  if (source.includes('%%{') || lines.find(line => line.trim() && !line.trimStart().startsWith('%%'))?.trim() === '---') {
    return failure('config');
  }
  const instant = options.now ?? Date.now();
  const date = new Date(instant);
  const offset = date.getTimezoneOffset();
  const now = date.setHours(0, 0, 0, 0);
  const key = JSON.stringify(['13.0.0', 1, source, theme.key, now, offset]);
  const frame = cache.get(key);
  if (frame) {
    cache.delete(key);
    cache.set(key, frame);
    return { ok: true, frame };
  }
  const exportTime = options.priority === 'export' ? options.now : undefined;
  if (exportTime !== undefined && pausedExport === exportTime) return failure('unavailable');
  let job = current?.key === key ? current : queue.find(item => item.key === key);
  if (!job) {
    if (queue.length >= 64) {
      if (options.priority === 'nearby') return failure('cancelled');
      const last = [...queue].reverse().find(item => priority(item) === rank.nearby);
      if (!last) return waitForSlot(source, { ...options, now: instant });
      queue.splice(queue.indexOf(last), 1);
      settle(last, failure('cancelled'));
    }
    job = { key, source, theme, now, jobId: ++serial, clients: new Map() };
    queue.push(job);
  }
  if (exportTime !== undefined) job.exportTime = exportTime;
  return new Promise(resolve => {
    function done(result: DiagramResult) {
      signal?.removeEventListener('abort', abort);
      resolve(result);
    }
    function abort() {
      job.clients.delete(done);
      if (!job.clients.size && job !== current) {
        queue.splice(queue.indexOf(job), 1);
        admitNext();
      }
      done(failure('cancelled'));
    }
    job.clients.set(done, rank[options.priority]);
    signal?.addEventListener('abort', abort, { once: true });
    dispatch();
  });
}
