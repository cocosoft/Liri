/**
 * Issue #1472：FAQService.update 字段类型守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-update-types-'));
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

describe('FAQ update 字段类型守卫', () => {
  it('非法字段类型不改数据；正常更新不回归', async () => {
    const entry = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q',
      answer: 'A',
      category: 'cat',
      tags: ['t'],
      similarQuestions: ['s'],
      recommended: false,
    });
    await svc.update(entry.id, { enabled: false, recommended: false });

    const u = await svc.update(entry.id, {
      question: 123 as never,
      answer: [] as never,
      category: {} as never,
      enabled: 'no' as never,
      recommended: 1 as never,
    } as never);
    expect(u?.question).toBe('Q');
    expect(u?.answer).toBe('A');
    expect(u?.category).toBe('cat');
    expect(u?.enabled).toBe(false);
    expect(u?.recommended).toBe(false);

    const normal = await svc.update(entry.id, {
      question: 'New',
      answer: 'A2',
      enabled: true,
      recommended: true,
    });
    expect(normal?.question).toBe('New');
    expect(normal?.answer).toBe('A2');
    expect(normal?.enabled).toBe(true);
    expect(normal?.recommended).toBe(true);
  });
});
