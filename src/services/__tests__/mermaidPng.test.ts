// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { diagramPng } from '../mermaidPng';

function frame(width = 180, height = 90) {
  return { width, height, diagramType: 'pie', svg: `<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="-2 0 ${width} ${height}"><text>中文</text></svg>` };
}
let loads: ('ok' | 'error' | 'pending')[];
let sources: string[];
let image: FakeImage;
class FakeImage {
  naturalWidth = 360;
  naturalHeight = 180;
  onload: () => void;
  onerror: () => void;
  removeAttribute = vi.fn();
  constructor() { image = this; }
  set src(value: string) {
    sources.push(value);
    const mode = loads.shift();
    if (mode === 'error') this.onerror();
    if (mode === 'ok') this.onload();
  }
}
const ctx = { fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() };
let canvas: HTMLCanvasElement;
let encode: (cb: BlobCallback) => void;
const create = vi.fn(() => 'blob:test');
const revoke = vi.fn();
function png(width: number, height: number) {
  const bytes = new Uint8Array(24);
  const header = new DataView(bytes.buffer);
  [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, width, height].forEach((n, i) => header.setUint32(i * 4, n));
  return new Blob([bytes], { type: 'image/png' });
}
beforeEach(() => {
  loads = ['ok']; sources = []; canvas = undefined;
  vi.stubGlobal('Image', FakeImage);
  vi.stubGlobal('URL', class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    canvas = this;
    return ctx as unknown as CanvasRenderingContext2D;
  });
  encode = cb => cb(png(canvas.width, canvas.height));
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => encode(cb));
});
afterEach(() => {
  if (create.mock.calls.length) {
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:test');
    expect(image.removeAttribute).toHaveBeenCalledWith('src');
    expect(image.onload).toBeNull(); expect(image.onerror).toBeNull();
  }
  if (canvas) { expect(canvas.width).toBe(0); expect(canvas.height).toBe(0); }
  vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});
it.each([
  ['platform', 180, 90, 360, 180], ['word', 180, 90, 360, 180],
  ['platform', 2160, 1080, 2160, 1080], ['platform', 100, 4096, 100, 4096],
  ['word', 1202, 600, 1202, 600], ['word', 400, 1800, 400, 1800],
] as const)('%s 对 %i × %i 先铺白底再按比例绘制', async (target, w, h, width, height) => {
  const result = await diagramPng(frame(w, h), target);
  expect(result).toMatchObject({ width, height });
  expect(result.bytes[0]).toBe(137);
  expect(ctx.fillStyle).toBe('#FFFFFF');
  expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, width, height);
  expect(ctx.fillRect).toHaveBeenCalledBefore(ctx.drawImage);
  expect(ctx.drawImage).toHaveBeenCalledWith(image, 0, 0, width, height);
  expect(sources).toEqual(['blob:test']);
});
it('像素总数限制优先于两倍缩放', async () => {
  const { width, height } = await diagramPng(frame(1080, 2048), 'platform');
  expect(width * height).toBeLessThanOrEqual(8000000);
  expect(width * height).toBeGreaterThan(7990000);
});
it('解码失败仅重试一次，中文和坐标保留', async () => {
  loads = ['error', 'ok'];
  await diagramPng(frame(), 'platform');
  expect(sources).toHaveLength(2);
  const data = decodeURIComponent(sources[1]);
  expect(data).toContain('中文'); expect(data).toContain('width="360"');
  expect(data).toContain('viewBox="-2 0 180 90"');
});
it('两次解码都失败', async () => {
  loads = ['error', 'error'];
  await expect(diagramPng(frame(), 'word')).rejects.toThrow();
  expect(sources).toHaveLength(2);
});
it('拒绝无效尺寸和坐标', async () => {
  for (const item of [frame(0), frame(NaN), frame(1, 32768), { ...frame(), svg: '<svg/>' }]) {
    await expect(diagramPng(item, 'word')).rejects.toThrow();
  }
  expect(create).not.toHaveBeenCalled();
});
it('拒绝无画布', async () => {
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
  await expect(diagramPng(frame(), 'word')).rejects.toThrow();
});
it.each(['空文件', '超限', '格式错', '尺寸错', '不可读'])('编码失败时释放资源 %s', async kind => {
  encode = cb => {
    if (kind === '不可读') throw new Error();
    if (kind === '空文件') cb(null);
    if (kind === '超限') cb(new Blob([new Uint8Array(4 * 1024 * 1024 + 1)]));
    if (kind === '格式错') cb(new Blob(['bad']));
    if (kind === '尺寸错') cb(png(100, 200));
  };
  await expect(diagramPng(frame(), 'word')).rejects.toThrow();
});
it.each(['加载', '编码'])('%s 超时后清理计时器和资源', async phase => {
  vi.useFakeTimers();
  if (phase === '加载') loads = ['pending'];
  else encode = () => {};
  const assertion = expect(diagramPng(frame(), 'word')).rejects.toThrow('超时');
  await vi.advanceTimersByTimeAsync(5000);
  await assertion;
  expect(vi.getTimerCount()).toBe(0);
});
it.each(['开始前', '加载', '编码'])('%s 中止后不继续写入', async phase => {
  const control = new AbortController();
  if (phase === '开始前') control.abort();
  if (phase === '加载') loads = ['pending'];
  if (phase === '编码') encode = () => {};
  const result = diagramPng(frame(), 'platform', control.signal);
  await Promise.resolve(); control.abort();
  await expect(result).rejects.toThrow('取消');
  if (phase !== '编码') expect(ctx.drawImage).not.toHaveBeenCalled();
});
