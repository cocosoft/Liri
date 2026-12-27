/**
 * Issue #1630：FAQService.importBatch 元数据非字符串归一。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-import-meta-'));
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

describe('FAQ importBatch 元数据归一', () => {
  it('非字符串 metadata 不致整行失败；正常 metadata 不回归', async () => {
    const report = await svc.importBatch('kb', [
      {
        question: 'Q',
        answer: 'A',
        tags: 123 as never,
        similar_questions: {} as never,
        category: {} as never,
      } as never,
    ]);
    expect(report.total).toBe(1);
    expect(report.imported).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.errors).toEqual([]);

    const report2 = await svc.importBatch('kb', [
      {
        question: 'Q2',
        answer: 'A2',
        tags: 't1,t2',
        similar_questions: 's1|s2',
        category: 'cat',
      },
    ]);
    expect(report2.imported).toBe(1);
    const rows = await svc.list({ knowledgeBaseName: 'kb' });
    const row = rows.find((r) => r.question === 'Q2');
    expect(row?.tags).toEqual(['t1', 't2']);
    expect(row?.similarQuestions).toEqual(['s1', 's2']);
    expect(row?.category).toBe('cat');
  });
});
