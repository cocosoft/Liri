/**
 * 快照恢复路径穿越回归（P1-01）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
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
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;
let writer: KnowledgeBaseWriter;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-snapshot-'));
  writer = new KnowledgeBaseWriter(baseDir);
});

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

describe('KnowledgeBaseWriter.restoreSnapshot 路径安全', () => {
  it('拒绝 ../ 快照名，不能把根外文件写入知识文档', async () => {
    writeFileSync(join(baseDir, 'secret.md'), 'TOP SECRET', 'utf-8');

    const restored = await writer.restoreSnapshot('doc', '../../secret.md');

    expect(restored).toBeNull();
    expect(existsSync(join(baseDir, 'doc.md'))).toBe(false);
  });

  it('合法快照名仍可恢复', async () => {
    const snapDir = writer.getSnapshotDir('doc');
    mkdirSync(snapDir, { recursive: true });
    const snapshot = 'snapshot_2026-07-12T05-30-00-000Z.md';
    writeFileSync(
      join(snapDir, snapshot),
      '---\ntitle: doc\n---\n旧内容',
      'utf-8'
    );

    const restored = await writer.restoreSnapshot('doc', snapshot);

    expect(restored).toContain('旧内容');
    expect(readFileSync(join(baseDir, 'doc.md'), 'utf-8')).toContain('旧内容');
  });
});
