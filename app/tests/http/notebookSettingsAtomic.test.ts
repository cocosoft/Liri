/**
 * Issue #1204: 自动沉淀设置更新必须先全部校验再写入
 */
import { describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import { getConfigManager } from '@openliri/infra/config';
import * as handlers from '../../src/infrastructure/http/handlers/notebook-handlers';

function createReq(jsonBody: unknown): http.IncomingMessage {
  const payload = JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'PUT',
    url: '/v1/notebooks/settings',
    headers: {},
    on: (event: string, cb: (arg?: unknown) => void) => {
      (listeners[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const handler of listeners['data'] ?? [])
            handler(Buffer.from(payload));
          for (const handler of listeners['end'] ?? []) handler();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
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
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
    res,
  };
}

describe('自动沉淀设置更新原子性 (#1204)', () => {
  it('混合非法字段返回 400 且不写入任何配置，合法组合写入全部字段', async () => {
    const manager = getConfigManager();
    const getSpy = spyOn(manager, 'getValue').mockImplementation(
      ((_key: string, def?: unknown) => def) as never
    );
    const setSpy = spyOn(manager, 'setConfigValue').mockImplementation(
      (() => undefined) as never
    );
    try {
      const invalidBodies = [
        { enabled: true, maxNotes: 0 },
        { useLlm: true, maxNotes: 1001 },
        { enabled: true, useLlm: 'yes' },
        { enabled: true, maxNotes: 1.5 },
      ];
      for (const autoCapture of invalidBodies) {
        const r = createRes();
        await handlers.handleUpdateNotebookSettings(
          createReq({ autoCapture }),
          r.res
        );
        expect({ autoCapture, status: r.read().status }).toEqual({
          autoCapture,
          status: 400,
        });
      }
      expect(setSpy).not.toHaveBeenCalled();

      const ok = createRes();
      await handlers.handleUpdateNotebookSettings(
        createReq({
          autoCapture: { enabled: true, useLlm: true, maxNotes: 20 },
        }),
        ok.res
      );
      const body = ok.read();
      expect(body.status).toBe(200);
      expect(setSpy).toHaveBeenCalledTimes(3);
      expect(setSpy).toHaveBeenCalledWith('notes.autoCapture.enabled', true);
      expect(setSpy).toHaveBeenCalledWith('notes.autoCapture.useLlm', true);
      expect(setSpy).toHaveBeenCalledWith('notes.autoCapture.maxNotes', 20);
      expect(body.body.settings).toEqual({
        autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
      });
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });
});
