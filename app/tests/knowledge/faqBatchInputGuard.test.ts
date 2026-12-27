/**
 * Issue #1133：FAQService.deleteBatch/importBatch 非数组入参安全处理。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-batch-guard-'));
  svc = new FAQService(join(dir, 'faq.db'));
});

afterEach(async () => {
  await svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('FAQ 批量接口入参守卫', () => {
  it('非数组/脏项不抛错；合法删除与导入保持正常', async () => {
    expect(await svc.deleteBatch(null as never)).toBe(0);
    expect(await svc.deleteBatch(123 as never)).toBe(0);
    expect(await svc.deleteBatch([123 as never, ''] as never)).toBe(0);

    const a = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q1',
      answer: 'A1',
    });
    const b = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q2',
      answer: 'A2',
    });
    expect(await svc.deleteBatch([a.id])).toBe(1);
    const remaining = await svc.list({ knowledgeBaseName: 'kb' });
    expect(remaining.map((e) => e.id)).toEqual([b.id]);

    const emptyReport = await svc.importBatch('kb', null as never);
    expect(emptyReport.total).toBe(0);
    expect(emptyReport.imported).toBe(0);
    expect(emptyReport.failed).toBe(0);

    const mixed = await svc.importBatch('kb2', [
      { question: 'Import Q', answer: 'Import A' },
      null as never,
    ]);
    expect(mixed.total).toBe(2);
    expect(mixed.imported).toBe(1);
    expect(mixed.failed).toBe(1);
  });
});
