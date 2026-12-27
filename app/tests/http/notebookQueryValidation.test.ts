/**
 * Issue #1170: 笔记列表/搜索/摘要/审计的 limit/offset 必须严格校验整数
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

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let notesDir: string;
let handlers: Handlers;

function createReq(url: string, jsonBody?: unknown): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'GET',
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

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-query-validation-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');

  const create = createRes();
  await handlers.handleCreateNotebook(
    createReq('/v1/notebooks', {
      title: '查询校验笔记',
      content: 'query body',
    }),
    create.res
  );
  expect(create.read().status).toBe(200);
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('笔记分页查询参数整数校验 (#1170)', () => {
  it('列表 limit/offset 非法值返回 400，合法分页 200', async () => {
    for (const url of [
      '/v1/notebooks?limit=1.5',
      '/v1/notebooks?limit=0.5',
      '/v1/notebooks?offset=1.9',
      '/v1/notebooks?limit=abc',
      '/v1/notebooks?offset=-1',
      '/v1/notebooks?offset=1.5',
    ]) {
      const r = createRes();
      await handlers.handleListNotebooks(createReq(url, {}), r.res);
      expect({ url, status: r.read().status }).toEqual({ url, status: 400 });
    }
    const ok = createRes();
    await handlers.handleListNotebooks(
      createReq('/v1/notebooks?limit=1&offset=0', {}),
      ok.res
    );
    expect(ok.read().status).toBe(200);
  });

  it('搜索 limit 非法值返回 400，合法值 200', async () => {
    for (const url of [
      '/v1/notebooks/search?q=校验&limit=1.5',
      '/v1/notebooks/search?q=校验&limit=0',
      '/v1/notebooks/search?q=校验&limit=abc',
    ]) {
      const r = createRes();
      await handlers.handleSearchNotebooks(createReq(url, {}), r.res, url);
      expect({ url, status: r.read().status }).toEqual({ url, status: 400 });
    }
    const ok = createRes();
    await handlers.handleSearchNotebooks(
      createReq('/v1/notebooks/search?q=校验&limit=1', {}),
      ok.res,
      '/v1/notebooks/search?q=校验&limit=1'
    );
    expect(ok.read().status).toBe(200);
  });

  it('摘要 limit 非法值返回 400，合法值 200', async () => {
    for (const url of [
      '/v1/notebooks/digest?limit=5abc',
      '/v1/notebooks/digest?limit=0',
      '/v1/notebooks/digest?limit=-2',
      '/v1/notebooks/digest?limit=1.5',
    ]) {
      const r = createRes();
      await handlers.handleGetNotebookDigest(createReq(url, {}), r.res);
      expect({ url, status: r.read().status }).toEqual({ url, status: 400 });
    }
    const ok = createRes();
    await handlers.handleGetNotebookDigest(
      createReq('/v1/notebooks/digest?limit=10', {}),
      ok.res
    );
    expect(ok.read().status).toBe(200);
  });

  it('审计 limit 非法值返回 400，合法值 200', async () => {
    for (const url of [
      '/v1/notebooks/audit?limit=1.5',
      '/v1/notebooks/audit?limit=0',
      '/v1/notebooks/audit?limit=abc',
    ]) {
      const r = createRes();
      await handlers.handleListNoteAudit(createReq(url, {}), r.res, url);
      expect({ url, status: r.read().status }).toEqual({ url, status: 400 });
    }
    const ok = createRes();
    await handlers.handleListNoteAudit(
      createReq('/v1/notebooks/audit?limit=10', {}),
      ok.res,
      '/v1/notebooks/audit?limit=10'
    );
    expect(ok.read().status).toBe(200);
  });
});
