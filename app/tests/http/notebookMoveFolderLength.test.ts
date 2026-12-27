/**
 * Issue #1255: 移动 folder 超长应返回 400 而非 404 ENOENT
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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

function createReq(jsonBody: unknown): http.IncomingMessage {
  const payload = JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/notebooks/x/move',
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

async function idForPath(filePath: string): Promise<string> {
  const r = createRes();
  await handlers.handleListNotebooks(createReq({}), r.res);
  const notebooks = (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
  }>;
  return notebooks.find((n) => n.path === filePath)!.id;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-move-folder-length-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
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

describe('笔记移动文件夹长度校验 (#1255)', () => {
  it('单段/总长超限返回 400 且不移动文件，正常嵌套目录仍成功', async () => {
    const srcPath = join(notesDir, 'folder-len-src.md');
    writeFileSync(srcPath, '# folder length', 'utf8');
    const id = await idForPath(srcPath);

    for (const folder of [
      '长'.repeat(300),
      ['a'.repeat(80), 'b'.repeat(80), 'c'.repeat(80)].join('/'),
    ]) {
      const r = createRes();
      await handlers.handleMoveNotebook(createReq({ folder }), r.res, id);
      expect(r.read().status).toBe(400);
      expect(existsSync(srcPath)).toBe(true);
    }

    const okRes = createRes();
    await handlers.handleMoveNotebook(
      createReq({ folder: '工作/子目录' }),
      okRes.res,
      id
    );
    expect(okRes.read().status).toBe(200);
    const movedPath = join(notesDir, '工作', '子目录', 'folder-len-src.md');
    expect(existsSync(movedPath)).toBe(true);
    expect(existsSync(srcPath)).toBe(false);
  });
});
