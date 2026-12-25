/**
 * 笔记 HTTP 端点安全边界回归（Task 1 / P0）
 *
 * 覆盖：
 * - 伪造 `md:<base64url(绝对路径)>` id 不得读取/写入任意文件
 * - 允许根（data/notebooks、output/notebooks、knowledge）内 Markdown 可经签名 id 读写
 * - open-md 外部路径登记短期授权：授权内可读写，过期后拒绝
 * - 篡改签名、非 .md、缺失文件、符号链接逃逸均被拒绝
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import type http from 'http';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let externalRoot: string;
let handlers: Handlers;

function createReq(
  method: string,
  url: string,
  jsonBody?: unknown
): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method,
    url,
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

const fakePathId = (filePath: string): string =>
  `md:${Buffer.from(filePath, 'utf8').toString('base64url')}`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-security-'));
  externalRoot = mkdtempSync(join(tmpdir(), 'liri-notes-external-'));
  setUserDataDirOverride(root);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  handlers?.__resetMarkdownSecurityForTest?.();
  setUserDataDirOverride(null);
  if (root) rmSync(root, { recursive: true, force: true });
  if (externalRoot) rmSync(externalRoot, { recursive: true, force: true });
});

describe('笔记 HTTP 安全边界（Task 1）', () => {
  it('伪造 md:base64url 绝对路径 id 不能读取根外文件', async () => {
    const secretPath = join(externalRoot, 'secret.md');
    writeFileSync(secretPath, 'TOP_SECRET_CONTENT', 'utf8');
    const { res, read } = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', `/v1/notebooks/${fakePathId(secretPath)}`),
      res,
      fakePathId(secretPath)
    );
    const r = read();
    expect([400, 403]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain('TOP_SECRET_CONTENT');
  });

  it('伪造 id 不能写入根外文件', async () => {
    const target = join(externalRoot, 'victim.md');
    writeFileSync(target, 'original', 'utf8');
    const { res, read } = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/fake', { content: 'pwned' }),
      res,
      fakePathId(target)
    );
    expect([400, 403]).toContain(read().status);
    expect(readFileSync(target, 'utf8')).toBe('original');
  });

  it('允许根内 Markdown 经签名 id 读写', async () => {
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const allowedPath = join(notesDir, 'allowed.md');
    writeFileSync(allowedPath, '# Allowed\nbody', 'utf8');

    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const list = listRes.read();
    expect(list.status).toBe(200);
    const notebooks = (list.body.notebooks ?? []) as Array<{
      id: string;
      path?: string;
    }>;
    const summary = notebooks.find((n) => n.path === allowedPath);
    expect(summary).toBeDefined();
    const id = summary!.id;
    expect(id.startsWith('md:')).toBe(true);
    expect(id.includes('.')).toBe(true);

    const getRes = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/x'),
      getRes.res,
      id
    );
    const got = getRes.read();
    expect(got.status).toBe(200);
    expect((got.body.notebook as { content: string }).content).toBe(
      '# Allowed\nbody'
    );

    const putRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', { content: '# Updated' }),
      putRes.res,
      id
    );
    expect(putRes.read().status).toBe(200);
    expect(readFileSync(allowedPath, 'utf8')).toBe('# Updated');
  });

  it('open-md 外部路径登记短期授权，过期后拒绝访问', async () => {
    const externalPath = join(externalRoot, 'outside.md');
    writeFileSync(externalPath, 'outside-v1', 'utf8');

    const openRes = createRes();
    await handlers.handleOpenMarkdown(
      createReq('POST', '/v1/notebooks/open-md', { path: externalPath }),
      openRes.res
    );
    const opened = openRes.read();
    expect(opened.status).toBe(200);
    const id = (opened.body.notebook as { id: string }).id;
    expect(id.includes('.')).toBe(true);

    // 授权期内可读可写
    const getRes = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/x'),
      getRes.res,
      id
    );
    expect(getRes.read().status).toBe(200);

    const putRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', { content: 'outside-v2' }),
      putRes.res,
      id
    );
    expect(putRes.read().status).toBe(200);
    expect(readFileSync(externalPath, 'utf8')).toBe('outside-v2');

    // 授权过期后拒绝读写
    handlers.__expireMarkdownGrantsForTest();
    const expiredGet = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/x'),
      expiredGet.res,
      id
    );
    expect([403, 404]).toContain(expiredGet.read().status);

    const expiredPut = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', { content: 'pwned-after-expiry' }),
      expiredPut.res,
      id
    );
    expect(expiredPut.read().status).toBe(403);
    expect(readFileSync(externalPath, 'utf8')).toBe('outside-v2');
  });

  it('篡改签名的 id 被拒绝', async () => {
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const target = join(notesDir, 'tamper.md');
    writeFileSync(target, 'tamper-base', 'utf8');
    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const notebooks = (listRes.read().body.notebooks ?? []) as Array<{
      id: string;
      path?: string;
    }>;
    const id = notebooks.find((n) => n.path === target)!.id;
    const tampered = id.slice(0, -1) + (id.endsWith('A') ? 'B' : 'A');
    const getRes = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/x'),
      getRes.res,
      tampered
    );
    expect([400, 403]).toContain(getRes.read().status);
    const putRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', { content: 'tampered' }),
      putRes.res,
      tampered
    );
    expect([400, 403]).toContain(putRes.read().status);
    expect(readFileSync(target, 'utf8')).toBe('tamper-base');
  });

  it('open-md 拒绝非 Markdown 文件与不存在的文件', async () => {
    const txt = join(externalRoot, 'not-md.txt');
    writeFileSync(txt, 'plain', 'utf8');
    const badExt = createRes();
    await handlers.handleOpenMarkdown(
      createReq('POST', '/v1/notebooks/open-md', { path: txt }),
      badExt.res
    );
    expect(badExt.read().status).toBe(400);

    const missing = join(externalRoot, 'missing.md');
    const missingRes = createRes();
    await handlers.handleOpenMarkdown(
      createReq('POST', '/v1/notebooks/open-md', { path: missing }),
      missingRes.res
    );
    expect(missingRes.read().status).toBe(404);
  });

  it('笔记 CRUD：创建/读取/更新/删除，非 note 笔记本不可删，Markdown 不可删', async () => {
    const createResObj = createRes();
    await handlers.handleCreateNotebook(
      createReq('POST', '/v1/notebooks', {
        title: '买菜清单',
        content: '- 鸡蛋',
      }),
      createResObj.res
    );
    const created = createResObj.read();
    expect(created.status).toBe(200);
    const note = created.body.notebook as {
      id: string;
      title: string;
      content: string;
      isNote: boolean;
    };
    expect(note.isNote).toBe(true);
    expect(note.content).toBe('- 鸡蛋');

    const getResObj = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', `/v1/notebooks/${note.id}`),
      getResObj.res,
      note.id
    );
    const got = getResObj.read();
    expect(got.status).toBe(200);
    expect((got.body.notebook as { title: string }).title).toBe('买菜清单');

    const putResObj = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', `/v1/notebooks/${note.id}`, {
        title: '买菜清单2',
        content: '- 鸡蛋\n- 牛奶',
      }),
      putResObj.res,
      note.id
    );
    const updated = putResObj.read();
    expect(updated.status).toBe(200);
    expect((updated.body.notebook as { content: string }).content).toBe(
      '- 鸡蛋\n- 牛奶'
    );

    const listResObj = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listResObj.res
    );
    const notebooks = (listResObj.read().body.notebooks ?? []) as Array<{
      id: string;
    }>;
    expect(notebooks.some((n) => n.id === note.id)).toBe(true);

    const delResObj = createRes();
    await handlers.handleDeleteNotebook(
      createReq('DELETE', `/v1/notebooks/${note.id}`),
      delResObj.res,
      note.id
    );
    expect(delResObj.read().status).toBe(200);

    const goneResObj = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', `/v1/notebooks/${note.id}`),
      goneResObj.res,
      note.id
    );
    expect(goneResObj.read().status).toBe(404);

    // 非笔记笔记本（无 liriNote 标记）不允许经笔记端点删除
    const toolCode = await import('@openliri/tool-code');
    const rawNotebook = toolCode.notebookManager.createNotebook('普通笔记本');
    toolCode.notebookManager.saveNotebook(rawNotebook);
    const rawDelRes = createRes();
    await handlers.handleDeleteNotebook(
      createReq('DELETE', `/v1/notebooks/${rawNotebook.id}`),
      rawDelRes.res,
      rawNotebook.id
    );
    expect(rawDelRes.read().status).toBe(400);

    // Markdown 笔记不允许经该端点删除
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const mdPath = join(notesDir, 'no-delete.md');
    writeFileSync(mdPath, '# keep', 'utf8');
    const mdListRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      mdListRes.res
    );
    const mdSummary = (
      (mdListRes.read().body.notebooks ?? []) as Array<{
        id: string;
        path?: string;
      }>
    ).find((n) => n.path === mdPath);
    expect(mdSummary).toBeDefined();
    const mdDelRes = createRes();
    await handlers.handleDeleteNotebook(
      createReq('DELETE', '/v1/notebooks/x'),
      mdDelRes.res,
      mdSummary!.id
    );
    expect(mdDelRes.read().status).toBe(400);

    // Markdown 更新缺 content 返回 400
    const mdPutRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', { content: 123 }),
      mdPutRes.res,
      mdSummary!.id
    );
    expect(mdPutRes.read().status).toBe(400);

    // 未知 id 404
    const unknownRes = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/unknown'),
      unknownRes.res,
      'notebook-does-not-exist'
    );
    expect(unknownRes.read().status).toBe(404);
  });

  it('根内指向根外的符号链接不能经列表或伪造 id 逃逸', async () => {
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const outside = join(externalRoot, 'symlink-target.md');
    writeFileSync(outside, 'SYMLINK_SECRET', 'utf8');
    const linkPath = join(notesDir, 'escape.md');
    if (existsSync(linkPath)) rmSync(linkPath);
    try {
      symlinkSync(outside, linkPath, 'file');
    } catch {
      // Windows 无符号链接权限时跳过该用例（无法构造逃逸样本）
      return;
    }
    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const notebooks = (listRes.read().body.notebooks ?? []) as Array<{
      id: string;
      path?: string;
    }>;
    expect(notebooks.some((n) => n.path === linkPath)).toBe(false);

    const getRes = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/x'),
      getRes.res,
      fakePathId(linkPath)
    );
    expect([400, 403, 404]).toContain(getRes.read().status);
    expect(JSON.stringify(getRes.read().body)).not.toContain('SYMLINK_SECRET');
  });
});
