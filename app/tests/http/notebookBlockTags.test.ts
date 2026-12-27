/**
 * Issue #1205: YAML 块列表 tags 解析与更新
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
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
import {
  notebookManager,
  searchNoteKnowledgeBucket,
  searchNotesInStore,
} from '@openliri/tool-code';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let notesDir: string;
let handlers: Handlers;
let mdPath: string;
let mdId: string;

function createReq(jsonBody?: unknown): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'GET',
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

async function listSummaries(
  url = '/v1/notebooks'
): Promise<Array<{ id: string; path?: string; tags?: string[] }>> {
  const r = createRes();
  const req = createReq({});
  req.url = url;
  await handlers.handleListNotebooks(req, r.res);
  return (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
    tags?: string[];
  }>;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-block-tags-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
  mdPath = join(notesDir, 'block-tags.md');
  writeFileSync(
    mdPath,
    [
      '---',
      'title: "block"',
      'tags:',
      '  - alpha',
      '  - "beta"',
      '---',
      '',
      'block needle body',
      '',
    ].join('\n'),
    'utf8'
  );
  const summaries = await listSummaries();
  mdId = summaries.find((n) => n.path === mdPath)!.id;
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('YAML 块列表 tags 解析与更新 (#1205)', () => {
  it('列表/详情/tag 过滤/搜索均可识别块列表标签', async () => {
    const summaries = await listSummaries();
    expect(summaries.find((n) => n.path === mdPath)?.tags).toEqual([
      'alpha',
      'beta',
    ]);

    const getRes = createRes();
    await handlers.handleGetNotebook(createReq({}), getRes.res, mdId);
    expect(getRes.read().status).toBe(200);
    expect((getRes.read().body.notebook as { tags?: string[] }).tags).toEqual([
      'alpha',
      'beta',
    ]);

    const filtered = await listSummaries('/v1/notebooks?tag=alpha');
    expect(filtered.some((n) => n.path === mdPath)).toBe(true);

    const hits = searchNotesInStore('block needle', 10);
    const hit = hits.find((h) => h.path === mdPath);
    expect(hit).toBeDefined();
    expect(hit!.tags).toEqual(['alpha', 'beta']);

    const bucket = searchNoteKnowledgeBucket('block needle', ['beta'], 10);
    expect(bucket.some((entry) => entry.docPath === mdPath)).toBe(true);
  });

  it('更新 tags 清理旧块列表项并保留其它 frontmatter 字段与正文', async () => {
    const content = readFileSync(mdPath, 'utf8');
    const r = createRes();
    await handlers.handleUpdateNotebook(
      createReq({ content, tags: ['gamma'] }),
      r.res,
      mdId
    );
    expect(r.read().status).toBe(200);

    const raw = readFileSync(mdPath, 'utf8');
    expect(raw).toContain('title: "block"');
    expect(raw).toContain('tags: "gamma"');
    expect(raw).toContain('block needle body');
    expect(raw).not.toContain('- alpha');
    expect(raw).not.toContain('- "beta"');

    const summaries = await listSummaries();
    expect(summaries.find((n) => n.path === mdPath)?.tags).toEqual(['gamma']);
  });
});
