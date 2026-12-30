/**
 * FAQService 空白必填字段拒绝落库回归（issue #2529）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-blank-'));
  svc = new FAQService(join(dir, 'faq.db'));
});

afterEach(async () => {
  await svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后交给系统清理
  }
});

describe('FAQService 空白必填校验（issue #2529）', () => {
  it('create 拒绝空串/纯空白三字段', async () => {
    const invalid: Array<{
      knowledgeBaseName: string;
      question: string;
      answer: string;
    }> = [
      { knowledgeBaseName: '', question: 'Q', answer: 'A' },
      { knowledgeBaseName: '   ', question: 'Q', answer: 'A' },
      { knowledgeBaseName: 'kb', question: '', answer: 'A' },
      { knowledgeBaseName: 'kb', question: '   ', answer: 'A' },
      { knowledgeBaseName: 'kb', question: 'Q', answer: '' },
      { knowledgeBaseName: 'kb', question: 'Q', answer: '   ' },
    ];
    for (const input of invalid) {
      await expect(svc.create(input)).rejects.toThrow(/required/i);
    }
    expect(await svc.list({ knowledgeBaseName: 'kb' })).toEqual([]);
  });

  it('update 拒绝空白 question/answer 并保留旧值', async () => {
    const entry = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q',
      answer: 'A',
    });
    await expect(svc.update(entry.id, { question: '   ' })).rejects.toThrow(
      /required/i
    );
    await expect(svc.update(entry.id, { answer: '' })).rejects.toThrow(
      /required/i
    );
    const loaded = await svc.getById(entry.id);
    expect(loaded?.question).toBe('Q');
    expect(loaded?.answer).toBe('A');
  });

  it('importBatch 空白行计入 failed 不落库', async () => {
    const report = await svc.importBatch('kb', [
      { question: ' ', answer: 'A' },
      { question: 'Q', answer: '   ' },
      { question: 'Q2', answer: 'A2' },
    ]);
    expect(report.imported).toBe(1);
    expect(report.failed).toBe(2);
    expect(
      (await svc.list({ knowledgeBaseName: 'kb' })).map((e) => e.question)
    ).toEqual(['Q2']);
  });
});
