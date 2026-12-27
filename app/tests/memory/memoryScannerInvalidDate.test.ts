/**
 * GitHub #559：MemoryScanner 非法 frontmatter 日期回退有效 Date，不静默丢弃记忆。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryScannerImpl } from '@openliri/infra/memory/scanners/MemoryScanner';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('MemoryScanner 非法日期回退（#559）', () => {
  it('parse/validate/scan 均接受非法时间 frontmatter，可选非法日期为 undefined', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-scanner-date-'));
    dirs.push(dir);
    const filePath = join(dir, 'bad-date.md');
    writeFileSync(
      filePath,
      [
        '---',
        'name: Bad Date',
        'type: user_fact',
        'createdAt: not-a-date',
        'updatedAt: also-bad',
        'expiresAt: nope',
        'verifiedAt: nope',
        'ruleNote:',
        '  rule: test',
        '  testedAt: nope',
        '---',
        'body text',
      ].join('\n'),
      'utf-8'
    );

    const scanner = new MemoryScannerImpl();
    const parsed = await scanner.parseMemoryFile(filePath);
    expect(parsed).not.toBeNull();
    expect(Number.isNaN(parsed!.createdAt.getTime())).toBe(false);
    expect(Number.isNaN(parsed!.updatedAt.getTime())).toBe(false);
    expect(parsed!.metadata.expiresAt).toBeUndefined();
    expect(parsed!.metadata.verifiedAt).toBeUndefined();
    expect(parsed!.metadata.ruleNote?.testedAt).toBeUndefined();
    expect(scanner.validateMemory(parsed!)).toBe(true);

    const scanned = await scanner.scan(dir);
    expect(scanned.map((m) => m.id)).toEqual(['bad-date']);
  });
});
