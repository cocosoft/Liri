/**
 * Issue #1604: 移动到同目录不同大小写路径不应误报 409
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

function createReq(jsonBody?: unknown): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/notebooks',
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-move-case-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(join(notesDir, 'Work'), { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('移动同目录大小写 (#1604)', () => {
  it('Work/note.md 移动到 work 返回 200 且保留内容', async () => {
    const oldPath = join(notesDir, 'Work', 'note.md');
    writeFileSync(oldPath, '# case move body', 'utf8');
    const list = createRes();
    await handlers.handleListNotebooks(createReq(), list.res);
    const notebooks = (list.read().body.notebooks ?? []) as Array<{
      id: string;
      path?: string;
    }>;
    const id = notebooks.find((n) => n.path === oldPath)!.id;

    const moved = createRes();
    await handlers.handleMoveNotebook(
      createReq({ folder: 'work' }),
      moved.res,
      id
    );
    expect(moved.read().status).toBe(200);
    const lowerPath = join(notesDir, 'work', 'note.md');
    const finalPath = existsSync(oldPath)
      ? oldPath
      : existsSync(lowerPath)
        ? lowerPath
        : null;
    expect(finalPath).not.toBeNull();
    expect(readFileSync(finalPath!, 'utf8')).toBe('# case move body');
  });
});
