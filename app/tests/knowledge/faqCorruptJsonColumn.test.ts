/**
 * Issue #1100：FAQ similar_questions/tags 列损坏时读写容错。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

interface FaqDbInternals {
  db: {
    run(sql: string, params: unknown[], cb: (err: Error | null) => void): void;
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-corrupt-json-'));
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

describe('FAQ 损坏 JSON 列容错', () => {
  it('list/getById/search 返回 []，update 可成功；正常数组保留', async () => {
    const entry = await svc.create({
      knowledgeBaseName: 'kb',
      question: '损坏问题 alpha',
      answer: 'answer',
      tags: ['good'],
      similarQuestions: ['sim'],
    });
    await new Promise<void>((resolve, reject) => {
      (svc as unknown as FaqDbInternals).db.run(
        `UPDATE faq_entries SET tags = ?, similar_questions = ? WHERE id = ?`,
        ['{bad', '{bad', entry.id],
        (err) => (err ? reject(err) : resolve())
      );
    });

    const listed = await svc.list({ knowledgeBaseName: 'kb' });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.tags).toEqual([]);
    expect(listed[0]?.similarQuestions).toEqual([]);

    const byId = await svc.getById(entry.id);
    expect(byId?.tags).toEqual([]);
    expect(byId?.similarQuestions).toEqual([]);

    const searched = await svc.search({ query: '损坏问题' });
    expect(searched).toHaveLength(1);
    expect(searched[0]?.tags).toEqual([]);

    const updated = await svc.update(entry.id, { question: '新问题' });
    expect(updated?.question).toBe('新问题');
    expect(updated?.tags).toEqual([]);
    expect(updated?.similarQuestions).toEqual([]);

    const normal = await svc.create({
      knowledgeBaseName: 'kb',
      question: '正常问题 beta',
      answer: 'answer2',
      tags: ['t1', 't2'],
      similarQuestions: ['s1'],
    });
    const normalById = await svc.getById(normal.id);
    expect(normalById?.tags).toEqual(['t1', 't2']);
    expect(normalById?.similarQuestions).toEqual(['s1']);
  });
});
