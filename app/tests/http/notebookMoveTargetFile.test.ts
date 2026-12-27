/**
 * Issue #1168: 移动目标文件夹位置为普通文件时返回 409 而非 500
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

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-move-target-file-'));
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

describe('笔记移动目标为普通文件 (#1168)', () => {
  it('目标文件夹位置为文件或其子路径时返回 409 且源文件不变', async () => {
    const srcPath = join(notesDir, 'move-block-src.md');
    writeFileSync(srcPath, '# move block', 'utf8');
    writeFileSync(join(notesDir, 'blocker'), 'plain file', 'utf8');

    const listRes = createRes();
    await handlers.handleListNotebooks(createReq({}), listRes.res);
    const id = (
      (listRes.read().body.notebooks ?? []) as Array<{
        id: string;
        path?: string;
      }>
    ).find((n) => n.path === srcPath)!.id;

    for (const folder of ['blocker', 'blocker/sub']) {
      const r = createRes();
      await handlers.handleMoveNotebook(createReq({ folder }), r.res, id);
      expect({ folder, status: r.read().status }).toEqual({
        folder,
        status: 409,
      });
      expect(existsSync(srcPath)).toBe(true);
      expect(readFileSync(srcPath, 'utf8')).toBe('# move block');
    }
  });
});
