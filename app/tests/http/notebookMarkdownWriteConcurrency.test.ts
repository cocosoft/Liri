/**
 * Issue #1127: 同毫秒并发 writeMarkdownFile 不得因临时文件相撞失败或遗留 .tmp
 */
import { describe, expect, it, spyOn } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeMarkdownFile } from '../../src/infrastructure/http/handlers/notebook-store';

describe('writeMarkdownFile 并发临时文件 (#1127)', () => {
  it('固定 Date.now 同值并发写入全部成功且内容完整、无临时文件残留', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-notes-write-concurrency-'));
    const nowSpy = spyOn(Date, 'now').mockReturnValue(1700000000000);
    try {
      const candidates = Array.from({ length: 5 }, (_, i) =>
        `content-${i}-`.repeat(500)
      );
      for (let round = 0; round < 5; round++) {
        const file = join(root, `same-${round}.md`);
        writeFileSync(file, 'initial', 'utf8');
        const results = await Promise.allSettled(
          candidates.map((content) => writeMarkdownFile(file, content))
        );
        const rejected = results.filter(
          (result): result is PromiseRejectedResult =>
            result.status === 'rejected'
        );
        expect(rejected.map((r) => String(r.reason))).toEqual([]);
        expect(candidates).toContain(readFileSync(file, 'utf8'));
      }
      expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual(
        []
      );
    } finally {
      nowSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('重命名失败时清理本次临时文件', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-notes-write-failure-'));
    try {
      const dirTarget = join(root, 'target-dir');
      mkdirSync(dirTarget);
      await expect(writeMarkdownFile(dirTarget, 'x')).rejects.toThrow();
      expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual(
        []
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
