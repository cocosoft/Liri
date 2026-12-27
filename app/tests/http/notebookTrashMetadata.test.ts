/**
 * Issue #1055: 回收站元数据必须校验结构/路径，损坏条目不得使列表 500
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-trash-meta-'));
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

describe('回收站元数据校验 (#1055)', () => {
  it('损坏/篡改元数据被跳过，恢复/清除返回 4xx 且不删除外部文件', async () => {
    const createResObj = createRes();
    await handlers.handleCreateNotebook(
      createReq({ title: '有效回收站笔记', content: 'valid body' }),
      createResObj.res
    );
    expect(createResObj.read().status).toBe(200);
    const created = createResObj.read().body.notebook as { id: string };
    const delRes = createRes();
    await handlers.handleDeleteNotebook(createReq({}), delRes.res, created.id);
    expect(delRes.read().status).toBe(200);

    const outsideFile = join(root, 'outside-secret.md');
    writeFileSync(outsideFile, 'keep-outside', 'utf8');
    writeFileSync(join(trashDir, 'corrupt-empty.json'), '{}', 'utf8');
    writeFileSync(join(trashDir, 'corrupt-syntax.json'), '{not-json', 'utf8');
    writeFileSync(
      join(trashDir, 'corrupt-mismatch.json'),
      JSON.stringify({
        trashId: 'other-id',
        format: 'markdown',
        title: 'mismatch',
        originalPath: join(notesDir, 'mismatch.md'),
        trashFilePath: join(trashDir, 'mismatch.md'),
        deletedAt: new Date().toISOString(),
      }),
      'utf8'
    );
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

    const listRes = createRes();
    await handlers.handleListNotebookTrash(createReq({}), listRes.res);
    const listBody = listRes.read();
    expect(listBody.status).toBe(200);
    const items = (listBody.body.trash ?? []) as Array<{
      trashId: string;
      title: string;
    }>;
    expect(items.map((item) => item.title)).toEqual(['有效回收站笔记']);

    for (const badId of [
      'corrupt-empty',
      'corrupt-syntax',
      'corrupt-mismatch',
    ]) {
      const restoreRes = createRes();
      await handlers.handleRestoreNotebookTrash(
        createReq({ trashId: badId }),
        restoreRes.res
      );
      const status = restoreRes.read().status;
      expect({ badId, status }).toEqual({
        badId,
        status: expect.any(Number),
      });
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);

      const purgeRes = createRes();
      await handlers.handlePurgeNotebookTrash(
        createReq({}),
        purgeRes.res,
        badId
      );
      const purgeStatus = purgeRes.read().status;
      expect(purgeStatus).toBeGreaterThanOrEqual(400);
      expect(purgeStatus).toBeLessThan(500);
    }

    const purgeEvil = createRes();
    await handlers.handlePurgeNotebookTrash(
      createReq({}),
      purgeEvil.res,
      'evil'
    );
    const evilStatus = purgeEvil.read().status;
    expect(evilStatus).toBeGreaterThanOrEqual(400);
    expect(evilStatus).toBeLessThan(500);
    expect(existsSync(outsideFile)).toBe(true);

    const purgeAll = createRes();
    await handlers.handlePurgeNotebookTrash(createReq({}), purgeAll.res);
    const purgeAllBody = purgeAll.read();
    expect(purgeAllBody.status).toBe(200);
    expect(purgeAllBody.body.purged).toBe(1);
    expect(existsSync(outsideFile)).toBe(true);

    const listAfter = createRes();
    await handlers.handleListNotebookTrash(createReq({}), listAfter.res);
    expect(listAfter.read().status).toBe(200);
    expect((listAfter.read().body.trash ?? []) as unknown[]).toHaveLength(0);
  });

  it('notebook 回收站条目 originalPath 越界时拒绝恢复且保留回收站文件', async () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), 'liri-trash-outside-'));
    try {
      mkdirSync(trashDir, { recursive: true });
      const trashFile = join(trashDir, 'badnb.ipynb');
      writeFileSync(trashFile, '{}', 'utf8');
      const outsideTarget = join(outsideRoot, 'escaped.ipynb');
      writeFileSync(
        join(trashDir, 'badnb.json'),
        JSON.stringify({
          trashId: 'badnb',
          format: 'notebook',
          title: 'badnb',
          originalPath: outsideTarget,
          trashFilePath: trashFile,
          deletedAt: new Date().toISOString(),
        }),
        'utf8'
      );

      const restoreRes = createRes();
      await handlers.handleRestoreNotebookTrash(
        createReq({ trashId: 'badnb' }),
        restoreRes.res
      );
      const status = restoreRes.read().status;
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
      expect(existsSync(outsideTarget)).toBe(false);
      expect(existsSync(trashFile)).toBe(true);
    } finally {
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });
});
