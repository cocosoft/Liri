/**
 * Issue #1288: 笔记路由非法 percent-encoding 应返回 400，前缀路径不应误匹配
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { notebookManager } from '@openliri/tool-code';
import { dispatchNotebookRoutes } from '../../src/infrastructure/http/handlers/routes/notebook-routes';

let root: string;

function createReq(
  method: string,
  url: string,
  jsonBody?: unknown
): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method,
    url,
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

async function dispatch(
  method: string,
  url: string,
  body?: unknown
): Promise<{
  handled: boolean;
  status: number;
  body: Record<string, unknown>;
}> {
  const { res, read } = createRes();
  let handled = false;
  let threw: unknown;
  try {
    handled = await dispatchNotebookRoutes(
      createReq(method, url, body),
      res,
      url
    );
  } catch (err) {
    threw = err;
  }
  expect(threw).toBeUndefined();
  return { handled, status: read().status, body: read().body };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-routes-robust-'));
  setUserDataDirOverride(root);
  const notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('笔记路由解码与边界匹配 (#1288)', () => {
  it('非法 percent-encoding 返回 400 且不抛 URIError', async () => {
    const cases: Array<[string, string]> = [
      ['GET', '/v1/notebooks/%E0%A4%A'],
      ['DELETE', '/v1/notebooks/trash/%E0%A4%A'],
      ['POST', '/v1/notebooks/x%ZZ/rename'],
      ['POST', '/v1/notebooks/x%ZZ/move'],
      ['GET', '/v1/notebooks/x%ZZ/snapshots'],
      ['POST', '/v1/notebooks/x%ZZ/snapshots/y%ZZ/restore'],
    ];
    for (const [method, url] of cases) {
      const result = await dispatch(method, url, {});
      expect({
        method,
        url,
        handled: result.handled,
        status: result.status,
      }).toEqual({
        method,
        url,
        handled: true,
        status: 400,
      });
    }
  });

  it('digest/search/audit 前缀路径不再误匹配，合法查询仍正常', async () => {
    for (const url of [
      '/v1/notebooks/digest-extra',
      '/v1/notebooks/search-extra',
      '/v1/notebooks/audit-extra',
    ]) {
      const result = await dispatch('GET', url);
      expect({ url, status: result.status }).toEqual({ url, status: 404 });
    }

    for (const url of [
      '/v1/notebooks/digest?limit=10',
      '/v1/notebooks/search?q=needle&limit=10',
      '/v1/notebooks/audit?limit=10',
    ]) {
      const result = await dispatch('GET', url);
      expect({ url, handled: result.handled, status: result.status }).toEqual({
        url,
        handled: true,
        status: 200,
      });
    }
  });
});
