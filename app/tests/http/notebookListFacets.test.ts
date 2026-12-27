/**
 * Issue #1455: 分页列表返回 scope 全量 facets（标签/文件夹）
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
import { notebookManager } from '@openliri/tool-code';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let notesDir: string;
let handlers: Handlers;

function createReq(url: string): http.IncomingMessage {
  return {
    method: 'GET',
    url,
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

async function list(url: string): Promise<{
  status: number;
  notebooks: Array<{ title: string; tags?: string[] }>;
  total: number;
  facets?: { tags: string[]; folders: string[] };
}> {
  const r = createRes();
  await handlers.handleListNotebooks(createReq(url), r.res);
  const result = r.read();
  return {
    status: result.status,
    notebooks: (result.body.notebooks ?? []) as Array<{
      title: string;
      tags?: string[];
    }>,
    total: Number(result.body.total ?? 0),
    facets: result.body.facets as
      | { tags: string[]; folders: string[] }
      | undefined,
  };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-list-facets-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(join(notesDir, 'work'), { recursive: true });
  mkdirSync(join(notesDir, 'personal'), { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  writeFileSync(
    join(notesDir, 'work', 'one.md'),
    '---\ntitle: "one"\nscope: "workspace"\ntags: "工作"\n---\n\none body',
    'utf8'
  );
  writeFileSync(
    join(notesDir, 'personal', 'two.md'),
    '---\ntitle: "two"\nscope: "user"\ntags: "个人"\n---\n\ntwo body',
    'utf8'
  );
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('列表 facets (#1455)', () => {
  it('limit=1 时仍返回 scope 全量标签与文件夹 facets', async () => {
    const page = await list('/v1/notebooks?limit=1&offset=0');
    expect(page.status).toBe(200);
    expect(page.notebooks).toHaveLength(1);
    expect(page.total).toBe(2);
    expect(page.facets).toBeDefined();
    expect(page.facets!.tags).toEqual(expect.arrayContaining(['工作', '个人']));
    expect(page.facets!.tags).toHaveLength(2);
    expect(page.facets!.folders).toEqual(
      expect.arrayContaining(['work', 'personal'])
    );
    expect(page.facets!.folders).toHaveLength(2);
  });

  it('tag 过滤只影响 notebooks，facets 保留 scope 内全部标签；scope 过滤限制 facets', async () => {
    const tagged = await list('/v1/notebooks?tag=%E5%B7%A5%E4%BD%9C');
    expect(tagged.notebooks).toHaveLength(1);
    expect(tagged.total).toBe(1);
    expect(tagged.facets!.tags).toEqual(
      expect.arrayContaining(['工作', '个人'])
    );
    expect(tagged.facets!.tags).toHaveLength(2);

    const workspaceOnly = await list('/v1/notebooks?scope=workspace');
    expect(workspaceOnly.total).toBe(1);
    expect(workspaceOnly.facets!.tags).toEqual(['工作']);
    expect(workspaceOnly.facets!.folders).toEqual(['work']);
  });
});
