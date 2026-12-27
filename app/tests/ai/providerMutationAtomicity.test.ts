// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #192：供应商写操作的副作用必须发生在 DB 写入成功之后：
 * - updateProvider stale write（409）不得提前写入/清除 CredentialStore；
 * - handleDeleteProvider 不得在 DB 删除成功前注销运行时 Provider。
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProviderManager } from '../../src/ai/providers/ProviderManager';
import {
  CredentialStore,
  getCredentialStore,
} from '../../src/ai/credentials/CredentialStore';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';

const dataDir = mkdtempSync(join(tmpdir(), 'provider-mutation-atomicity-'));
const dbPath = join(dataDir, 'app.db');
const tenantId = `pm-atomic-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const ALICE: Principal = { tenantId, userId: 'alice', roles: ['user'] };
const manager = ProviderManager.getInstance(dbPath);

const as = <T>(fn: () => T): T => runWithPrincipal(ALICE, fn);

beforeAll(async () => {
  process.env.LIRI_DATA_DIR = dataDir;
  await as(async () => {
    await manager.initialize();
  });
});

afterAll(() => {
  manager.close();
  CredentialStore.forgetScopedForTenant(tenantId);
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后 ⇒ 交给系统临时目录清理
  }
});

async function createProviderWithOldKey(
  name: string
): Promise<{ id: string; updatedAt: number }> {
  return as(async () => {
    const rec = await manager.createProvider({
      name,
      providerType: 'openai',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-old-key',
    });
    return { id: rec.id, updatedAt: rec.updatedAt };
  });
}

function expectStaleRejected(err: unknown): void {
  expect((err as { code?: string })?.code).toBe('PROVIDER_STALE_WRITE');
}

describe('供应商写操作事务顺序（Issue #192）', () => {
  it('stale 更新 apiKey 被 409 拒绝时不得写入新凭据', async () => {
    const { id, updatedAt } = await createProviderWithOldKey('Stale Set');
    expect(as(() => getCredentialStore().get(id))).toBe('sk-old-key');

    let err: unknown;
    try {
      await as(() =>
        manager.updateProvider(id, {
          apiKey: 'sk-new-key',
          expectedRevision: updatedAt - 1,
        })
      );
    } catch (e) {
      err = e;
    }

    expectStaleRejected(err);
    expect(as(() => getCredentialStore().get(id))).toBe('sk-old-key');
  });

  it('stale 清除 apiKey 被 409 拒绝时不得删除旧凭据', async () => {
    const { id, updatedAt } = await createProviderWithOldKey('Stale Clear');
    expect(as(() => getCredentialStore().get(id))).toBe('sk-old-key');

    let err: unknown;
    try {
      await as(() =>
        manager.updateProvider(id, {
          apiKey: null,
          expectedRevision: updatedAt - 1,
        })
      );
    } catch (e) {
      err = e;
    }

    expectStaleRejected(err);
    expect(as(() => getCredentialStore().get(id))).toBe('sk-old-key');
  });

  it('createProvider 的 DB INSERT 失败时不得留下孤立凭据', async () => {
    const internals = manager as unknown as {
      runAsync: (sql: string, params?: unknown[]) => Promise<number>;
    };
    const originalRunAsync = internals.runAsync;
    const beforeIds = as(() => getCredentialStore().list().length);

    try {
      internals.runAsync = async () => {
        throw new Error('simulated insert failure');
      };
      let err: unknown;
      try {
        await as(() =>
          manager.createProvider({
            name: 'Insert Fail',
            providerType: 'openai',
            baseUrl: 'https://example.invalid/v1',
            apiKey: 'sk-orphan-key',
          })
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('simulated insert failure');
    } finally {
      internals.runAsync = originalRunAsync;
    }

    expect(as(() => getCredentialStore().list().length)).toBe(beforeIds);
  });

  it('createProvider 尊重 isActive 与 sortIndex，缺省保持启用/0', async () => {
    const inactive = await as(() =>
      manager.createProvider({
        name: 'Inactive Provider',
        providerType: 'openai',
        baseUrl: 'https://example.invalid/v1',
        isActive: false,
        sortIndex: 7,
      })
    );
    expect(inactive.isActive).toBe(false);
    expect(inactive.sortIndex).toBe(7);

    const defaults = await as(() =>
      manager.createProvider({
        name: 'Default Provider',
        providerType: 'openai',
        baseUrl: 'https://example.invalid/v1',
      })
    );
    expect(defaults.isActive).toBe(true);
    expect(defaults.sortIndex).toBe(0);
  });

  it('deleteProvider 成功后清除 CredentialStore 中该供应商的 API Key', async () => {
    const rec = await as(() =>
      manager.createProvider({
        name: 'Delete Cred',
        providerType: 'openai',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-delete-me',
      })
    );
    expect(as(() => getCredentialStore().get(rec.id))).toBe('sk-delete-me');

    const ok = await as(() => manager.deleteProvider(rec.id));
    expect(ok).toBe(true);
    expect(as(() => getCredentialStore().get(rec.id))).toBeUndefined();
    expect(as(() => getCredentialStore().list())).not.toContain(rec.id);

    const again = await as(() => manager.deleteProvider(rec.id));
    expect(again).toBe(false);
  });

  it('同一秒内 stale expectedRevision 仍必须 409（版本单调递增）', async () => {
    const dateSpy = spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      const rec = await as(() =>
        manager.createProvider({
          name: 'Rapid Stale',
          providerType: 'openai',
          baseUrl: 'https://example.invalid/v1',
        })
      );
      const rev0 = rec.updatedAt;

      const first = await as(() =>
        manager.updateProvider(rec.id, {
          name: 'Rapid 1',
          expectedRevision: rev0,
        })
      );
      expect(first).toBeDefined();
      expect(first!.updatedAt).toBeGreaterThan(rev0);

      let err: unknown;
      try {
        await as(() =>
          manager.updateProvider(rec.id, {
            name: 'Rapid 2',
            expectedRevision: rev0,
          })
        );
      } catch (e) {
        err = e;
      }
      expectStaleRejected(err);
      const current = await as(() => manager.getProvider(rec.id));
      expect(current?.name).toBe('Rapid 1');
    } finally {
      dateSpy.mockRestore();
    }
  });

  it('ProviderAPI.deleteProvider 必须在 DB 删除成功后才注销运行时', () => {
    const src = readFileSync(
      new URL('../../src/ai/api/ProviderAPI.ts', import.meta.url),
      'utf8'
    );
    const start = src.indexOf('export async function handleDeleteProvider');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf(
      'export async function handleToggleProvider',
      start
    );
    expect(end).toBeGreaterThan(start);
    const block = src.slice(start, end);

    const deleteAt = block.indexOf('providerManager.deleteProvider(id)');
    const unregisterAt = block.indexOf('unregisterProviderFromRegistry(id)');
    expect(deleteAt).toBeGreaterThan(-1);
    expect(unregisterAt).toBeGreaterThan(-1);
    expect(unregisterAt).toBeGreaterThan(deleteAt);
  });
});
