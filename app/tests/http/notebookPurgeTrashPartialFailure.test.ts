/**
 * Issue #1443: 清空回收站单条删除失败不误报计数，且保留失败条目 meta/data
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
import { listTrashItems } from '../../src/infrastructure/http/handlers/notebook-store';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let notesDir: string;
let trashDir: string;
let handlers: Handlers;

function createReq(): http.IncomingMessage {
  return {
    method: 'DELETE',
    url: '/v1/notebooks/trash',
    headers: {},
    on: () => {},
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

function writeTrashMeta(
  trashId: string,
  originalName: string,
  trashFilePath: string
): string {
  const metaPath = join(trashDir, `${trashId}.json`);
  writeFileSync(
    metaPath,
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
  return metaPath;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-purge-partial-'));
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

describe('清空回收站部分失败计数与元数据保留 (#1443)', () => {
  it('单条删除失败不计入 purged，且失败条目 meta/data 保留', async () => {
    const okData = join(trashDir, 'ok-item.md');
    writeFileSync(okData, '# ok', 'utf8');
    const okMeta = writeTrashMeta('ok-item', 'ok.md', okData);

    const failedData = join(trashDir, 'fail-item.md');
    mkdirSync(failedData);
    const failedMeta = writeTrashMeta('fail-item', 'fail.md', failedData);

    const r = createRes();
    await handlers.handlePurgeNotebookTrash(createReq(), r.res);
    const result = r.read();
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(result.body.purged).toBe(1);

    expect(existsSync(okData)).toBe(false);
    expect(existsSync(okMeta)).toBe(false);

    expect(existsSync(failedData)).toBe(true);
    expect(existsSync(failedMeta)).toBe(true);
    const trash = await listTrashItems();
    expect(trash.map((item) => item.trashId)).toContain('fail-item');
  });
});
