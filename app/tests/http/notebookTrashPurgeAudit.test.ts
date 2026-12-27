/**
 * Issue #1169: 清空回收站记录审计并清理损坏元数据/孤儿文件
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
let trashDir: string;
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-trash-purge-audit-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  trashDir = join(notesDir, '.trash');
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

describe('清空回收站审计与残缺清理 (#1169)', () => {
  it('清空写入审计、清理损坏元数据/孤儿文件且不触碰外部文件', async () => {
    const createResObj = createRes();
    await handlers.handleCreateNotebook(
      createReq({ title: '清空审计笔记', content: 'body' }),
      createResObj.res
    );
    const created = createResObj.read().body.notebook as { id: string };
    const deleteRes = createRes();
    await handlers.handleDeleteNotebook(
      createReq({}),
      deleteRes.res,
      created.id
    );
    expect(deleteRes.read().status).toBe(200);

    const outsideFile = join(root, 'outside-keep.md');
    writeFileSync(outsideFile, 'keep-me', 'utf8');
    writeFileSync(join(trashDir, 'corrupt.json'), '{}', 'utf8');
    writeFileSync(join(trashDir, 'orphan.md'), '# orphan', 'utf8');
    writeFileSync(
      join(trashDir, 'evil.json'),
      JSON.stringify({
        trashId: 'evil',
        format: 'markdown',
        title: 'evil',
        originalPath: join(notesDir, 'evil.md'),
        trashFilePath: outsideFile,
        deletedAt: new Date().toISOString(),
      }),
      'utf8'
    );

    const auditBefore = createRes();
    await handlers.handleListNoteAudit(
      createReq({}),
      auditBefore.res,
      '/v1/notebooks/audit?limit=500'
    );
    const beforeEntries = (auditBefore.read().body.entries ?? []) as Array<{
      action?: string;
      target?: { title?: string };
    }>;

    const purgeRes = createRes();
    await handlers.handlePurgeNotebookTrash(createReq({}), purgeRes.res);
    const purgeBody = purgeRes.read();
    expect(purgeBody.status).toBe(200);
    expect(purgeBody.body.purged).toBe(1);
    expect(existsSync(trashDir) ? readdirSync(trashDir) : []).toEqual([]);
    expect(existsSync(outsideFile)).toBe(true);
    expect(readFileSync(outsideFile, 'utf8')).toBe('keep-me');

    const auditAfter = createRes();
    await handlers.handleListNoteAudit(
      createReq({}),
      auditAfter.res,
      '/v1/notebooks/audit?limit=500'
    );
    const afterEntries = (auditAfter.read().body.entries ?? []) as Array<{
      action?: string;
      target?: { title?: string };
    }>;
    expect(afterEntries.length).toBeGreaterThan(beforeEntries.length);
    expect(
      afterEntries.some(
        (entry) =>
          entry.action === 'purge-trash' &&
          entry.target?.title === '清空审计笔记'
      )
    ).toBe(true);
  });
});
