/**
 * Issue #1343: 回收站 Markdown 条目 originalPath 必须为规范化 Markdown 路径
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

function writeTrashItem(trashId: string, originalPath: string): string {
  const trashFilePath = join(trashDir, `${trashId}.md`);
  writeFileSync(trashFilePath, '# trashed content', 'utf8');
  writeFileSync(
    join(trashDir, `${trashId}.json`),
    JSON.stringify({
      trashId,
      format: 'markdown',
      title: trashId,
      originalPath,
      trashFilePath,
      deletedAt: new Date().toISOString(),
    }),
    'utf8'
  );
  return trashFilePath;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-trash-md-path-'));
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

describe('回收站 Markdown 路径校验 (#1343)', () => {
  it('非 Markdown 后缀 / 未规范化 originalPath 返回 400 且不创建目标', async () => {
    const badExtPath = join(notesDir, 'evil.txt');
    const badExtTrashFile = writeTrashItem('bad-ext', badExtPath);
    const badExt = createRes();
    await handlers.handleRestoreNotebookTrash(
      createReq({ trashId: 'bad-ext' }),
      badExt.res
    );
    expect(badExt.read().status).toBe(400);
    expect(existsSync(badExtPath)).toBe(false);
    expect(existsSync(badExtTrashFile)).toBe(true);

    const unresolvedPath = `${notesDir}${sep}sub${sep}..${sep}evil.md`;
    const badNormTrashFile = writeTrashItem('bad-norm', unresolvedPath);
    const badNorm = createRes();
    await handlers.handleRestoreNotebookTrash(
      createReq({ trashId: 'bad-norm' }),
      badNorm.res
    );
    expect(badNorm.read().status).toBe(400);
    expect(existsSync(join(notesDir, 'evil.md'))).toBe(false);
    expect(existsSync(badNormTrashFile)).toBe(true);
  });
});
