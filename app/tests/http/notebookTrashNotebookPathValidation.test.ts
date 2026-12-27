/**
 * Issue #1360: 回收站 notebook 条目 originalPath 必须为规范化绝对路径
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import { sep } from 'node:path';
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
let trashDir: string;
let handlers: Handlers;

function createReq(jsonBody: unknown): http.IncomingMessage {
  const payload = JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/notebooks/trash/restore',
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-trash-nb-path-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  trashDir = join(notesDir, '.trash');
  mkdirSync(trashDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('回收站 Notebook 路径规范化校验 (#1360)', () => {
  it('originalPath 含 .. 未规范化时恢复返回 400 且不创建目标', async () => {
    const trashId = 'badnb-norm';
    const originalPath = `${notesDir}${sep}sub${sep}..${sep}restored.ipynb`;
    const trashFilePath = join(trashDir, `${trashId}.ipynb`);
    writeFileSync(
      trashFilePath,
      JSON.stringify({
        cells: [
          {
            cell_type: 'markdown',
            metadata: {},
            source: ['hi'],
          },
        ],
        metadata: { liriNote: true },
        nbformat: 4,
        nbformat_minor: 5,
      }),
      'utf8'
    );
    writeFileSync(
      join(trashDir, `${trashId}.json`),
      JSON.stringify({
        trashId,
        format: 'notebook',
        title: 'bad',
        originalPath,
        trashFilePath,
        notebookId: 'nb-1',
        deletedAt: new Date().toISOString(),
      }),
      'utf8'
    );

    const restore = createRes();
    await handlers.handleRestoreNotebookTrash(
      createReq({ trashId }),
      restore.res
    );
    expect(restore.read().status).toBe(400);
    expect(existsSync(join(notesDir, 'restored.ipynb'))).toBe(false);
    expect(existsSync(trashFilePath)).toBe(true);
  });
});
