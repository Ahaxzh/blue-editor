export const LARGE_FILE_BYTES = 2_000_000;
export const MAX_FILE_BYTES = 10_000_000;
const encoder = new TextEncoder();
export function utf8Bytes(text: string): number { return encoder.encode(text).length; }
export function isLargeDocument(text: string, diskBytes = 0): boolean {
  return diskBytes >= LARGE_FILE_BYTES || (text.length * 3 >= LARGE_FILE_BYTES && utf8Bytes(text) >= LARGE_FILE_BYTES);
}
export function errorCode(error: unknown): string | undefined {
  return /^(?:Error: )?\[([A-Z_]+)\]/.exec(String(error))?.[1];
}
export function errorText(error: unknown) {
  return String(error).replace(/^(?:Error: )?(?:\[[A-Z_]+\]\s*)?/, '');
}
export function checkedFile<T extends { content: string; diskBytes?: number }>(file: T, smallOnly = false): T {
  const size = file.diskBytes ?? utf8Bytes(file.content);
  if (size > MAX_FILE_BYTES) throw new Error('[TOO_LARGE] 文件超过 10 MB，请先拆分再打开');
  if (smallOnly && isLargeDocument(file.content, size)) throw new Error('[LARGE_FILE] 请手动打开这篇大文件');
  return file;
}
export function outputBytes(text: string, eol?: string) {
  const lf = text.replace(/\r\n?/g, '\n');
  let size = utf8Bytes(lf);
  if (eol === 'CRLF') for (let i = lf.indexOf('\n'); i >= 0; i = lf.indexOf('\n', i + 1)) size++;
  if (size > MAX_FILE_BYTES) throw new Error('[OUTPUT_TOO_LARGE] 保存后超过 10 MB，原文件未改动。请拆分后保存，当前内容仍在编辑器中。');
  return size;
}
export const singleSourceTip = '这篇文档较大，暂时只支持单栏源码';
