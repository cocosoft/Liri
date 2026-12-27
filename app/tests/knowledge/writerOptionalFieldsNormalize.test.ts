/**
 * Issue #1462：KnowledgeBaseWriter 可选字段缺省/非法类型归一。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;
let writer: KnowledgeBaseWriter;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-writer-optional-fields-'));
  writer = new KnowledgeBaseWriter(baseDir);
});

afterEach(() => {
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseWriter 可选字段归一', () => {
  it('缺省 tags 创建后可更新/同内容跳过；正常字段不回归', async () => {
    const r1 = await writer.writeEntry({
      title: 'Doc',
      content: 'v1',
    } as never);
    expect(r1.success).toBe(true);
    expect(r1.action).toBe('created');

    const r2 = await writer.writeEntry({
      title: 'Doc',
      content: 'v2',
    } as never);
    expect(r2.success).toBe(true);
    expect(r2.action).toBe('updated');

    const r3 = await writer.writeEntry({
      title: 'Doc',
      content: 'v2',
    } as never);
    expect(r3.success).toBe(true);
    expect(r3.action).toBe('skipped');

    const normal = await writer.writeEntry({
      title: 'Other',
      content: 'x',
      category: 'c',
      tags: ['t'],
      source: 'manual',
    });
    expect(normal.success).toBe(true);
    expect(normal.action).toBe('created');
  });
});
