/**
 * Issue #1339: 列表接口 offset 未传 limit 时也应生效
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
let handlers: Handlers;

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

async function list(url: string): Promise<{
  status: number;
  titles: string[];
  total: number;
}> {
  const { res, read } = createRes();
  await handlers.handleListNotebooks(createReq('GET', url), res);
  const result = read();
  const notebooks = (result.body.notebooks ?? []) as Array<{ title: string }>;
  return {
    status: result.status,
    titles: notebooks.map((note) => note.title),
    total: Number(result.body.total ?? 0),
  };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-list-offset-'));
  setUserDataDirOverride(root);
  const notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('列表 offset 分页 (#1339)', () => {
  it('offset 在未传 limit 时跳过前 N 条，total 保持总数', async () => {
    for (let i = 0; i < 5; i++) {
      const created = createRes();
      await handlers.handleCreateNotebook(
        createReq('POST', '/v1/notebooks', {
          title: `list-offset-${i}`,
          content: `${i}`,
        }),
        created.res
      );
      expect(created.read().status).toBe(200);
    }

    const all = await list('/v1/notebooks');
    expect(all.status).toBe(200);
    expect(all.titles).toHaveLength(5);
    expect(all.total).toBe(5);

    const offsetOnly = await list('/v1/notebooks?offset=2');
    expect(offsetOnly.status).toBe(200);
    expect(offsetOnly.titles).toHaveLength(3);
    expect(offsetOnly.total).toBe(5);
    expect(offsetOnly.titles).toEqual(all.titles.slice(2));

    const offsetLimit = await list('/v1/notebooks?offset=2&limit=2');
    expect(offsetLimit.titles).toEqual(all.titles.slice(2, 4));

    const outOfRange = await list('/v1/notebooks?offset=10');
    expect(outOfRange.titles).toEqual([]);
    expect(outOfRange.total).toBe(5);
  });
});
