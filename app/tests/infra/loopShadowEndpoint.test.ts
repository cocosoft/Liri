/**
 * `GET /v1/agents/loops/shadow` 契约（P3-3，2026-12-03）
 *
 * 锁定：返回 `{ mode, entries }`；`limit` 生效；台账文件不存在 ⇒ 空数组（非错误）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import type http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleListLoopShadow } from '@modules/infrastructure/http/handlers/agent-control-handlers';
import { recordLoopShadow } from '@openliri/infra/system/loopShadow';

const dir = mkdtempSync(join(tmpdir(), 'loop-shadow-endpoint-'));
const shadowFile = join(dir, 'shadow.jsonl');
const prevMode = process.env.LOOP_SHADOW;
const prevFile = process.env.LOOP_SHADOW_FILE;

afterAll(() => {
  if (prevMode === undefined) delete process.env.LOOP_SHADOW;
  else process.env.LOOP_SHADOW = prevMode;
  if (prevFile === undefined) delete process.env.LOOP_SHADOW_FILE;
  else process.env.LOOP_SHADOW_FILE = prevFile;
  rmSync(dir, { recursive: true, force: true });
});

function makeRes(): { res: http.ServerResponse; result: () => unknown } {
  let status = 0;
  let body = '';
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk: string) {
      body = chunk;
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    result: () => ({ status, body: body ? JSON.parse(body) : null }),
  };
}

describe('GET /v1/agents/loops/shadow', () => {
  it('返回 mode 与最近 limit 条记录', async () => {
    process.env.LOOP_SHADOW = 'observe';
    process.env.LOOP_SHADOW_FILE = shadowFile;
    await recordLoopShadow(
      { at: 1, loopType: 'cron', loopKey: 'a', triggerKind: 'schedule' },
      { file: shadowFile }
    );
    await recordLoopShadow(
      { at: 2, loopType: 'selfwake', loopKey: 'b', triggerKind: 'self_wake' },
      { file: shadowFile }
    );

    const { res, result } = makeRes();
    await handleListLoopShadow(
      { sendError: () => undefined } as never,
      { url: '/v1/agents/loops/shadow?limit=1' } as http.IncomingMessage,
      res
    );

    const { status, body } = result() as {
      status: number;
      body: { mode: string; entries: Array<{ loopKey: string }> };
    };
    expect(status).toBe(200);
    expect(body.mode).toBe('observe');
    expect(body.entries.map((entry) => entry.loopKey)).toEqual(['b']);
  });

  it('台账文件不存在 ⇒ 空数组且 mode=off', async () => {
    delete process.env.LOOP_SHADOW;
    process.env.LOOP_SHADOW_FILE = join(dir, 'missing.jsonl');

    const { res, result } = makeRes();
    await handleListLoopShadow(
      { sendError: () => undefined } as never,
      { url: '/v1/agents/loops/shadow' } as http.IncomingMessage,
      res
    );

    const { status, body } = result() as {
      status: number;
      body: { mode: string; entries: unknown[] };
    };
    expect(status).toBe(200);
    expect(body.mode).toBe('off');
    expect(body.entries).toEqual([]);
  });
});
