/**
 * Issue #1283：FAQService.create/update 非对象 params 守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQService } from '@openliri/knowledge/faq/FAQService';

let dir: string;
let svc: FAQService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-faq-create-update-guard-'));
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

describe('FAQ create/update 入参守卫', () => {
  it('create 无效入参明确报 required；update 非对象无操作', async () => {
    await expect(svc.create(null as never)).rejects.toThrow(/required/i);
    await expect(svc.create(undefined as never)).rejects.toThrow(/required/i);
    await expect(
      svc.create({ knowledgeBaseName: 'kb' } as never)
    ).rejects.toThrow(/required/i);

    const entry = await svc.create({
      knowledgeBaseName: 'kb',
      question: 'Q',
      answer: 'A',
    });
    const unchanged = await svc.update(entry.id, null as never);
    expect(unchanged?.question).toBe('Q');
    expect(unchanged?.answer).toBe('A');
    const unchanged2 = await svc.update(entry.id, undefined as never);
    expect(unchanged2?.question).toBe('Q');
    expect(await svc.update('missing', null as never)).toBeNull();

    await svc.update(entry.id, { question: 'New' });
    expect((await svc.getById(entry.id))?.question).toBe('New');
  });
});
