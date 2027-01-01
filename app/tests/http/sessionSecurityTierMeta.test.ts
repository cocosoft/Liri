/**
 * 2026-12-19：`PATCH /v1/sessions/:id/meta { security_tier }` 接线回归。
 *
 * 锁住：
 *  ① 合法档位由唯一映射换算为 approvalMode / permissionMode 并写入 updateSessionMeta；
 *  ② 非法档位 400，且不落库；
 *  ③ security_tier 与显式 approval_mode / permission_mode 同时出现 ⇒ 400（不静默覆盖）。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';

import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let updateCalls: Array<Record<string, unknown>> = [];

const coreAPIStub = {
  updateSessionMeta: async (
    _sessionId: string,
    patch: Record<string, unknown>
  ) => {
    updateCalls.push(patch);
    return { updatedAt: new Date() };
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

beforeEach(() => {
  updateCalls = [];
});

const { handleUpdateSessionMeta } =
  await import('../../src/infrastructure/http/handlers/session-handlers');

function makeReq(): http.IncomingMessage {
  return {
    url: '/v1/sessions/s-1/meta',
    method: 'PATCH',
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => string;
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
    on: () => undefined,
    write: () => true,
    socket: null,
  } as unknown as http.ServerResponse;
  return { res, status: () => out.status, body: () => out.body };
}

function makeCtx(body: Record<string, unknown>): HandlerCtx {
  return {
    sendError: () => undefined,
    readRequestBody: async () => JSON.stringify(body),
    checkFilePathPermission: async () => ({ allowed: true }),
    broadcastEvent: () => undefined,
  };
}

describe('PATCH /v1/sessions/:id/meta security_tier', () => {
  test('workspace 档写成 auto-local + default 并返回 preset', async () => {
    const out = makeRes();
    await handleUpdateSessionMeta(
      makeCtx({ security_tier: 'workspace' }),
      makeReq(),
      out.res,
      's-1'
    );
    expect(out.status()).toBe(200);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]!.approvalMode).toBe('auto-local');
    expect(updateCalls[0]!.permissionMode).toBe('default');
    expect(updateCalls[0]!.sandboxPermissionLevel).toBe('standard');
    const parsed = JSON.parse(out.body()) as {
      success: boolean;
      security_preset: { permissionLevel: string; sandboxEnabled: boolean };
    };
    expect(parsed.success).toBe(true);
    expect(parsed.security_preset.permissionLevel).toBe('standard');
    expect(parsed.security_preset.sandboxEnabled).toBe(true);
  });

  test('ask 档写成 ask + plan', async () => {
    const out = makeRes();
    await handleUpdateSessionMeta(
      makeCtx({ security_tier: 'ask' }),
      makeReq(),
      out.res,
      's-1'
    );
    expect(out.status()).toBe(200);
    expect(updateCalls[0]!.approvalMode).toBe('ask');
    expect(updateCalls[0]!.permissionMode).toBe('plan');
    expect(updateCalls[0]!.sandboxPermissionLevel).toBe('standard');
  });

  test('full 档写成 bypass + full（沙箱仍启用）', async () => {
    const out = makeRes();
    await handleUpdateSessionMeta(
      makeCtx({ security_tier: 'full' }),
      makeReq(),
      out.res,
      's-1'
    );
    expect(out.status()).toBe(200);
    expect(updateCalls[0]!.permissionMode).toBe('bypass');
    expect(updateCalls[0]!.sandboxPermissionLevel).toBe('full');
    const parsed = JSON.parse(out.body()) as {
      security_preset: { permissionLevel: string; sandboxEnabled: boolean };
    };
    expect(parsed.security_preset.permissionLevel).toBe('full');
    expect(parsed.security_preset.sandboxEnabled).toBe(true);
  });

  test('非法档位 ⇒ 400，且不落库', async () => {
    const out = makeRes();
    await handleUpdateSessionMeta(
      makeCtx({ security_tier: 'root' }),
      makeReq(),
      out.res,
      's-1'
    );
    expect(out.status()).toBe(400);
    expect(updateCalls).toHaveLength(0);
  });

  test('与显式 approval_mode / permission_mode 混用 ⇒ 400', async () => {
    for (const body of [
      { security_tier: 'workspace', approval_mode: 'ask' },
      { security_tier: 'workspace', permission_mode: 'plan' },
    ]) {
      const out = makeRes();
      await handleUpdateSessionMeta(makeCtx(body), makeReq(), out.res, 's-1');
      expect(out.status()).toBe(400);
      expect(updateCalls).toHaveLength(0);
    }
  });
});
