const slash = (p: string): string => p.replace(/\\/g, '/');

// 共享名也是根的一部分，不能被上一级目录移除。
function rootOf(p: string): string {
  return p.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+|\/)/i)?.[0] ?? '';
}

function trimEndSlash(p: string): string {
  const root = rootOf(slash(p));
  const trimmed = p.replace(/[\\/]+$/, '');
  return trimmed.length < root.length ? p.slice(0, root.length) : trimmed;
}

export function basename(p: string | null): string {
  if (!p) return '未命名.md';
  const path = trimEndSlash(p);
  return slash(path).split('/').pop() || path;
}

export function dirname(p: string): string {
  const path = trimEndSlash(p);
  const normalized = slash(path);
  const last = normalized.lastIndexOf('/');
  return last < 0 ? path : path.slice(0, Math.max(last, rootOf(normalized).length));
}

export function normalizeLegacyDriveRoot(dir: string): string {
  return /^[a-z]:$/i.test(dir) ? `${dir}\\` : dir;
}

export function normPath(p: string): string {
  const path = slash(trimEndSlash(p));
  // 只对 Windows 盘符和共享路径忽略大小写。
  return /^(?:[a-z]:\/|\/\/[^/])/i.test(path) ? path.toLowerCase() : path;
}

export function isSamePath(a?: string | null, b?: string | null): boolean {
  return Boolean(a && b && normPath(a) === normPath(b));
}

function withSlash(dir: string): string {
  return dir.endsWith('/') ? dir : `${dir}/`;
}

export function isPathInside(childPath: string, parentDir: string): boolean {
  const c = normPath(childPath);
  const p = normPath(parentDir);
  if (!p || rootOf(c) !== rootOf(p)) return false;
  return c === p || c.startsWith(withSlash(p));
}

export function replacePathPrefix(fullPath: string, oldDir: string, newDir: string): string {
  if (!isPathInside(fullPath, oldDir)) return fullPath;
  const rest = slash(fullPath).slice(trimEndSlash(oldDir).length).replace(/^\/+/, '');
  const base = slash(trimEndSlash(newDir));
  const path = rest ? withSlash(base) + rest : base;
  return newDir.includes('\\') ? path.replace(/\//g, '\\') : path;
}

function localPath(path: string): string {
  const normalized = slash(path);
  const root = rootOf(normalized);
  const parts: string[] = [];
  for (const part of normalized.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  const prefix = root && parts.length ? withSlash(root) : root;
  const result = prefix + parts.join('/');
  return root && root !== '/' ? result.replace(/\//g, '\\') : result;
}

export function fileUrlToLocalPath(src: string): string {
  try {
    const url = new URL(src);
    if (url.protocol !== 'file:') return '';
    const path = decodeURIComponent(url.pathname);
    if (url.hostname) return localPath(`//${url.hostname}${path}`);
    return localPath(/^\/[a-z]:[\\/]/i.test(path) ? path.slice(1) : path);
  } catch {
    return '';
  }
}

function decodePathRef(ref: string): string {
  try {
    return decodeURIComponent(ref);
  } catch {
    // 文件名里可能本来就有百分号，按原名查找。
    return ref;
  }
}

// 外部链接和缺少基准目录的相对引用没有可供本地读取的路径。
export function resolveLocalPath(docPath: string | null, rawRef: string): string {
  if (/^file:\/\//i.test(rawRef)) return fileUrlToLocalPath(rawRef);
  const [ref] = rawRef.split(/[?#]/, 1);
  if (!ref) return '';
  // 绝对路径同样先按 URL 编码还原，兼容 Typora 导出的 %20 空格和中文文件名。
  if (rootOf(slash(ref))) return localPath(decodePathRef(ref));
  if (!docPath || /^[a-z][a-z\d+.-]*:/i.test(ref)) return '';
  const relative = decodePathRef(ref);
  const dir = /[\\/]/.test(docPath) ? dirname(docPath) : '.';
  return localPath(withSlash(slash(dir)) + relative);
}
