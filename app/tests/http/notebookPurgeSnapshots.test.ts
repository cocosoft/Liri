/**
 * Issue #1340: 永久删除回收站条目后应清理对应快照目录
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

function createReq(
  method: string,
  url: string,
  jsonBody?: unknown
): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method,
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

async function snapshotStats(): Promise<number> {
  const { res, read } = createRes();
  await handlers.handleListNotebookStats(
    createReq('GET', '/v1/notebooks/stats'),
    res
  );
  const stats = read().body.stats as { snapshots: number };
  return stats.snapshots;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-purge-snapshots-'));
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

describe('永久删除回收站条目清理快照 (#1340)', () => {
  it('单条清除与清空回收站均移除对应快照目录', async () => {
    // 笔记：创建 + 更新生成快照
    const created = createRes();
    await handlers.handleCreateNotebook(
      createReq('POST', '/v1/notebooks', {
        title: '快照清除笔记',
        content: 'v1',
      }),
      created.res
    );
    const note = created.read().body.notebook as {
      id: string;
      revision: string;
    };
    const updated = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', {
        content: 'v2',
        expectedRevision: note.revision,
      }),
      updated.res,
      note.id
    );
    expect(updated.read().status).toBe(200);

    // Markdown：打开 + 更新生成快照
    const mdPath = join(notesDir, 'snap-md.md');
    writeFileSync(mdPath, '# md v1', 'utf8');
    const opened = createRes();
    await handlers.handleOpenMarkdown(
      createReq('POST', '/v1/notebooks/open-md', { path: mdPath }),
      opened.res
    );
    const md = opened.read().body.notebook as { id: string };
    const mdUpdated = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', { content: '# md v2' }),
      mdUpdated.res,
      md.id
    );
    expect(mdUpdated.read().status).toBe(200);

    const beforeDelete = await snapshotStats();
    expect(beforeDelete).toBeGreaterThanOrEqual(2);

    const deleteNote = createRes();
    await handlers.handleDeleteNotebook(
      createReq('DELETE', '/v1/notebooks/x'),
      deleteNote.res,
      note.id
    );
    const trashNoteId = deleteNote.read().body.trashId as string;

    const deleteMd = createRes();
    await handlers.handleDeleteNotebook(
      createReq('DELETE', '/v1/notebooks/x'),
      deleteMd.res,
      md.id
    );
    const trashMdId = deleteMd.read().body.trashId as string;

    // 单条永久删除笔记 → 仅 Markdown 快照保留
    const purgeOne = createRes();
    await handlers.handlePurgeNotebookTrash(
      createReq('DELETE', '/v1/notebooks/trash/x'),
      purgeOne.res,
      trashNoteId
    );
    expect(purgeOne.read().status).toBe(200);
    expect(await snapshotStats()).toBe(beforeDelete);

    // 清空回收站 → 剩余 Markdown 快照也清理
    const purgeAll = createRes();
    await handlers.handlePurgeNotebookTrash(
      createReq('DELETE', '/v1/notebooks/trash'),
      purgeAll.res
    );
    expect(purgeAll.read().status).toBe(200);
    expect(await snapshotStats()).toBe(0);
    expect(trashMdId).toBeTruthy();
    const snapRoot = join(notesDir, '.snapshots');
    if (existsSync(snapRoot)) {
      expect(readdirSync(snapRoot)).toEqual([]);
    }
  });
});
