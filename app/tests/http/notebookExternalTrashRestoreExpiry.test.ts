/**
 * Issue #1385: 外部 Markdown 回收站条目在授权过期后仍可通过 signed id 证明恢复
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
import { __expireMarkdownGrantsForTest } from '../../src/infrastructure/http/handlers/notebook-store';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let notesDir: string;
let externalDir: string;
let trashDir: string;
let handlers: Handlers;

function createReq(url: string, jsonBody?: unknown): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: jsonBody === undefined ? 'GET' : 'POST',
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-external-trash-restore-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  trashDir = join(notesDir, '.trash');
  externalDir = join(root, 'external');
  mkdirSync(trashDir, { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('外部 Markdown 回收站授权过期恢复 (#1385)', () => {
  it('授权过期后凭借回收站 signed id 可恢复外部文件', async () => {
    const externalPath = join(externalDir, 'outside.md');
    writeFileSync(externalPath, '# outside\n\nrestore body', 'utf8');
    const opened = createRes();
    await handlers.handleOpenMarkdown(
      createReq('/v1/notebooks/open-md', { path: externalPath }),
      opened.res
    );
    const id = (opened.read().body.notebook as { id: string }).id;

    const deleted = createRes();
    await handlers.handleDeleteNotebook(
      createReq('/v1/notebooks/x'),
      deleted.res,
      id
    );
    const trashId = deleted.read().body.trashId as string;
    expect(existsSync(externalPath)).toBe(false);

    __expireMarkdownGrantsForTest();
    const restored = createRes();
    await handlers.handleRestoreNotebookTrash(
      createReq('/v1/notebooks/trash/restore', { trashId }),
      restored.res
    );
    expect(restored.read().status).toBe(200);
    expect(existsSync(externalPath)).toBe(true);
    expect(readFileSync(externalPath, 'utf8')).toContain('restore body');
  });

  it('篡改 meta 缺失 notebookId 的外部路径恢复返回 4xx 且不创建目标', async () => {
    const trashId = 'tampered-external';
    const targetPath = join(externalDir, 'forged.md');
    const trashFilePath = join(trashDir, `${trashId}.md`);
    writeFileSync(trashFilePath, '# forged', 'utf8');
    writeFileSync(
      join(trashDir, `${trashId}.json`),
      JSON.stringify({
        trashId,
        format: 'markdown',
        title: 'forged',
        originalPath: targetPath,
        trashFilePath,
        deletedAt: new Date().toISOString(),
      }),
      'utf8'
    );

    const restore = createRes();
    await handlers.handleRestoreNotebookTrash(
      createReq('/v1/notebooks/trash/restore', { trashId }),
      restore.res
    );
    expect(restore.read().status).toBeGreaterThanOrEqual(400);
    expect(restore.read().status).toBeLessThan(500);
    expect(existsSync(targetPath)).toBe(false);
    expect(existsSync(trashFilePath)).toBe(true);
  });
});
