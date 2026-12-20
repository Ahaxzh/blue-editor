// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { loadEngine, renderDiagram } from '../mermaid.worker';
import { paperDiagramTheme } from '../mermaidTheme';
import { sanitizeMermaidSvg } from '../mermaidSvg';

const engine = loadEngine();
const wrap = (body: string, attrs = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 -2 300 45" width="100%" ${attrs}>${body}</svg>`;
const clean = (raw: string) => sanitizeMermaidSvg(raw, 0, NaN);
it.each([
  'flowchart LR\n A[开始] -->|允许| B[结束]\n click A "https://example.org"',
  'sequenceDiagram\n 甲->>乙: 提交\n 乙-->>甲: 收到', 'stateDiagram-v2\n [*] --> 草稿\n 草稿 --> 发布: 确认',
  'classDiagram\n 用户 <|-- 管理员', 'erDiagram\n 用户 ||--o{ 订单 : 拥有',
  'gantt\n title 计划\n section 设计\n 调研 :a1, 2026-06-01, 3d', 'mindmap\n  root((主题))\n    分支一\n    分支二',
  'gitGraph\n commit id:"初始化"\n branch "功能"\n commit id:"开发"\n checkout main\n merge "功能"',
  'pie title 时间\n "工作" : 2\n "休息" : 1',
])('真实图可独立显示 %s', async source => {
  const result = await renderDiagram(await engine, source, paperDiagramTheme(), Date.now());
  expect(result).toMatchObject({ ok: true });
  if (!result.ok) return;
  const { svg, width, height } = result.frame;
  const output = sanitizeMermaidSvg(svg, width, height);
  expect(output).not.toMatch(/var\(|color-mix|color\(from|\s(?:id|class|style|href|data-\S+)=/i);
  const root = new DOMParser().parseFromString(output, 'text/html').querySelector('svg');
  expect(root.getAttribute('aria-label')).toMatch(/[\u4e00-\u9fff]/);
  expect(root.getAttribute('role')).toBe('img');
  expect(root.getAttribute('width')).toBe(String(width));
  expect(root.textContent).toMatch(/[\u4e00-\u9fff]/);
  expect(root.querySelector('script,style,a,image,use,foreignObject,[onload],[href],[id]')).toBeNull();
  if (source.startsWith('flowchart')) expect(output).toContain('fill="#EAF0F9"');
});
it('保留标题、转义文字、局部变量回退及原坐标', () => {
  const out = clean(wrap('<title>中文标题</title><a href="https://example.com"><text id="A" style="fill:var(--_p)">&lt;script&gt; javascript: 数据</text></a>',
    'style="--_p:var(--mermaid-color,var(--_b));--_b:#123456"'));
  expect(out).toContain('aria-label="中文标题"');
  expect(out).toContain('width="300"'); expect(out).toContain('height="45"');
  expect(out).toContain('viewBox="-10 -2 300 45"');
  expect(out).toContain('<text fill="#123456">&lt;script&gt; javascript: 数据</text>');
  expect(out).not.toContain('href');
});
it.each([
  '<script>alert(1)</script>', '<img onerror="alert(1)"/>', '<iframe/>', '<foreignObject/>', '<object/>', '<embed/>',
  '<style/>', '<image/>', '<use/>', '<animate/>', '<set/>', '<svg/>', '<title><g/></title>', '<g xmlns="urn:evil"/>',
  '<g ONload="x"/>', '<g xmlns:p="urn:evil" p:onload="x"/>', '<g xml:base="https://example.com"/>',
  '<a href="java&#x09;script:alert(1)"/>', '<a href="data:text/html,test"/>', '<a href="vbscript:evil"/>',
  '<path fill="url(#id)"/>', '<path fill="color-mix(in srgb,red,blue)"/>', '<path fill="color(from red srgb r g b)"/>',
  '<g style="fill:u/**/rl(foo)"/>', '<g style="fill:u\\72l(foo)"/>', '<g style="@import test"/>',
  '<g style="position:fixed"/>', '<g fill="var(--_bad)"/>', '<g stroke="expression(x)"/>', '<g>',
])('拒绝危险或无效内容 %s', payload => expect(() => clean(wrap(payload))).toThrow());
it.each([
  '<g OnLoad="x"/>', '<path ONERROR="x"/>', '<a href="java\tscript:test"/>', '<a href="&#x6a;avascript:test"/>',
  ...['script', 'foreignObject', 'animate', 'set', 'use'].map(tag => `<other:${tag} xmlns:other="urn:other"/>`),
  '<g style="fill:u\\72 l(test)"/>', '<g style="@import &quot;test.css&quot;"/>', '<g style="fill:expression(test)"/>',
  `<g style="fill:${'var(--mermaid-color,'.repeat(17)}#123456${')'.repeat(17)}"/>`,
  '<?check value?>',
])('拒绝混淆属性、异域元素及非法样式 %s', body => expect(() => clean(wrap(body))).toThrow());
it.each([
  wrap('<path fill="var(--_x)"/>', 'style="--_x:var(--_x)"'),
  '<!DOCTYPE svg [<!ENTITY label "文字">]>' + wrap('<text>&label;</text>'),
  '<?xml-stylesheet href="test.css"?>' + wrap(''),
])('拒绝变量自环、实体声明和处理指令 %s', raw => expect(() => clean(raw)).toThrow());
it('拒绝声明、过深、过大、变量循环及非法尺寸', () => {
  for (const input of [
    '<!DOCTYPE svg>' + wrap(''), '<!ENTITY evil "text">' + wrap(''), '<?xml version="1.0"?>' + wrap(''),
    wrap('<g>'.repeat(64) + '</g>'.repeat(64)), wrap('<g/>'.repeat(12000)), wrap('中'.repeat(700000)),
    wrap('', 'style="--_x:var(--_y);--_y:var(--_x)"'), wrap('').replace('300', '32769'),
    wrap('').replace('300', '0'), wrap('').replace('300', 'NaN'), wrap('').replace('300', '1e400'),
  ]) expect(() => clean(input)).toThrow();
  expect(() => sanitizeMermaidSvg(wrap(''), 32769, 1)).toThrow();
});
