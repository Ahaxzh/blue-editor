const ns = 'http://www.w3.org/2000/svg';
const xml = 'http://www.w3.org/XML/1998/namespace';
const elements = new Set('g path rect circle ellipse line polyline polygon text tspan title desc a'.split(' '));
const lengths = new Set('width height x y x1 y1 x2 y2 cx cy r rx ry dx dy stroke-width stroke-miterlimit stroke-dashoffset font-size letter-spacing textLength'.split(' '));
const choices = new Map(Object.entries({
  'fill-rule': 'nonzero evenodd', 'stroke-linecap': 'round butt square', 'stroke-linejoin': 'miter round bevel arcs miter-clip',
  'font-style': 'normal italic oblique', 'font-weight': 'normal bold lighter bolder 100 200 300 400 500 600 700 800 900',
  'text-anchor': 'start middle end', 'text-decoration': 'none underline line-through overline',
  'dominant-baseline': 'auto middle central hanging alphabetic mathematical ideographic text-before-edge text-after-edge',
  'alignment-baseline': 'auto baseline middle central hanging alphabetic mathematical ideographic text-before-edge text-after-edge',
  'baseline-shift': 'baseline sub super', lengthAdjust: 'spacing spacingAndGlyphs',
  'vector-effect': 'none non-scaling-stroke', 'shape-rendering': 'auto optimizeSpeed crispEdges geometricPrecision',
}));
const names = new Map(Object.entries({
  flowchart: '流程图', sequence: '时序图', stateDiagram: '状态图', classDiagram: '类图', er: '实体关系图',
  gantt: '甘特图', mindmap: '思维导图', gitGraph: '分支图', pie: '饼图',
}));
const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const localName = /^--_[\w-]+$/;
function reject(): never { throw new Error('图表内容无法显示'); }
function numeric(value: string) { return decimal.test(value) && Number.isFinite(Number(value)); }
function lengthValue(value: string) { return numeric(value.replace(/(?:px|em|pt|%)$/, '')); }
function positive(value: number) { return Number.isFinite(value) && value > 0; }
function allowed(name: string, value: string): boolean {
  if (lengths.has(name)) return lengthValue(value);
  if (choices.has(name)) return choices.get(name).split(' ').includes(value);
  switch (name) {
    case 'fill': case 'stroke':
      return /^(?:#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})|none|transparent|white|black|red|green|blue|gray|grey|orange|yellow|purple|pink|rgba?\([\d.,% /]+\))$/i.test(value);
    case 'opacity': case 'fill-opacity': case 'stroke-opacity': return numeric(value) && +value >= 0 && +value <= 1;
    case 'd': return /^[mM][MmZzLlHhVvCcSsQqTtAa\deE.,+\s-]*$/.test(value);
    case 'points': return value.split(/[\s,]+/).every(numeric);
    case 'stroke-dasharray': return value === 'none' || value.split(/[\s,]+/).every(lengthValue);
    case 'transform': return /^(?:(?:translate|rotate|scale|skewX|skewY|matrix)\([\d.eE,+\s-]+\)[\s,]*)+$/.test(value);
    case 'font-family': return /^[\w ,"'-]+$/.test(value);
    case 'paint-order': return /^(?:normal|(?:fill|stroke|markers)(?: (?:fill|stroke|markers)){0,2})$/.test(value);
    default: return false;
  }
}
function checkValue(value: string) {
  const compact = value.replace(/[\s\x00-\x1f\x7f-\x9f]/g, '');
  if (/(?:javascript|vbscript|data):|(?:url|expression|color-mix)\(|color\(from|@import|\\|\/\*/i.test(compact)) reject();
}

// 仅接受整项引用，按最外层逗号切分，保留字体列表和嵌套回退值。
function resolve(value: string, vars: Map<string, string>, depth = 0): string {
  if (depth > 16) reject();
  if (!value.startsWith('var(')) {
    if (/var\s*\(/i.test(value)) reject();
    return value;
  }
  if (!value.endsWith(')') || value.length > 4096) reject();
  let level = 0, comma = -1;
  for (let i = 4; i < value.length - 1; i++) {
    if (value[i] === '(') level++;
    if (value[i] === ')' && --level < 0) reject();
    if (value[i] === ',' && !level && comma < 0) comma = i;
  }
  if (level) reject();
  const name = value.slice(4, comma < 0 ? -1 : comma).trim();
  const next = localName.test(name) ? vars.get(name)
    : /^--mermaid-[\w-]+$/.test(name) && comma >= 0 ? value.slice(comma + 1, -1).trim() : undefined;
  if (!next) reject();
  return resolve(next, vars, depth + 1);
}

export function cleanDiagram(raw: string, width: number, height: number) {
  const max = 2 * 1024 * 1024;
  if (raw.length > max || new TextEncoder().encode(raw).length > max || /<!(?:DOCTYPE|ENTITY)|<\?/i.test(raw)) reject();
  const doc = new DOMParser().parseFromString(raw, 'image/svg+xml');
  const root = doc.documentElement;
  if (doc.childElementCount !== 1 || root.localName !== 'svg' || root.namespaceURI !== ns || doc.querySelector('parsererror')) reject();
  const viewBox = root.getAttribute('viewBox')?.trim().split(/[\s,]+/);
  if (viewBox?.length !== 4 || !viewBox.every(numeric)) reject();
  const w = +viewBox[2], h = +viewBox[3];
  if (!positive(w) || !positive(h)) reject();
  if (width > 32768 || height > 32768) reject();
  if (!positive(width) || !positive(height)) { width = w; height = h; }
  if (Math.max(w, h) > 32768) reject();
  const vars = new Map<string, string>();
  let count = 0, expanded = 0;
  function rebuild(node: Element, depth: number): Element | DocumentFragment {
    const tag = node.localName;
    if (++count > 12000 || depth > 64 || node.namespaceURI !== ns || (depth > 1 && !elements.has(tag))) reject();
    const copy = doc.createElementNS(ns, tag);
    const attrs = new Map<string, string>();
    for (const attr of node.attributes) {
      const key = attr.localName;
      const value = attr.value.trim();
      if (/^on/i.test(key) || /^xml:base$/i.test(attr.name) || /^(src|srcset|action|poster|background)$/i.test(key)) reject();
      if (key === 'href') {
        checkValue(value);
        if (tag !== 'a') reject();
        continue;
      }
      if (attr.namespaceURI === xml && key === 'space' && /^(preserve|default)$/.test(value)) copy.setAttributeNS(xml, 'xml:space', value);
      if (attr.namespaceURI || /^(?:id$|class$|name$|data-|aria-|role$|target$)/.test(key)) continue;
      checkValue(value);
      if (key === 'style' || key === 'viewBox' || key === 'preserveAspectRatio') continue;
      if (lengths.has(key) || choices.has(key) || /^(?:d|points|transform|fill|stroke|stroke-dasharray|(?:fill-|stroke-)?opacity|font-family|paint-order)$/.test(key)) attrs.set(key, value);
    }
    for (const part of (node.getAttribute('style') ?? '').split(';')) {
      if (!part.trim()) continue;
      const split = part.indexOf(':');
      if (split < 1) reject();
      const key = part.slice(0, split).trim(), value = part.slice(split + 1).trim();
      if (node === root && key === 'max-width' && lengthValue(value)) continue;
      if (node === root && localName.test(key)) {
        if (value.length > 4096 || vars.size >= 256) reject();
        vars.set(key, value);
      } else attrs.set(key, value);
    }
    if (node === root) for (const v of vars.values()) resolve(v, vars);
    for (const [key, v] of attrs) {
      const value = resolve(v, vars);
      expanded += value.length;
      if (expanded > max || !allowed(key, value)) reject();
      copy.setAttribute(key, key === 'font-family' ? 'Arial, "PingFang SC", "Microsoft YaHei", sans-serif' : value);
    }
    const output = tag === 'a' ? doc.createDocumentFragment() : copy;
    for (const child of node.childNodes) {
      if (child.nodeType === 3) output.append(doc.createTextNode(child.textContent));
      else if (child.nodeType === 1 && tag !== 'title' && tag !== 'desc') output.append(rebuild(child as Element, depth + 1));
      else if (child.nodeType !== 8) reject();
    }
    return output;
  }
  const clean = rebuild(root, 1) as Element;
  clean.setAttribute('viewBox', viewBox.join(' '));
  clean.setAttribute('width', String(width));
  clean.setAttribute('height', String(height));
  clean.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  clean.setAttribute('role', 'img');
  const title = clean.querySelector('title')?.textContent?.trim();
  clean.setAttribute('aria-label', title || names.get(root.getAttribute('aria-roledescription')) || '图表');
  const svg = new XMLSerializer().serializeToString(clean);
  if (new TextEncoder().encode(svg).length > max) reject();
  return { svg, width, height };
}

export function sanitizeMermaidSvg(raw: string, width: number, height: number): string {
  return cleanDiagram(raw, width, height).svg;
}
