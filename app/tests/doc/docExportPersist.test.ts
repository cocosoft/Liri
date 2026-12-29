/**
 * #684：文档导出持久化到输出目录（路径约束 / 命名冲突 / 非法文件名清理）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistDocExportFile } from '../../src/modules/doc/api/officeCoreHelpers';

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'doc-export-persist-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch test cleanup failure ignored
    }
  }
});

describe('#684 persistDocExportFile', () => {
  it('写入输出目录并返回 file/filePath/bytes', () => {
    const dir = makeDir();
    const content = Buffer.from('%PDF-1.4 test');
    const saved = persistDocExportFile({
      fileName: 'report.pdf',
      content,
      format: 'pdf',
      outputDir: dir,
    });
    expect(saved.file).toBe('report.pdf');
    expect(saved.bytes).toBe(content.length);
    expect(existsSync(saved.filePath)).toBe(true);
    expect(readFileSync(saved.filePath).equals(content)).toBe(true);
  });

  it('同名文件冲突时追加 -1/-2 后缀，不覆盖已有文件', () => {
    const dir = makeDir();
    const first = persistDocExportFile({
      fileName: 'report.txt',
      content: Buffer.from('a'),
      format: 'txt',
      outputDir: dir,
    });
    const second = persistDocExportFile({
      fileName: 'report.txt',
      content: Buffer.from('b'),
      format: 'txt',
      outputDir: dir,
    });
    const third = persistDocExportFile({
      fileName: 'report.txt',
      content: Buffer.from('c'),
      format: 'txt',
      outputDir: dir,
    });
    expect(first.file).toBe('report.txt');
    expect(second.file).toBe('report-1.txt');
    expect(third.file).toBe('report-2.txt');
    expect(readFileSync(first.filePath, 'utf8')).toBe('a');
    expect(readFileSync(second.filePath, 'utf8')).toBe('b');
    expect(readFileSync(third.filePath, 'utf8')).toBe('c');
  });

  it('清理路径分隔符/非法字符，禁止目录穿越', () => {
    const dir = makeDir();
    const saved = persistDocExportFile({
      fileName: '../evil:name?.pdf',
      content: Buffer.from('x'),
      format: 'pdf',
      outputDir: dir,
    });
    expect(saved.file).not.toContain('..');
    expect(saved.filePath.startsWith(dir)).toBe(true);
    expect(saved.file.endsWith('.pdf')).toBe(true);
    expect(existsSync(saved.filePath)).toBe(true);
  });
});
