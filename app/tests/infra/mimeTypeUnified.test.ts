/**
 * MIME 扩展名映射归一回归（2026-12-21，Phase 5）。
 *
 * 全仓扩展名 → MIME 统一走 `@openliri/infra/media/mime/MimeType`；
 * 覆盖原 FileTypeDetector / DevDocsDriver / FileExtractTool / MediaStore / Base64Manager 的并集。
 */
import { describe, expect, it } from 'bun:test';
import { mimeTypeManager } from '@openliri/infra/media/mime/MimeType';

describe('mimeTypeManager · 唯一扩展名 MIME 映射', () => {
  it('覆盖办公/文档/媒体/代码扩展名并集', () => {
    const cases: Array<[string, string]> = [
      [
        'a.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ],
      [
        'a.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ],
      [
        'a.pptx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ],
      ['a.ofd', 'application/ofd'],
      ['a.msg', 'application/vnd.ms-outlook'],
      ['a.ipynb', 'application/x-ipynb+json'],
      ['a.rss', 'application/rss+xml'],
      ['a.atom', 'application/atom+xml'],
      ['a.yaml', 'application/x-yaml'],
      ['a.jsonl', 'application/jsonl'],
      ['a.tsv', 'text/tab-separated-values'],
      ['a.xhtml', 'application/xhtml+xml'],
      ['a.py', 'text/x-python'],
      ['a.rs', 'text/x-rust'],
      ['a.flac', 'audio/flac'],
      ['a.m4a', 'audio/mp4'],
      ['a.wma', 'audio/x-ms-wma'],
      ['a.webm', 'video/webm'],
      ['a.tif', 'image/tiff'],
    ];
    for (const [fileName, mime] of cases) {
      expect(mimeTypeManager.getType(fileName)).toBe(mime);
    }
  });

  it('大小写扩展名与未知类型', () => {
    expect(mimeTypeManager.getType('/dir.with.dot/A.PNG')).toBe('image/png');
    expect(mimeTypeManager.getType('/dir.with.dot/README')).toBe(
      'application/octet-stream'
    );
  });
});
