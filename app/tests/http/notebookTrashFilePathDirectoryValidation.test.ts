/**
 * Issue #1685: 回收站 trashFilePath 不得指向 .trash 根目录或目录
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test';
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
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-trash-file-path-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  trashDir = join(notesDir, '.trash');
  mkdirSync(trashDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
});

afterEach(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

function writeMeta(
  trashId: string,
  originalName: string,
  trashFilePath: string
): void {
  writeFileSync(
    join(trashDir, `${trashId}.json`),
    JSON.stringify({
      trashId,
      format: 'markdown',
      title: trashId,
      originalPath: join(notesDir, originalName),
      trashFilePath,
      deletedAt: new Date().toISOString(),
    }),
    'utf8'
  );
}

describe('回收站 trashFilePath 目录校验 (#1685)', () => {
  it('trashFilePath 为 .trash 根目录时恢复返回 4xx 且不移动回收站', async () => {
    const trashId = 'root-point';
    writeMeta(trashId, 'restored.md', trashDir);
    const restoredPath = join(notesDir, 'restored.md');
    const r = createRes();
    await handlers.handleRestoreNotebookTrash(createReq({ trashId }), r.res);
    const status = r.read().status;
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(existsSync(restoredPath)).toBe(false);
    expect(existsSync(trashDir)).toBe(true);
  });

  it('trashFilePath 为 .trash 内目录时恢复返回 4xx 且不移除条目', async () => {
    const trashId = 'dir-point';
    const dirPath = join(trashDir, `${trashId}.md`);
    mkdirSync(dirPath);
    writeMeta(trashId, 'restored-dir.md', dirPath);
    const restoredPath = join(notesDir, 'restored-dir.md');
    const r = createRes();
    await handlers.handleRestoreNotebookTrash(createReq({ trashId }), r.res);
    const status = r.read().status;
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(existsSync(restoredPath)).toBe(false);
    expect(existsSync(dirPath)).toBe(true);
    expect(existsSync(join(trashDir, `${trashId}.json`))).toBe(true);
  });
});
