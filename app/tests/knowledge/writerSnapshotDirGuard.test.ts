/**
 * Issue #1517：KnowledgeBaseWriter.getSnapshotDir 非字符串 title 守卫。
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

describe('KnowledgeBaseWriter.getSnapshotDir 守卫', () => {
  it('非字符串 title 回退未命名文档；空白/正常标题不回归', () => {
    const baseDir = join('/tmp', 'kb-writer-snapshot-dir');
    const writer = new KnowledgeBaseWriter(baseDir);
    const fallback = join(baseDir, '.knowledge-snapshots', '未命名文档');
    expect(writer.getSnapshotDir(123 as never)).toBe(fallback);
    expect(writer.getSnapshotDir('   ')).toBe(fallback);
    expect(writer.getSnapshotDir('Doc')).toBe(
      join(baseDir, '.knowledge-snapshots', 'Doc')
    );
  });
});
