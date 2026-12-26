import { afterEach, describe, expect, it } from 'bun:test';
import { isFileReadAutoIngestEnabled } from '@openliri/tool-workspace';

describe('file_read 自动知识摄取 opt-in（只读工具根因修复）', () => {
  const original = process.env['LIRI_FILE_READ_AUTO_INGEST'];
  afterEach(() => {
    if (original === undefined)
      delete process.env['LIRI_FILE_READ_AUTO_INGEST'];
    else process.env['LIRI_FILE_READ_AUTO_INGEST'] = original;
  });

  it('默认关闭，仅显式 =1 开启', () => {
    delete process.env['LIRI_FILE_READ_AUTO_INGEST'];
    expect(isFileReadAutoIngestEnabled()).toBe(false);
    process.env['LIRI_FILE_READ_AUTO_INGEST'] = '0';
    expect(isFileReadAutoIngestEnabled()).toBe(false);
    process.env['LIRI_FILE_READ_AUTO_INGEST'] = 'true';
    expect(isFileReadAutoIngestEnabled()).toBe(false);
    process.env['LIRI_FILE_READ_AUTO_INGEST'] = '1';
    expect(isFileReadAutoIngestEnabled()).toBe(true);
  });
});
