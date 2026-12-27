/**
 * Issue #978: 笔记移动接口必须拒绝绝对路径/盘符 folder，只接受根相对子目录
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

async function noteIdForPath(filePath: string): Promise<string> {
  const r = createRes();
  await handlers.handleListNotebooks(createReq({}), r.res);
  const notebooks = (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
  }>;
  return notebooks.find((n) => n.path === filePath)!.id;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-move-folder-'));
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

describe('笔记移动 folder 路径校验 (#978)', () => {
  it('拒绝绝对路径与盘符路径且不移动文件，相对嵌套目录仍可移动', async () => {
    const srcPath = join(notesDir, 'move-src.md');
    writeFileSync(srcPath, '# move me', 'utf8');
    const id = await noteIdForPath(srcPath);

    for (const folder of ['C:/tmp/x', '/tmp/x', '\\\\server\\share', 'C:foo']) {
      const r = createRes();
      await handlers.handleMoveNotebook(createReq({ folder }), r.res, id);
      expect({ folder, status: r.read().status }).toEqual({
        folder,
        status: 400,
      });
      expect(existsSync(srcPath)).toBe(true);
    }

    const okRes = createRes();
    await handlers.handleMoveNotebook(
      createReq({ folder: '工作/项目' }),
      okRes.res,
      id
    );
    const body = okRes.read();
    expect(body.status).toBe(200);
    const movedPath = (body.body.notebook as { path: string }).path;
    expect(movedPath).toBe(join(notesDir, '工作', '项目', 'move-src.md'));
    expect(existsSync(movedPath)).toBe(true);
    expect(existsSync(srcPath)).toBe(false);
  });
});
