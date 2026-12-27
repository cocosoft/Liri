/**
 * Issue #1206: frontmatter.title 应作为 Markdown 笔记标题，重命名同步更新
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
import { captureTurnNote } from '@openliri/hooks/postSampling/NoteCaptureHook';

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

async function listSummaries(): Promise<
  Array<{ id: string; path?: string; title: string; tags?: string[] }>
> {
  const r = createRes();
  const req = createReq({});
  req.url = '/v1/notebooks';
  await handlers.handleListNotebooks(req, r.res);
  return (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
    title: string;
    tags?: string[];
  }>;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-frontmatter-title-'));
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

describe('frontmatter.title 展示与重命名同步 (#1206)', () => {
  it('列表/详情/搜索/摘要优先使用 frontmatter.title，无 title 回退文件名', async () => {
    const titledPath = join(notesDir, 'filename-title.md');
    writeFileSync(
      titledPath,
      '---\ntitle: "展示标题"\ntags: "x"\n---\n\nneedle frontmatter title body',
      'utf8'
    );
    const plainPath = join(notesDir, 'plain-title.md');
    writeFileSync(plainPath, '# plain body', 'utf8');

    const summaries = await listSummaries();
    const titled = summaries.find((n) => n.path === titledPath);
    expect(titled?.title).toBe('展示标题');
    expect(summaries.find((n) => n.path === plainPath)?.title).toBe(
      'plain-title'
    );

    const getRes = createRes();
    await handlers.handleGetNotebook(createReq({}), getRes.res, titled!.id);
    expect((getRes.read().body.notebook as { title: string }).title).toBe(
      '展示标题'
    );

    const hits = searchNotesInStore('needle frontmatter', 10);
    expect(hits.find((h) => h.path === titledPath)?.title).toBe('展示标题');
    const bucket = searchNoteKnowledgeBucket('needle frontmatter', ['x'], 10);
    expect(bucket.find((e) => e.docPath === titledPath)?.title).toBe(
      '展示标题'
    );

    const digestReq = createReq({});
    digestReq.url = '/v1/notebooks/digest?limit=50';
    const digestRes = createRes();
    await handlers.handleGetNotebookDigest(digestReq, digestRes.res);
    const entries = (digestRes.read().body.entries ?? []) as Array<{
      id: string;
      title: string;
    }>;
    expect(entries.find((e) => e.id === titled!.id)?.title).toBe('展示标题');
  });

  it('自动沉淀笔记显示 frontmatter 干净标题；重命名同步已有 title 字段', async () => {
    const quickNotesDir = join(root, 'knowledge', 'quick-notes');
    mkdirSync(quickNotesDir, { recursive: true });
    const captured = await captureTurnNote(
      {
        userContent: '记一下：自动标题测试',
        assistantContent: 'ok',
        sessionId: 's-title-sync',
      },
      { enabled: true, notesDir, quickNotesDir }
    );
    expect(captured.captured).toBe(true);
    expect(captured.path).toBeTruthy();

    let summaries = await listSummaries();
    expect(summaries.find((n) => n.path === captured.path)?.title).toBe(
      '自动标题测试'
    );

    const titledPath = join(notesDir, 'rename-title-source.md');
    writeFileSync(
      titledPath,
      '---\ntitle: "原展示标题"\ntags: "keep"\n---\n\nrename body',
      'utf8'
    );
    summaries = await listSummaries();
    const titledId = summaries.find((n) => n.path === titledPath)!.id;
    const renameRes = createRes();
    await handlers.handleRenameNotebook(
      createReq({ title: '新展示标题' }),
      renameRes.res,
      titledId
    );
    const renamedBody = renameRes.read();
    expect(renamedBody.status).toBe(200);
    const renamed = renamedBody.body.notebook as {
      id: string;
      title: string;
      path: string;
    };
    expect(renamed.title).toBe('新展示标题');
    const targetPath = join(notesDir, '新展示标题.md');
    expect(renamed.path).toBe(targetPath);
    const raw = readFileSync(targetPath, 'utf8');
    expect(raw).toContain('title: "新展示标题"');
    expect(raw).toContain('tags: "keep"');
    expect(raw).toContain('rename body');

    const plainPath = join(notesDir, 'plain-rename.md');
    writeFileSync(plainPath, '# plain rename', 'utf8');
    summaries = await listSummaries();
    const plainId = summaries.find((n) => n.path === plainPath)!.id;
    const plainRenameRes = createRes();
    await handlers.handleRenameNotebook(
      createReq({ title: 'plain-renamed' }),
      plainRenameRes.res,
      plainId
    );
    expect(plainRenameRes.read().status).toBe(200);
    const plainRenamedRaw = readFileSync(
      join(notesDir, 'plain-renamed.md'),
      'utf8'
    );
    expect(plainRenamedRaw).not.toContain('title:');
    expect(plainRenamedRaw).toBe('# plain rename');
  });
});
