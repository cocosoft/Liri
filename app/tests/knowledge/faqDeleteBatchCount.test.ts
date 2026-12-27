/**
 * Issue #843：FAQService.deleteBatch 应返回实际删除行数。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getFAQService,
  resetFAQServiceScopedForTest,
} from '@openliri/knowledge/faq/FAQService';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';

const TENANT = `faq-del-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const ALICE: Principal = { tenantId: TENANT, userId: 'alice', roles: ['user'] };
const BOB: Principal = { tenantId: TENANT, userId: 'bob', roles: ['user'] };

let dataDir: string;
let previousDataDir: string | undefined;

const as = <T>(principal: Principal, fn: () => T): T =>
  runWithPrincipal(principal, fn);

beforeEach(() => {
  previousDataDir = process.env.LIRI_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'kb-faq-del-count-'));
  process.env.LIRI_DATA_DIR = dataDir;
  resetFAQServiceScopedForTest();
});

afterEach(async () => {
  await as(ALICE, () => getFAQService().close());
  await as(BOB, () => getFAQService().close());
  resetFAQServiceScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows 临时句柄释放滞后时交给系统临时目录
  }
});

describe('FAQ deleteBatch 计数', () => {
  it('返回实际删除行数而非 ids 数量', async () => {
    const aliceEntry = await as(ALICE, () =>
      getFAQService().create({
        knowledgeBaseName: 'kb1',
        question: 'alice 删除计数',
        answer: 'a',
      })
    );
    const bobEntry = await as(BOB, () =>
      getFAQService().create({
        knowledgeBaseName: 'kb1',
        question: 'bob 删除计数',
        answer: 'b',
      })
    );

    const deleted = await as(BOB, () =>
      getFAQService().deleteBatch([aliceEntry.id, bobEntry.id, 'missing-id'])
    );
    expect(deleted).toBe(1);
    expect(
      await as(ALICE, () => getFAQService().getById(aliceEntry.id))
    ).not.toBeNull();
    expect(
      await as(BOB, () => getFAQService().getById(bobEntry.id))
    ).toBeNull();
  });
});
