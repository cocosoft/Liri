/**
 * Issue #1125: 快照元数据必须校验结构，损坏快照不得导致恢复 500
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-snapshot-meta-'));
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

async function createSnapshotForMarkdown(): Promise<{
  id: string;
  mdPath: string;
  snapshotFile: string;
  snapshotId: string;
}> {
  rmSync(join(notesDir, '.snapshots'), { recursive: true, force: true });
  const mdPath = join(notesDir, 'snapshot-md.md');
  writeFileSync(mdPath, '# v1', 'utf8');
  const listRes = createRes();
  await handlers.handleListNotebooks(createReq({}), listRes.res);
  const id = (
    (listRes.read().body.notebooks ?? []) as Array<{
      id: string;
      path?: string;
    }>
  ).find((n) => n.path === mdPath)!.id;
  const putRes = createRes();
  await handlers.handleUpdateNotebook(
    createReq({ content: '# v2' }),
    putRes.res,
    id
  );
  expect(putRes.read().status).toBe(200);

  const snapRoot = join(notesDir, '.snapshots');
  const keyDir = readdirSync(snapRoot)[0];
  const snapshotFile = join(
    snapRoot,
    keyDir,
    readdirSync(join(snapRoot, keyDir)).find((name) => name.endsWith('.json'))!
  );
  return {
    id,
    mdPath,
    snapshotFile,
    snapshotId: snapshotFile
      .split(/[\\/]/)
      .pop()!
      .replace(/\.json$/, ''),
  };
}

describe('快照元数据校验 (#1125)', () => {
  it('缺字段的损坏快照被列表跳过，恢复返回 4xx 且不修改笔记', async () => {
    const { id, mdPath, snapshotFile, snapshotId } =
      await createSnapshotForMarkdown();
    writeFileSync(snapshotFile, JSON.stringify({ title: 'corrupt' }), 'utf8');

    const listRes = createRes();
    await handlers.handleListSnapshots(createReq({}), listRes.res, id);
    const listBody = listRes.read();
    expect(listBody.status).toBe(200);
    expect(listBody.body.snapshots).toEqual([]);

    const restoreRes = createRes();
    await handlers.handleRestoreSnapshot(
      createReq({}),
      restoreRes.res,
      id,
      snapshotId
    );
    const status = restoreRes.read().status;
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(readFileSync(mdPath, 'utf8')).toBe('# v2');
  });

  it('非法 JSON 快照被列表跳过，恢复返回 4xx', async () => {
    const { id, mdPath, snapshotFile, snapshotId } =
      await createSnapshotForMarkdown();
    writeFileSync(snapshotFile, '{not-json', 'utf8');

    const listRes = createRes();
    await handlers.handleListSnapshots(createReq({}), listRes.res, id);
    expect(listRes.read().status).toBe(200);
    expect(listRes.read().body.snapshots).toEqual([]);

    const restoreRes = createRes();
    await handlers.handleRestoreSnapshot(
      createReq({}),
      restoreRes.res,
      id,
      snapshotId
    );
    const status = restoreRes.read().status;
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(readFileSync(mdPath, 'utf8')).toBe('# v2');
  });
});
