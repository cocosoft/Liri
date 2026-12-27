/**
 * Issue #1330: 搜索接口应应用 offset 分页偏移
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

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-search-offset-'));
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

describe('搜索 offset 分页 (#1330)', () => {
  it('limit 与 offset 分页结果不重叠且并集完整', async () => {
    for (let i = 0; i < 5; i++) {
      const created = createRes();
      await handlers.handleCreateNotebook(
        createReq('POST', '/v1/notebooks', {
          title: `offset-needle-${i}`,
          content: `needle body ${i}`,
        }),
        created.res
      );
      expect(created.read().status).toBe(200);
    }

    const search = async (query: string): Promise<string[]> => {
      const url = `/v1/notebooks/search?${query}`;
      const result = createRes();
      await handlers.handleSearchNotebooks(
        createReq('GET', url),
        result.res,
        url
      );
      expect(result.read().status).toBe(200);
      return ((result.read().body.notes ?? []) as Array<{ title: string }>).map(
        (note) => note.title
      );
    };

    const page1 = await search('q=needle&limit=2');
    const page2 = await search('q=needle&limit=2&offset=2');
    const page3 = await search('q=needle&limit=2&offset=4');

    expect(page1).toHaveLength(2);
    expect(page2).toHaveLength(2);
    expect(page3).toHaveLength(1);
    expect(page1.filter((title) => page2.includes(title))).toEqual([]);
    expect(new Set([...page1, ...page2, ...page3]).size).toBe(5);
    for (const title of [...page1, ...page2, ...page3]) {
      expect(title.startsWith('offset-needle-')).toBe(true);
    }
  });
});
