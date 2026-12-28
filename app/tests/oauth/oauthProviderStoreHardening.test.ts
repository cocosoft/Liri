/**
 * OAuthProviderStore 加固回归（issue #116）
 *
 * 锁五件事：
 * ① env 托管的 provider 更新必须被拒绝且不落盘（仅 clientId / 仅 secret 均算托管）；
 * ② providers.json 损坏时读取抛错，不得当成空数组覆盖原文件；
 * ③ id / clientId / scopes 等字段校验；
 * ④ 正常写入原子完成、无 .tmp 残留、文件模式 0600（非 Windows）；
 * ⑤ PUT /v1/oauth/providers/:id 非法 JSON 返回 400（不是 500）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import type http from 'http';
import { Readable } from 'node:stream';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthProviderStore } from '@openliri/infra/oauth/OAuthProviderStore';
import { handleUpdateOAuthProvider } from '../../src/infrastructure/http/handlers/routes/auth-access-routes.js';

const tmpDirs: string[] = [];
const envSnapshot = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
  if (!envSnapshot.has(key)) envSnapshot.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'oauth-hardening-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const [key, value] of envSnapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envSnapshot.clear();
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
});

describe('OAuthProviderStore 加固（issue #116）', () => {
  it('env provider 只读：仅 clientId 或仅 secret 配置均拒绝写入', () => {
    const dir = makeTempDir();
    const file = join(dir, 'providers.json');

    setEnv('OAUTH_GITHUB_CLIENT_ID', 'env-cid');
    const store = createOAuthProviderStore(file);
    expect(() =>
      store.updateProvider('github', { clientId: 'override-cid' })
    ).toThrow();
    expect(existsSync(file)).toBe(false);

    setEnv('OAUTH_GITHUB_CLIENT_ID', undefined);
    setEnv('OAUTH_GOOGLE_CLIENT_SECRET', 'env-secret');
    expect(() =>
      store.updateProvider('google', { clientId: 'override-google' })
    ).toThrow();
    expect(existsSync(file)).toBe(false);
  });

  it('providers.json 损坏时抛错且不覆盖原文件', () => {
    const dir = makeTempDir();
    const file = join(dir, 'providers.json');
    const broken = '{ this is not valid json';
    writeFileSync(file, broken);

    const store = createOAuthProviderStore(file);
    expect(() =>
      store.updateProvider('custom', { clientId: 'cid' })
    ).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(broken);
  });

  it('校验 id / 空 clientId / scopes 类型', () => {
    const dir = makeTempDir();
    const file = join(dir, 'providers.json');
    const store = createOAuthProviderStore(file);

    expect(() =>
      store.updateProvider('bad id', { clientId: 'cid' })
    ).toThrow();
    expect(() =>
      store.updateProvider('custom', { clientId: '   ' })
    ).toThrow();
    expect(() =>
      store.updateProvider('custom', {
        clientId: 'cid',
        scopes: 'not-an-array' as never,
      })
    ).toThrow();
  });

  it('正常写入原子完成：无 .tmp 残留，非 Windows 权限 0600', () => {
    setEnv('OAUTH_ENCRYPTION_KEY', 'test-key-1234567890abcdef1234567890abcdef');
    const dir = makeTempDir();
    const file = join(dir, 'providers.json');
    const store = createOAuthProviderStore(file);

    store.updateProvider('custom', {
      clientId: 'cid',
      clientSecret: 'secret-value',
    });

    expect(readdirSync(dir)).toEqual(['providers.json']);
    expect(readFileSync(file, 'utf8')).not.toContain('secret-value');
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('PUT /v1/oauth/providers/:id 非法 JSON 返回 400', async () => {
    const buf = Buffer.from('{broken');
    const stream = Readable.from([buf]);
    const req = Object.assign(stream, {
      method: 'PUT',
      headers: { 'content-length': String(buf.length) },
    }) as unknown as http.IncomingMessage;
    const out = { status: 0, body: '' };
    const res = {
      writeHead: (code: number) => {
        out.status = code;
        return res;
      },
      end: (chunk?: string) => {
        out.body = chunk ?? '';
      },
    } as unknown as http.ServerResponse;

    await handleUpdateOAuthProvider(req, res, 'custom');

    expect(out.status).toBe(400);
  });
});
