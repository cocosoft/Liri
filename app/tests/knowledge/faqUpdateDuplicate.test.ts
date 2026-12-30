/**
 * FAQService.update 重复校验回归（issue #2211）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir = '';
let svc: FAQService;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-update-dup-'));
  svc = new FAQService(join(dir, 'faq.db'));
});
afterEach(async () => {
  await svc.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});

describe('FAQService.update 重复校验（issue #2211）', () => {
  it('更新为已有问答内容时拒绝写入', async () => {
    const a = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q1',
      answer: 'A1',
    });
    await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q2',
      answer: 'A2',
    });
    await expect(
      svc.update(a.id, { question: 'Q2', answer: 'A2' })
    ).rejects.toMatchObject({ code: 'KNOWLEDGE_FAQ_DUPLICATE' });
    expect((await svc.getById(a.id))?.question).toBe('Q1');
  });
});
