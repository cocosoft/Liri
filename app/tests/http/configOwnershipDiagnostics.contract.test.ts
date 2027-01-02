/**
 * GET /v1/diagnostics/config-ownership 契约测试（CFG-4）。
 *
 * 钉住：只返回 owner 元数据（files/runtimeKeys），不含任何配置值或凭据值；config-layers 角色为
 * cli-diagnostic；runtime key 元数据结构稳定（key/owner/envVar/secret 四字段）。
 */
import { describe, expect, test } from 'bun:test';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';

const { handleConfigOwnershipSnapshot } = await import(
  '../../src/infrastructure/http/handlers/monitoring-handlers'
);

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({ status: out.status, body: out.body }),
  };
}

const ctx = {} as unknown as HandlerCtx;
const req = {} as http.IncomingMessage;

describe('GET /v1/diagnostics/config-ownership 契约', () => {
  test('返回配置归属元数据，且不含配置值/凭据值', async () => {
    const { res, read } = createRes();
    await handleConfigOwnershipSnapshot(ctx, req, res);

    const result = read();
    expect(result.status).toBe(200);
    const body = JSON.parse(result.body) as {
      generatedAt: number;
      files: Array<{ kind: string; role: string; [key: string]: unknown }>;
      runtimeKeys: Array<Record<string, unknown>>;
    };
    expect(typeof body.generatedAt).toBe('number');

    expect(body.files.find((f) => f.kind === 'config-layers')?.role).toBe(
      'cli-diagnostic'
    );
    expect(
      body.files.find((f) => f.kind === 'environment-profile')?.role
    ).toBe('capability-snapshot');

    expect(body.runtimeKeys.length).toBeGreaterThanOrEqual(300);
    const key = body.runtimeKeys.find((k) => k.key === 'ai.openai.apiKey');
    expect(key).toEqual({
      key: 'ai.openai.apiKey',
      owner: 'ai',
      envVar: 'OPENAI_API_KEY',
      secret: true,
    });
    for (const entry of body.runtimeKeys) {
      expect(Object.keys(entry).sort()).toEqual([
        'envVar',
        'key',
        'owner',
        'secret',
      ]);
    }

    // 无凭据/配置值：不包含 secret 值前缀，也不包含值字段
    expect(result.body).not.toContain('sk-');
    expect(Object.keys(body).sort()).toEqual([
      'files',
      'generatedAt',
      'runtimeKeys',
    ]);
  });
});
