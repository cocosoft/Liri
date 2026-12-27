/**
 * Issue #1497：FAQService.create 可选字段类型守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-create-optional-'));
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

describe('FAQ create 可选字段守卫', () => {
  it('非法 category/recommended 类型安全默认；正常创建/去重不回归', async () => {
    const e = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q',
      answer: 'A',
      category: {} as never,
      recommended: 'yes' as never,
    } as never);
    expect(e.category).toBe('');
    expect(e.recommended).toBe(false);

    const normal = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q2',
      answer: 'A2',
      category: 'cat',
      tags: ['t'],
      similarQuestions: ['s'],
      recommended: true,
    });
    expect(normal.category).toBe('cat');
    expect(normal.tags).toEqual(['t']);
    expect(normal.similarQuestions).toEqual(['s']);
    expect(normal.recommended).toBe(true);

    await expect(
      svc.create({
        knowledgeBaseName: 'kb',
        question: 'Q2',
        answer: 'A2',
      })
    ).rejects.toMatchObject({ code: 'KNOWLEDGE_FAQ_DUPLICATE' });
  });
});
