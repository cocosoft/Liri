/**
 * Issue #1166: .ipynb 外部修改/删除必须被列表、搜索、摘要、统计与 GET 感知
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { notebookManager, searchNotesInStore } from '@openliri/tool-code';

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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-stale-cache-'));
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

async function createNote(
  title: string,
  content: string
): Promise<{ id: string; path: string }> {
  const r = createRes();
  await handlers.handleCreateNotebook(createReq({ title, content }), r.res);
  expect(r.read().status).toBe(200);
  const notebook = r.read().body.notebook as { id: string; path: string };
  return { id: notebook.id, path: notebook.path };
}

describe('Notebook 缓存刷新 (#1166)', () => {
  it('外部修改 .ipynb 后搜索/列表/摘要/统计均反映最新内容', async () => {
    const note = await createNote('外部修改缓存', 'old needle');
    const raw = JSON.parse(readFileSync(note.path, 'utf8')) as {
      cells: Array<{
        cell_type?: string;
        type?: string;
        source?: string[];
        content?: string;
      }>;
      metadata: Record<string, unknown>;
    };
    const cell = raw.cells.find(
      (c) => c.cell_type === 'markdown' || c.type === 'markdown'
    );
    expect(cell).toBeDefined();
    cell!.source = ['new external unique-token'];
    cell!.content = 'new external unique-token';
    raw.metadata = {
      ...raw.metadata,
      liriTags: ['newtag'],
      liriSource: 'import',
      liriScope: 'workspace',
    };
    writeFileSync(note.path, JSON.stringify(raw, null, 2), 'utf8');

    const directHits = searchNotesInStore('unique-token', 10);
    const directHit = directHits.find((h) => h.notebookId === note.id);
    expect(directHit).toBeDefined();
    expect(directHit!.tags).toEqual(['newtag']);
    expect(directHit!.source).toBe('import');
    expect(directHit!.scope).toBe('workspace');

    const listRes = createRes();
    await handlers.handleListNotebooks(createReq({}), listRes.res);
    const summaries = (listRes.read().body.notebooks ?? []) as Array<{
      id: string;
      preview: string;
      tags: string[];
      source: string;
      scope: string;
    }>;
    const summary = summaries.find((n) => n.id === note.id);
    expect(summary).toBeDefined();
    expect(summary!.preview).toContain('new external unique-token');
    expect(summary!.tags).toEqual(['newtag']);
    expect(summary!.source).toBe('import');
    expect(summary!.scope).toBe('workspace');

    const searchRes = createRes();
    await handlers.handleSearchNotebooks(
      createReq({}),
      searchRes.res,
      '/v1/notebooks/search?q=unique-token'
    );
    const hits = (searchRes.read().body.notes ?? []) as Array<{
      id: string;
    }>;
    expect(hits.some((h) => h.id === note.id)).toBe(true);

    const digestReq = createReq({});
    digestReq.url = '/v1/notebooks/digest?limit=50';
    const digestRes = createRes();
    await handlers.handleGetNotebookDigest(digestReq, digestRes.res);
    const entries = (digestRes.read().body.entries ?? []) as Array<{
      id: string;
      summary: string;
      tags: string[];
      source: string;
      scope: string;
    }>;
    const entry = entries.find((e) => e.id === note.id);
    expect(entry).toBeDefined();
    expect(entry!.summary).toContain('new external unique-token');
    expect(entry!.tags).toEqual(['newtag']);
    expect(entry!.source).toBe('import');
    expect(entry!.scope).toBe('workspace');

    const statsRes = createRes();
    await handlers.handleListNotebookStats(createReq({}), statsRes.res);
    const stats = statsRes.read().body.stats as {
      bySource: Record<string, number>;
      byScope: Record<string, number>;
    };
    expect(stats.bySource.import).toBe(1);
    expect(stats.byScope.workspace).toBe(1);
  });

  it('外部删除 .ipynb 后 GET 404、列表剔除且 PUT 不会复活文件', async () => {
    const note = await createNote('外部删除缓存', 'hello');
    unlinkSync(note.path);

    const getRes = createRes();
    await handlers.handleGetNotebook(createReq({}), getRes.res, note.id);
    expect(getRes.read().status).toBe(404);

    const listRes = createRes();
    await handlers.handleListNotebooks(createReq({}), listRes.res);
    const notebooks = (listRes.read().body.notebooks ?? []) as Array<{
      id: string;
    }>;
    expect(notebooks.some((n) => n.id === note.id)).toBe(false);

    const putRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq({ content: 'resurrected' }),
      putRes.res,
      note.id
    );
    expect(putRes.read().status).toBe(404);
    expect(existsSync(note.path)).toBe(false);
  });
});
