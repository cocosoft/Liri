/**
 * Issue #122：raw 摄取内容去重覆盖任意文件类型；force 覆盖不受配额误拦。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { FileIngestionService } from '@openliri/knowledge/ingestion/FileIngestionService';

let home: string;
let previousOverride: string | null;
let previousMaxFiles: string | undefined;
let previousMaxBytes: string | undefined;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-ingest-dedup-'));
  setUserDataDirOverride(home);
  previousMaxFiles = process.env['LIRI_KNOWLEDGE_MAX_RAW_FILES'];
  previousMaxBytes = process.env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'];
});

afterEach(() => {
  if (previousMaxFiles === undefined)
    delete process.env['LIRI_KNOWLEDGE_MAX_RAW_FILES'];
  else process.env['LIRI_KNOWLEDGE_MAX_RAW_FILES'] = previousMaxFiles;
  if (previousMaxBytes === undefined)
    delete process.env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'];
  else process.env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'] = previousMaxBytes;
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('FileIngestionService raw 去重与配额', () => {
  it('PDF 等二进制文件内容重复时跳过摄取并返回已有 raw 路径', async () => {
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(rawDir, { recursive: true });
    const pdfBytes = Buffer.from('%PDF-1.4 duplicate binary payload');
    const existing = join(rawDir, 'existing.pdf');
    writeFileSync(existing, pdfBytes);
    writeFileSync(`${existing}.meta.json`, '{}');
    const source = join(home, 'other.pdf');
    writeFileSync(source, pdfBytes);

    const service = new FileIngestionService();
    const result = await service.ingestFile(source, 'manual', {
      skipClassification: true,
    });

    expect(result.success).toBe(true);
    expect(result.action).toBe('skipped');
    expect(result.rawPath).toBe(existing);
    expect(existsSync(join(rawDir, 'other.pdf'))).toBe(false);
  });

  it('force 覆盖同名 raw 在配额满时不按新增文件误拦', async () => {
    process.env['LIRI_KNOWLEDGE_MAX_RAW_FILES'] = '1';
    process.env['LIRI_KNOWLEDGE_MAX_RAW_BYTES'] = '1048576';
    const rawDir = join(home, 'knowledge', 'raw');
    mkdirSync(rawDir, { recursive: true });
    const existing = join(rawDir, 'same.txt');
    writeFileSync(existing, 'old content');
    const source = join(home, 'same.txt');
    writeFileSync(source, 'new content');

    const service = new FileIngestionService();
    const result = await service.ingestFile(source, 'manual', {
      force: true,
      skipClassification: true,
    });

    expect(result.success).toBe(true);
    expect(result.action).toBe('created');
    expect(readFileSync(existing, 'utf-8')).toBe('new content');
  });
});
