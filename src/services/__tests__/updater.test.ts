import { describe, expect, it } from 'vitest';
import { formatAssetSize, formatUpdateNotesFallback, isPlaceholderReleaseNotes } from '../updater';

const releaseNotes = '# Blue Editor v1.2.1\n\n- 优化界面布局\n- 修复更新提醒';

describe('isPlaceholderReleaseNotes', () => {
  it.each([undefined, null, '', ' \r\n\t', 'Blue Editor v1.2.1', 'v1.3.0', '  ## V1.2.1  ', '1.2.1'])('识别占位：%j', (notes) => {
    expect(isPlaceholderReleaseNotes(notes, '1.2.1')).toBe(true);
  });

  it('没有传入版本时也能识别纯版本标题', () => {
    expect(isPlaceholderReleaseNotes('Blue Editor v1.2.1')).toBe(true);
  });

  it('保留标题后有说明的正文', () => {
    expect(isPlaceholderReleaseNotes(releaseNotes, '1.2.1')).toBe(false);
    expect(isPlaceholderReleaseNotes('v1.2.1 修复更新提醒', '1.2.1')).toBe(false);
  });
});

describe('formatUpdateNotesFallback', () => {
  it('原样返回有效正文', () => {
    const notes = `${releaseNotes}\n`;
    expect(formatUpdateNotesFallback({ latestVersion: '1.2.1', releaseNotes: notes })).toBe(notes);
  });

  it('缺少说明时提示如何更新，并避免重复的 v', () => {
    expect(formatUpdateNotesFallback({ latestVersion: ' v1.2.1 ', releaseNotes: 'Blue Editor v1.2.1' }))
      .toBe('已发布 v1.2.1 新版本。你可以直接更新，或前往 GitHub 查看完整变更。');
  });

  it('没有正文和版本号时不生成提示', () => {
    expect(formatUpdateNotesFallback({ latestVersion: '', releaseNotes: '' })).toBe('');
  });
});

describe('formatAssetSize', () => {
  it.each([undefined, null, 0, -1])('没有有效体积时返回空字符串：%j', (size) => {
    expect(formatAssetSize(size)).toBe('');
  });

  it('按 KB 和 MB 格式化安装包体积', () => {
    expect(formatAssetSize(1536)).toBe('2 KB');
    expect(formatAssetSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatAssetSize(1.5 * 1024 * 1024)).toBe('1.5 MB');
  });
});
