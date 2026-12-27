/**
 * Issue #1207: 仅修改大小写的 Markdown 重命名应成功（含大小写不敏感文件系统）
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

async function idForPath(filePath: string): Promise<string> {
  const r = createRes();
  await handlers.handleListNotebooks(createReq({}), r.res);
  const notebooks = (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
  }>;
  return notebooks.find((n) => n.path === filePath)!.id;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-case-rename-'));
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

describe('Markdown 大小写重命名 (#1207)', () => {
  it('仅修改大小写重命名成功并保留快照，目标为其它已有文件仍 409', async () => {
    const oldPath = join(notesDir, 'CaseNote.md');
    writeFileSync(oldPath, '# case v1', 'utf8');
    const id = await idForPath(oldPath);
    const updateRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq({ content: '# case v2' }),
      updateRes.res,
      id
    );
    expect(updateRes.read().status).toBe(200);

    const renameRes = createRes();
    await handlers.handleRenameNotebook(
      createReq({ title: 'casenote' }),
      renameRes.res,
      id
    );
    const renamedBody = renameRes.read();
    expect(renamedBody.status).toBe(200);
    const renamed = renamedBody.body.notebook as {
      id: string;
      title: string;
      path: string;
      content: string;
    };
    expect(renamed.title).toBe('casenote');
    expect(renamed.content).toBe('# case v2');
    expect(readdirSync(notesDir).filter((n) => n.endsWith('.md'))).toEqual([
      'casenote.md',
    ]);
    expect(existsSync(join(notesDir, 'casenote.md'))).toBe(true);

    const snapshotsRes = createRes();
    await handlers.handleListSnapshots(
      createReq({}),
      snapshotsRes.res,
      renamed.id
    );
    expect(
      ((snapshotsRes.read().body.snapshots ?? []) as unknown[]).length
    ).toBeGreaterThanOrEqual(1);

    const srcPath = join(notesDir, 'sync-src.md');
    writeFileSync(srcPath, '# sync src', 'utf8');
    writeFileSync(join(notesDir, 'other.md'), '# other', 'utf8');
    const srcId = await idForPath(srcPath);
    const conflictRes = createRes();
    await handlers.handleRenameNotebook(
      createReq({ title: 'other' }),
      conflictRes.res,
      srcId
    );
    expect(conflictRes.read().status).toBe(409);
    expect(existsSync(srcPath)).toBe(true);
  });
});
