/**
 * Issue #1257: stats.snapshots 应与快照列表一致，跳过损坏快照文件
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-stats-snapshots-'));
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

describe('统计端点快照计数一致性 (#1257)', () => {
  it('stats.snapshots 只统计合法快照，与快照列表数量一致', async () => {
    const createResObj = createRes();
    await handlers.handleCreateNotebook(
      createReq({ title: '统计快照笔记', content: 'v1' }),
      createResObj.res
    );
    const id = (createResObj.read().body.notebook as { id: string }).id;
    const updateRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq({ content: 'v2' }),
      updateRes.res,
      id
    );
    expect(updateRes.read().status).toBe(200);

    const snapRoot = join(notesDir, '.snapshots');
    const keyDir = readdirSync(snapRoot)[0];
    writeFileSync(join(snapRoot, keyDir, 'corrupt-shape.json'), '{}', 'utf8');
    writeFileSync(
      join(snapRoot, keyDir, 'corrupt-json.json'),
      '{not-json',
      'utf8'
    );

    const listRes = createRes();
    await handlers.handleListSnapshots(createReq({}), listRes.res, id);
    const listBody = listRes.read();
    expect(listBody.status).toBe(200);
    const snapshots = (listBody.body.snapshots ?? []) as unknown[];
    expect(snapshots).toHaveLength(1);

    const statsRes = createRes();
    await handlers.handleListNotebookStats(createReq({}), statsRes.res);
    const statsBody = statsRes.read();
    expect(statsBody.status).toBe(200);
    const stats = statsBody.body.stats as { snapshots: number };
    expect(stats.snapshots).toBe(snapshots.length);
  });
});
