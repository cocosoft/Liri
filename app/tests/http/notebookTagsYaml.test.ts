/**
 * Issue #1054: YAML 流式数组 frontmatter tags 应解析为无引号标签
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  await handlers.handleListNotebooks(createReq({}), r.res);
  // handleListNotebooks 从 req.url 解析过滤参数，这里需要带 query 的请求
  if (url !== '/v1/notebooks') {
    const q = createRes();
    const req = createReq({});
    req.url = url;
    await handlers.handleListNotebooks(req, q.res);
    return (q.read().body.notebooks ?? []) as Array<{
      id: string;
      path?: string;
      tags?: string[];
    }>;
  }
  return (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
    tags?: string[];
  }>;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-yaml-tags-'));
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

describe('YAML 流式数组标签解析 (#1054)', () => {
  it('列表与详情解析流式数组标签为无引号值并支持 tag 过滤', async () => {
    const flowPath = join(notesDir, 'flow.md');
    writeFileSync(
      flowPath,
      '---\ntags: ["alpha", "beta"]\nsource: "manual"\n---\n\nneedle yaml tags',
      'utf8'
    );
    const cnPath = join(notesDir, 'cn-tags.md');
    writeFileSync(
      cnPath,
      "---\ntags: ['工作', '重要']\n---\n\nneedle cn tags",
      'utf8'
    );
    const legacyPath = join(notesDir, 'legacy-tags.md');
    writeFileSync(
      legacyPath,
      '---\ntags: "gamma, delta"\n---\n\nneedle legacy tags',
      'utf8'
    );

    const summaries = await listSummaries();
    const flow = summaries.find((n) => n.path === flowPath);
    expect(flow).toBeDefined();
    expect(flow!.tags).toEqual(['alpha', 'beta']);
    expect(summaries.find((n) => n.path === cnPath)?.tags).toEqual([
      '工作',
      '重要',
    ]);
    expect(summaries.find((n) => n.path === legacyPath)?.tags).toEqual([
      'gamma',
      'delta',
    ]);

    const getRes = createRes();
    await handlers.handleGetNotebook(createReq({}), getRes.res, flow!.id);
    expect(getRes.read().status).toBe(200);
    expect((getRes.read().body.notebook as { tags?: string[] }).tags).toEqual([
      'alpha',
      'beta',
    ]);

    const filtered = await listSummaries('/v1/notebooks?tag=alpha');
    expect(filtered.some((n) => n.path === flowPath)).toBe(true);
    expect(filtered.some((n) => n.path === cnPath)).toBe(false);
  });

  it('知识库笔记搜索与分桶标签过滤使用无引号标签', () => {
    const flowPath = join(notesDir, 'flow.md');
    const hits = searchNotesInStore('needle yaml', 10);
    const hit = hits.find((h) => (h.path ?? '').endsWith('flow.md'));
    expect(hit).toBeDefined();
    expect(hit!.tags).toEqual(['alpha', 'beta']);

    const bucket = searchNoteKnowledgeBucket('needle yaml', ['alpha'], 10);
    expect(bucket.some((entry) => entry.docPath === flowPath)).toBe(true);
    expect(bucket.some((entry) => entry.tags.includes('alpha'))).toBe(true);
  });
});
