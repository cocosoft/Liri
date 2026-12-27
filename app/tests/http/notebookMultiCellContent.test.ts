/**
 * Issue #976: 多 Markdown 单元笔记经笔记页保存/恢复快照不得重复或残留旧内容
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { notebookManager } from '@openliri/tool-code';
import { MarkdownCellImpl, NotebookImpl } from '@openliri/tool-office';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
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

function noteContent(notebook: NotebookImpl): string {
  return notebook.cells
    .map((cell) => (cell as { content?: string }).content ?? '')
    .join('\n\n');
}

function createMultiCellNotebook(): NotebookImpl {
  const notebook = notebookManager.createNotebook('多单元') as NotebookImpl;
  notebook.addCell(new MarkdownCellImpl('c1', 'cell-one'));
  notebook.addCell(new MarkdownCellImpl('c2', 'cell-two'));
  notebookManager.saveNotebook(notebook);
  return notebook;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-multicell-'));
  setUserDataDirOverride(root);
  mkdirSync(join(root, 'data', 'notebooks'), { recursive: true });
  notebookManager.setNotebookDir(join(root, 'data', 'notebooks'));
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('多 Markdown 单元笔记内容一致性 (#976)', () => {
  it('原样保存页面读到的拼接正文不会重复追加旧单元', async () => {
    const notebook = createMultiCellNotebook();
    const r = createRes();
    await handlers.handleUpdateNotebook(
      createReq({ content: 'cell-one\n\ncell-two' }),
      r.res,
      notebook.id
    );
    const body = r.read();
    expect(body.status).toBe(200);
    expect((body.body.notebook as { content: string }).content).toBe(
      'cell-one\n\ncell-two'
    );
  });

  it('替换正文后不残留其它 Markdown 单元旧内容', async () => {
    const notebook = createMultiCellNotebook();
    const r = createRes();
    await handlers.handleUpdateNotebook(
      createReq({ content: 'replacement' }),
      r.res,
      notebook.id
    );
    const body = r.read();
    expect(body.status).toBe(200);
    expect((body.body.notebook as { content: string }).content).toBe(
      'replacement'
    );

    const getRes = createRes();
    await handlers.handleGetNotebook(createReq(), getRes.res, notebook.id);
    expect((getRes.read().body.notebook as { content: string }).content).toBe(
      'replacement'
    );
  });

  it('恢复快照后内容与快照一致且不重复', async () => {
    const notebook = createMultiCellNotebook();
    const updateRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq({ content: 'v2 content' }),
      updateRes.res,
      notebook.id
    );
    expect(updateRes.read().status).toBe(200);

    const listRes = createRes();
    await handlers.handleListSnapshots(createReq(), listRes.res, notebook.id);
    const snapshots = (listRes.read().body.snapshots ?? []) as Array<{
      snapshotId: string;
    }>;
    expect(snapshots.length).toBeGreaterThanOrEqual(1);

    const restoreRes = createRes();
    await handlers.handleRestoreSnapshot(
      createReq(),
      restoreRes.res,
      notebook.id,
      snapshots[0].snapshotId
    );
    const restored = restoreRes.read();
    expect(restored.status).toBe(200);
    expect((restored.body.notebook as { content: string }).content).toBe(
      'cell-one\n\ncell-two'
    );
  });

  it('单 Markdown 单元笔记更新行为保持原样', async () => {
    const r = createRes();
    await handlers.handleCreateNotebook(
      createReq({ title: '单单元', content: 'only' }),
      r.res
    );
    const created = r.read().body.notebook as { id: string; content: string };
    expect(created.content).toBe('only');

    const updateRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq({ content: 'only-next' }),
      updateRes.res,
      created.id
    );
    expect(updateRes.read().status).toBe(200);
    expect(
      (updateRes.read().body.notebook as { content: string }).content
    ).toBe('only-next');
    const stored = notebookManager.getNotebook(created.id) as NotebookImpl;
    expect(noteContent(stored)).toBe('only-next');
  });
});
