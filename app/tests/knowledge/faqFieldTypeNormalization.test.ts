/**
 * Issue #1152：FAQService create/update 归一化 tags/similarQuestions 类型。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-field-norm-'));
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

describe('FAQ 字段类型归一化', () => {
  it('非数组/混合数组归一为字符串数组，返回与读取一致', async () => {
    const bad = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q-bad',
      answer: 'A-bad',
      tags: 't1,t2' as never,
      similarQuestions: 's1' as never,
    });
    expect(bad.tags).toEqual([]);
    expect(bad.similarQuestions).toEqual([]);
    const badRead = await svc.getById(bad.id);
    expect(badRead?.tags).toEqual([]);
    expect(badRead?.similarQuestions).toEqual([]);

    const mixed = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q-mixed',
      answer: 'A-mixed',
      tags: ['ok', 123 as never, '  ', 'ok2'] as never,
    });
    expect(mixed.tags).toEqual(['ok', 'ok2']);
    expect((await svc.getById(mixed.id))?.tags).toEqual(['ok', 'ok2']);

    await svc.update(mixed.id, { tags: 'x' as never });
    expect((await svc.getById(mixed.id))?.tags).toEqual([]);

    const good = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q-good',
      answer: 'A-good',
      tags: ['a', 'b'],
      similarQuestions: ['q'],
    });
    expect(good.tags).toEqual(['a', 'b']);
    expect((await svc.getById(good.id))?.similarQuestions).toEqual(['q']);
  });
});
