import { afterEach, expect, it, vi } from 'vitest';
import { fileUrlToPath, resolveImageDisplaySrc, resolveLocalFilePath } from '../bridge';

const share = '\\\\server\\share';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['file://server/share/p.png', share + '\\p.png'],
  ['file:///Z:/a.png', 'Z:\\a.png'], ['file:///a/b.png', '/a/b.png'],
  ['file:///C:/bad%.png', ''], ['file:///a%20b%23.png?q#s', '/a b#.png'],
])('转换文件地址 %s', (src, expected) => {
  expect(fileUrlToPath(src)).toBe(expected);
  expect(resolveLocalFilePath(src, null)).toBe(expected || null);
  expect(resolveImageDisplaySrc(src, null)).toBe(expected);
});

it.each([
  ['Z:\\foo.md', './p.png', 'Z:\\p.png'],
  ['Z:\\foo.md', '../p.png', 'Z:\\p.png'],
  ['Z:\\foo.md', '图%20片%23.png#x', 'Z:\\图 片#.png'],
  ['Z:\\foo.md', 'C:/a%20b.png', 'C:\\a%20b.png'],
  [share + '\\dir\\foo.md', './p.png', share + '\\dir\\p.png'],
  [share + '\\dir\\foo.md', '../p.png', share + '\\p.png'],
  [share + '\\dir\\foo.md', '中文%25.png', share + '\\dir\\中文%.png'],
  [share + '\\dir\\foo.md', '/tmp/a.png', '/tmp/a.png'],
  ['/Users/a/foo.md', './p.png', '/Users/a/p.png'],
  ['/Users/a/foo.md', '../p.png', '/Users/p.png'],
  ['/Users/a/foo.md', '%E4%B8%AD%E6%96%87%20+.png?v=2', '/Users/a/中文 +.png'],
  ['/Users/a/foo.md', share + '\\p.png', share + '\\p.png'],
  ['/Users/a/foo.md', 'file://server/share/p.png', share + '\\p.png'],
])('预览和导出从 %s 读取同一张图片 %s', (doc, src, expected) => {
  expect(resolveLocalFilePath(src, doc)).toBe(expected);
  expect(resolveImageDisplaySrc(src, doc)).toBe(expected);
  const convertFileSrc = vi.fn((path: string) => `asset:${path}`);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { convertFileSrc } });
  expect(resolveImageDisplaySrc(src, doc)).toBe(`asset:${expected}`);
  expect(convertFileSrc).toHaveBeenCalledOnce();
});

it.each(['http://a/p.png', 'https://a/p.png', 'asset:p', 'data:image/png;base64,AA', 'blob:p'])(
  '外部地址 %s 不当作本地文件读取', (src) => {
    expect(resolveImageDisplaySrc(src, '/foo.md')).toBe(src);
    expect(resolveLocalFilePath(src, '/foo.md')).toBeNull();
  },
);
