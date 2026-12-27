/**
 * OAuthProviderStore 记录结构校验回归（issue #641）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAuthProviderStore } from '@openliri/infra/oauth/OAuthProviderStore';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'liri-provider-store-'));
  tmpDirs.push(dir);
  const file = join(dir, 'providers.json');
  const store = new OAuthProviderStore(file);
  return { file, store };
}

function corruptCodeOf(fn: () => void): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('OAuthProviderStore 记录结构校验（issue #641）', () => {
  it('非法记录 fail-closed 抛 OAUTH_PROVIDER_STORE_CORRUPT', () => {
    const { file, store } = makeStore();
    const payloads: unknown[] = [
      [null],
      [1],
      [{}],
      [
        {
          id: 'g',
          name: 'G',
          clientId: '',
          clientSecretEnc: 'x',
          enabled: true,
        },
      ],
      [
        {
          id: 'g',
          name: 'G',
          clientId: 'cid',
          clientSecretEnc: 'x',
        },
      ],
    ];
    for (const payload of payloads) {
      writeFileSync(file, JSON.stringify(payload));
      expect(corruptCodeOf(() => store.listProviders())).toBe(
        'OAUTH_PROVIDER_STORE_CORRUPT'
      );
    }
  });

  it('合法 configured 记录可列出，空数组/缺失文件返回 []', () => {
    const { file, store } = makeStore();
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'configured-gh',
          name: 'Configured GH',
          clientId: 'cid',
          clientSecretEnc: 'enc',
          enabled: true,
          updatedAt: 1,
          scopes: ['read'],
        },
      ])
    );
    expect(store.listProviders().some((p) => p.id === 'configured-gh')).toBe(
      true
    );

    writeFileSync(file, '[]');
    expect(store.listProviders()).toEqual([]);

    unlinkSync(file);
    expect(store.listProviders()).toEqual([]);
  });
});
