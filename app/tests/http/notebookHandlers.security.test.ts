/**
 * 笔记 HTTP 端点安全边界回归（Task 1 / P0）
 *
 * 覆盖：
 * - 伪造 `md:<base64url(绝对路径)>` id 不得读取/写入任意文件
 * - 允许根（data/notebooks、output/notebooks、knowledge）内 Markdown 可经签名 id 读写
 * - open-md 外部路径登记短期授权：授权内可读写，过期后拒绝
 * - 篡改签名、非 .md、缺失文件、符号链接逃逸均被拒绝
 */
import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test';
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
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { notebookManager } from '@openliri/tool-code';
import { getConfigManager } from '@openliri/infra/config';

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
  // 单例可能在其它测试文件中更早导入（目录已冻结）⇒ 显式切到本测试临时目录
  notebookManager.setNotebookDir(join(root, 'data', 'notebooks'));
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  handlers?.__resetMarkdownSecurityForTest?.();
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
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

  it('笔记 CRUD：创建/读取/更新/删除，非 note 笔记本不可删', async () => {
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

    // Markdown 更新缺 content 返回 400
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

describe('笔记并发/快照/回收站（Task 3）', () => {
  async function createNote(
    title: string,
    content: string
  ): Promise<{
    id: string;
    title: string;
    content: string;
    path?: string;
    revision?: string;
  }> {
    const r = createRes();
    await handlers.handleCreateNotebook(
      createReq('POST', '/v1/notebooks', { title, content }),
      r.res
    );
    const result = r.read();
    expect(result.status).toBe(200);
    return result.body.notebook as {
      id: string;
      title: string;
      content: string;
      path?: string;
      revision?: string;
    };
  }

  async function getNote(id: string) {
    const r = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/x'),
      r.res,
      id
    );
    return r.read();
  }

  it('GET 返回 revision；过期 expectedRevision 的更新返回 409 且不覆盖', async () => {
    const note = await createNote('并发笔记', 'v1');
    expect(note.revision).toBeTruthy();

    const put1 = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', {
        content: 'v2',
        expectedRevision: note.revision,
      }),
      put1.res,
      note.id
    );
    const updated = put1.read();
    expect(updated.status).toBe(200);
    const r2 = (updated.body.notebook as { revision?: string }).revision;
    expect(r2).toBeTruthy();
    expect(r2).not.toBe(note.revision);

    const stale = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', {
        content: 'v3-stale',
        expectedRevision: note.revision,
      }),
      stale.res,
      note.id
    );
    const conflict = stale.read();
    expect(conflict.status).toBe(409);
    expect(
      (conflict.body.notebook as { content: string } | undefined)?.content
    ).toBe('v2');
    expect((await getNote(note.id)).body.notebook).toMatchObject({
      content: 'v2',
      revision: r2,
    });
  });

  it('覆盖前生成快照，可列出并恢复上一版本', async () => {
    const note = await createNote('快照笔记', 'base');
    const putRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', {
        content: 'v2',
        expectedRevision: note.revision,
      }),
      putRes.res,
      note.id
    );
    const putBody = putRes.read();
    expect(putBody.status).toBe(200);
    const v2Revision = (putBody.body.notebook as { revision?: string })
      .revision;
    expect(v2Revision).toBeTruthy();

    const listRes = createRes();
    await handlers.handleListSnapshots(
      createReq('GET', `/v1/notebooks/${note.id}/snapshots`),
      listRes.res,
      note.id
    );
    const listed = listRes.read();
    expect(listed.status).toBe(200);
    const snapshots = (listed.body.snapshots ?? []) as Array<{
      snapshotId: string;
    }>;
    expect(snapshots.length).toBeGreaterThanOrEqual(1);

    const restoreRes = createRes();
    await handlers.handleRestoreSnapshot(
      createReq('POST', '/v1/notebooks/x/snapshots/y/restore', {}),
      restoreRes.res,
      note.id,
      snapshots[0].snapshotId
    );
    const restored = restoreRes.read();
    expect(restored.status).toBe(200);
    const restoredNote = restored.body.notebook as {
      content: string;
      revision?: string;
    };
    expect(restoredNote.content).toBe('base');
    expect(restoredNote.revision).toBeTruthy();
    expect(restoredNote.revision).not.toBe(v2Revision);
  });

  it('删除进入回收站并可恢复（笔记与 Markdown）', async () => {
    const note = await createNote('回收站笔记', 'keep me');
    const delRes = createRes();
    await handlers.handleDeleteNotebook(
      createReq('DELETE', `/v1/notebooks/${note.id}`),
      delRes.res,
      note.id
    );
    expect(delRes.read().status).toBe(200);
    expect((await getNote(note.id)).status).toBe(404);

    const trashListRes = createRes();
    await handlers.handleListNotebookTrash(
      createReq('GET', '/v1/notebooks/trash'),
      trashListRes.res
    );
    const trashList = trashListRes.read();
    expect(trashList.status).toBe(200);
    const trashItems = (trashList.body.trash ?? []) as Array<{
      trashId: string;
      title: string;
      format: string;
    }>;
    const noteTrash = trashItems.find((t) => t.title === '回收站笔记');
    expect(noteTrash).toBeDefined();
    expect(noteTrash!.format).toBe('notebook');

    const restoreRes = createRes();
    await handlers.handleRestoreNotebookTrash(
      createReq('POST', '/v1/notebooks/trash/restore', {
        trashId: noteTrash!.trashId,
      }),
      restoreRes.res
    );
    const restoredBody = restoreRes.read();
    expect(restoredBody.status).toBe(200);
    const restoredNote = restoredBody.body.notebook as {
      id: string;
      content: string;
    };
    expect(restoredNote.content).toBe('keep me');
    expect((await getNote(restoredNote.id)).body.notebook).toMatchObject({
      content: 'keep me',
    });

    // Markdown 同样进回收站并可恢复
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const mdPath = join(notesDir, 'trash-md.md');
    writeFileSync(mdPath, '# md-trash', 'utf8');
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
    expect(mdDelRes.read().status).toBe(200);
    expect(existsSync(mdPath)).toBe(false);

    const mdTrashListRes = createRes();
    await handlers.handleListNotebookTrash(
      createReq('GET', '/v1/notebooks/trash'),
      mdTrashListRes.res
    );
    const mdTrash = (
      (mdTrashListRes.read().body.trash ?? []) as Array<{
        trashId: string;
        title: string;
        format: string;
      }>
    ).find((t) => t.title === 'trash-md');
    expect(mdTrash).toBeDefined();
    expect(mdTrash!.format).toBe('markdown');
    const mdRestoreRes = createRes();
    await handlers.handleRestoreNotebookTrash(
      createReq('POST', '/v1/notebooks/trash/restore', {
        trashId: mdTrash!.trashId,
      }),
      mdRestoreRes.res
    );
    expect(mdRestoreRes.read().status).toBe(200);
    expect(existsSync(mdPath)).toBe(true);
    expect(readFileSync(mdPath, 'utf8')).toBe('# md-trash');
  });

  it('统一列表包含知识库速记，服务端搜索可命中正文（ipynb/md/速记）', async () => {
    const note = await createNote('搜索命中笔记', 'alpha NEEDLE body');
    const quickDir = join(root, 'knowledge', 'quick-notes');
    mkdirSync(quickDir, { recursive: true });
    const quickPath = join(quickDir, 'quick.md');
    writeFileSync(quickPath, '# quick\nquick NEEDLE note', 'utf8');
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const mdPath = join(notesDir, 'needle-md.md');
    writeFileSync(mdPath, '# md\nNEEDLE here', 'utf8');

    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const listed = (listRes.read().body.notebooks ?? []) as Array<{
      id: string;
      path?: string;
    }>;
    expect(listed.some((n) => n.path === quickPath)).toBe(true);

    const searchRes = createRes();
    await handlers.handleSearchNotebooks(
      createReq('GET', '/v1/notebooks/search?q=needle'),
      searchRes.res,
      '/v1/notebooks/search?q=needle'
    );
    const searchBody = searchRes.read();
    expect(searchBody.status).toBe(200);
    const hits = (searchBody.body.notes ?? []) as Array<{
      id: string;
      title: string;
      snippet?: string;
    }>;
    const titles = hits.map((h) => h.title);
    expect(titles).toContain('搜索命中笔记');
    expect(titles).toContain('quick');
    expect(titles).toContain('needle-md');
    expect(hits.some((h) => h.id === note.id)).toBe(true);
    for (const hit of hits) {
      expect(hit.snippet?.toLowerCase()).toContain('needle');
    }

    const emptyRes = createRes();
    await handlers.handleSearchNotebooks(
      createReq('GET', '/v1/notebooks/search?q='),
      emptyRes.res,
      '/v1/notebooks/search?q='
    );
    expect(emptyRes.read().status).toBe(400);
  });

  it('来源/作用域：笔记 metadata 与速记 frontmatter 可识别，并写入审计日志', async () => {
    const createResult = createRes();
    await handlers.handleCreateNotebook(
      createReq('POST', '/v1/notebooks', {
        title: '来源作用域笔记',
        content: 'body',
        source: 'chat-save',
        scope: 'workspace',
      }),
      createResult.res
    );
    const createdBody = createResult.read();
    expect(createdBody.status).toBe(200);
    const created = createdBody.body.notebook as {
      id: string;
      revision?: string;
      source?: string;
      scope?: string;
    };
    expect(created.source).toBe('chat-save');
    expect(created.scope).toBe('workspace');

    const quickDir = join(root, 'knowledge', 'quick-notes');
    mkdirSync(quickDir, { recursive: true });
    const quickPath = join(quickDir, 'provenance.md');
    writeFileSync(
      quickPath,
      [
        '---',
        'title: "provenance"',
        'source: "quick-note"',
        'savedFrom: "sess-1"',
        '---',
        '',
        'quick body',
      ].join('\n'),
      'utf8'
    );
    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const summary = (
      (listRes.read().body.notebooks ?? []) as Array<{
        path?: string;
        source?: string;
        scope?: string;
      }>
    ).find((n) => n.path === quickPath);
    expect(summary).toBeDefined();
    expect(summary!.source).toBe('quick-note');
    expect(summary!.scope).toBe('user');

    // 更新 + 删除写入审计日志
    const putRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', {
        title: '来源作用域笔记',
        content: 'body2',
        expectedRevision: created.revision,
        scope: 'session',
      }),
      putRes.res,
      created.id
    );
    const updatedBody = putRes.read();
    expect(updatedBody.status).toBe(200);
    expect((updatedBody.body.notebook as { scope?: string }).scope).toBe(
      'session'
    );
    const updatedRevision = (updatedBody.body.notebook as { revision?: string })
      .revision;

    const conflictRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', {
        title: '来源作用域笔记',
        content: 'stale',
        expectedRevision: created.revision,
      }),
      conflictRes.res,
      created.id
    );
    expect(conflictRes.read().status).toBe(409);

    const delRes = createRes();
    await handlers.handleDeleteNotebook(
      createReq('DELETE', `/v1/notebooks/${created.id}`),
      delRes.res,
      created.id
    );
    expect(delRes.read().status).toBe(200);

    const auditPath = join(root, 'data', 'notes-audit.log');
    expect(existsSync(auditPath)).toBe(true);
    const entries = readFileSync(auditPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map(
        (line) =>
          JSON.parse(line) as {
            action: string;
            target?: { title?: string; id?: string };
          }
      )
      .filter((entry) => entry.target?.title === '来源作用域笔记');
    const actions = entries.map((entry) => entry.action);
    expect(actions).toContain('create');
    expect(actions).toContain('update');
    expect(actions).toContain('delete');
    expect(actions).toContain('conflict');
    expect(updatedRevision).toBeTruthy();
  });

  it('列表分页/作用域过滤与搜索作用域过滤', async () => {
    const createScoped = async (title: string, scope: string) => {
      const r = createRes();
      await handlers.handleCreateNotebook(
        createReq('POST', '/v1/notebooks', {
          title,
          content: `分页needle-${title}`,
          scope,
        }),
        r.res
      );
      const body = r.read();
      expect(body.status).toBe(200);
      return (body.body.notebook as { id: string; scope?: string }).id;
    };
    const ws1 = await createScoped('分页WS1', 'workspace');
    const ws2 = await createScoped('分页WS2', 'workspace');
    const user1 = await createScoped('分页USER1', 'user');

    const page1 = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks?scope=workspace&limit=1&offset=0'),
      page1.res
    );
    const p1Body = page1.read();
    expect(p1Body.status).toBe(200);
    const p1Notes = (p1Body.body.notebooks ?? []) as Array<{
      id: string;
      scope?: string;
    }>;
    expect(p1Notes.length).toBe(1);
    expect(p1Notes[0].scope).toBe('workspace');
    expect(p1Body.body.total).toBe(2);

    const page2 = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks?scope=workspace&limit=1&offset=1'),
      page2.res
    );
    const p2Notes = (page2.read().body.notebooks ?? []) as Array<{
      id: string;
    }>;
    expect(p2Notes.length).toBe(1);
    expect(p2Notes[0].id).not.toBe(p1Notes[0].id);
    const wsIds = [ws1, ws2];
    expect(wsIds).toContain(p1Notes[0].id);
    expect(wsIds).toContain(p2Notes[0].id);

    const sessionOnly = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks?scope=session'),
      sessionOnly.res
    );
    const sessionNotes = (sessionOnly.read().body.notebooks ?? []) as Array<{
      id: string;
    }>;
    expect(sessionNotes.some((n) => n.id === user1)).toBe(false);
    expect(sessionNotes.some((n) => wsIds.includes(n.id))).toBe(false);

    const searchWs = createRes();
    await handlers.handleSearchNotebooks(
      createReq('GET', '/v1/notebooks/search?q=分页needle&scope=workspace'),
      searchWs.res,
      '/v1/notebooks/search?q=分页needle&scope=workspace'
    );
    const searchBody = searchWs.read();
    expect(searchBody.status).toBe(200);
    const hits = (searchBody.body.notes ?? []) as Array<{
      id: string;
      scope?: string;
    }>;
    expect(hits.length).toBeGreaterThanOrEqual(2);
    for (const hit of hits) {
      expect(hit.scope).toBe('workspace');
      expect(wsIds).toContain(hit.id);
    }
  });

  it('统计端点返回总数/格式/来源/作用域/回收站计数', async () => {
    const create = async (title: string, scope: string, source: string) => {
      const r = createRes();
      await handlers.handleCreateNotebook(
        createReq('POST', '/v1/notebooks', {
          title,
          content: `stats-${title}`,
          scope,
          source,
        }),
        r.res
      );
      expect(r.read().status).toBe(200);
    };
    await create('统计笔记A', 'workspace', 'chat-save');
    await create('统计笔记B', 'session', 'auto-memory');

    const searchRes = createRes();
    await handlers.handleSearchNotebooks(
      createReq('GET', '/v1/notebooks/search?q=stats'),
      searchRes.res,
      '/v1/notebooks/search?q=stats'
    );
    expect(searchRes.read().status).toBe(200);

    const statsRes = createRes();
    await handlers.handleListNotebookStats(
      createReq('GET', '/v1/notebooks/stats'),
      statsRes.res
    );
    const statsBody = statsRes.read();
    expect(statsBody.status).toBe(200);
    const stats = statsBody.body.stats as {
      total: number;
      byFormat: Record<string, number>;
      bySource: Record<string, number>;
      byScope: Record<string, number>;
      trashed: number;
    };
    expect(stats.total).toBeGreaterThanOrEqual(2);
    expect(stats.bySource['chat-save']).toBeGreaterThanOrEqual(1);
    expect(stats.bySource['auto-memory']).toBeGreaterThanOrEqual(1);
    expect(stats.byScope['workspace']).toBeGreaterThanOrEqual(1);
    expect(stats.byScope['session']).toBeGreaterThanOrEqual(1);
    expect(typeof stats.byFormat['notebook']).toBe('number');
    expect(typeof stats.trashed).toBe('number');
    expect(typeof (stats as unknown as { snapshots?: number }).snapshots).toBe(
      'number'
    );
    expect(typeof (stats as unknown as { autoNotes?: number }).autoNotes).toBe(
      'number'
    );
    const cacheStats = (
      stats as unknown as {
        cache?: { entries: number; hits: number; misses: number };
      }
    ).cache;
    expect(typeof cacheStats?.entries).toBe('number');
    expect(typeof cacheStats?.hits).toBe('number');
    expect(typeof cacheStats?.misses).toBe('number');
    const searchStats = (
      stats as unknown as {
        search?: { count: number; avgMs: number; lastMs: number };
      }
    ).search;
    expect(searchStats?.count).toBeGreaterThanOrEqual(1);
    expect(searchStats?.avgMs).toBeGreaterThanOrEqual(0);
    expect(searchStats?.lastMs).toBeGreaterThanOrEqual(0);
  });

  it('标签：笔记与 Markdown frontmatter 可读写并支持 tag 过滤；审计日志可查询', async () => {
    const createResult = createRes();
    await handlers.handleCreateNotebook(
      createReq('POST', '/v1/notebooks', {
        title: '标签笔记',
        content: 'tag body',
        tags: ['工作', ' 重要 ', '工作'],
      }),
      createResult.res
    );
    const created = createResult.read().body.notebook as {
      id: string;
      revision?: string;
      tags?: string[];
    };
    expect(created.tags).toEqual(['工作', '重要']);

    const putRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', {
        title: '标签笔记',
        content: 'tag body2',
        expectedRevision: created.revision,
        tags: '新标签, 工作',
      }),
      putRes.res,
      created.id
    );
    const updatedBody = putRes.read();
    expect(updatedBody.status).toBe(200);
    const updatedNote = updatedBody.body.notebook as {
      tags?: string[];
      source?: string;
    };
    expect(updatedNote.tags).toEqual(['新标签', '工作']);
    expect(updatedNote.source).toBe('manual');

    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const mdPath = join(notesDir, 'tags-md.md');
    writeFileSync(
      mdPath,
      '---\ntags: "alpha, beta"\nsource: "manual"\n---\n\nold body',
      'utf8'
    );
    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const mdSummary = (
      (listRes.read().body.notebooks ?? []) as Array<{
        id: string;
        path?: string;
        tags?: string[];
      }>
    ).find((n) => n.path === mdPath);
    expect(mdSummary).toBeDefined();
    expect(mdSummary!.tags).toEqual(['alpha', 'beta']);

    const mdPutRes = createRes();
    await handlers.handleUpdateNotebook(
      createReq('PUT', '/v1/notebooks/x', {
        content: '---\ntags: "alpha, beta"\nsource: "manual"\n---\n\nold body',
        tags: ['gamma'],
      }),
      mdPutRes.res,
      mdSummary!.id
    );
    const mdUpdated = mdPutRes.read();
    expect(mdUpdated.status).toBe(200);
    expect((mdUpdated.body.notebook as { tags?: string[] }).tags).toEqual([
      'gamma',
    ]);
    const mdRaw = readFileSync(mdPath, 'utf8');
    expect(mdRaw).toContain('tags: "gamma"');
    expect(mdRaw).toContain('old body');

    const filteredRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks?tag=gamma'),
      filteredRes.res
    );
    const filtered = (filteredRes.read().body.notebooks ?? []) as Array<{
      path?: string;
      title?: string;
    }>;
    expect(filtered.some((n) => n.path === mdPath)).toBe(true);
    expect(filtered.some((n) => n.title === '标签笔记')).toBe(false);

    const auditRes = createRes();
    await handlers.handleListNoteAudit(
      createReq('GET', '/v1/notebooks/audit?limit=20'),
      auditRes.res,
      '/v1/notebooks/audit?limit=20'
    );
    const auditBody = auditRes.read();
    expect(auditBody.status).toBe(200);
    const entries = (auditBody.body.entries ?? []) as Array<{
      action: string;
      target?: { title?: string };
    }>;
    expect(
      entries.some(
        (entry) =>
          entry.action === 'create' && entry.target?.title === '标签笔记'
      )
    ).toBe(true);
  });

  it('Markdown 重命名：同目录移动、保留内容/标签，冲突与非法标题被拒绝', async () => {
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const oldPath = join(notesDir, 'rename-old.md');
    writeFileSync(oldPath, '---\ntags: "a"\n---\n\nbody content', 'utf8');
    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const summary = (
      (listRes.read().body.notebooks ?? []) as Array<{
        id: string;
        path?: string;
      }>
    ).find((n) => n.path === oldPath);
    expect(summary).toBeDefined();

    const renameRes = createRes();
    await handlers.handleRenameNotebook(
      createReq('POST', '/v1/notebooks/x/rename', { title: 'rename-new' }),
      renameRes.res,
      summary!.id
    );
    const renamedBody = renameRes.read();
    expect(renamedBody.status).toBe(200);
    const renamed = renamedBody.body.notebook as {
      id: string;
      title: string;
      path: string;
      tags?: string[];
      content: string;
    };
    const newPath = join(notesDir, 'rename-new.md');
    expect(renamed.path).toBe(newPath);
    expect(renamed.title).toBe('rename-new');
    expect(renamed.tags).toEqual(['a']);
    expect(renamed.content).toContain('body content');
    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(newPath)).toBe(true);
    const snapshotsAfterRename = createRes();
    await handlers.handleListSnapshots(
      createReq('GET', '/v1/notebooks/x/snapshots'),
      snapshotsAfterRename.res,
      renamed.id
    );
    expect(
      ((snapshotsAfterRename.read().body.snapshots ?? []) as unknown[]).length
    ).toBeGreaterThanOrEqual(1);

    // 目标已存在 ⇒ 409
    const otherPath = join(notesDir, 'rename-other.md');
    writeFileSync(otherPath, '# other', 'utf8');
    const listRes2 = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes2.res
    );
    const other = (
      (listRes2.read().body.notebooks ?? []) as Array<{
        id: string;
        path?: string;
      }>
    ).find((n) => n.path === otherPath);
    expect(other).toBeDefined();
    const conflictRes = createRes();
    await handlers.handleRenameNotebook(
      createReq('POST', '/v1/notebooks/x/rename', { title: 'rename-new' }),
      conflictRes.res,
      other!.id
    );
    expect(conflictRes.read().status).toBe(409);
    expect(existsSync(otherPath)).toBe(true);

    // 非法标题 ⇒ 400
    const badRes = createRes();
    await handlers.handleRenameNotebook(
      createReq('POST', '/v1/notebooks/x/rename', { title: '   ' }),
      badRes.res,
      renamed.id
    );
    expect(badRes.read().status).toBe(400);
  });

  it('批量删除：成功/失败逐项返回，删除项进入回收站', async () => {
    const n1 = await createNote('批量删除1', 'b1');
    const n2 = await createNote('批量删除2', 'b2');
    const batchRes = createRes();
    await handlers.handleBatchDeleteNotebooks(
      createReq('POST', '/v1/notebooks/batch-delete', {
        ids: [n1.id, n2.id, 'missing-note-id'],
      }),
      batchRes.res
    );
    const batchBody = batchRes.read();
    expect(batchBody.status).toBe(200);
    const result = batchBody.body as {
      deleted: string[];
      failed: Array<{ id: string; message: string }>;
    };
    expect(result.deleted).toContain(n1.id);
    expect(result.deleted).toContain(n2.id);
    expect(result.failed.some((f) => f.id === 'missing-note-id')).toBe(true);
    expect((await getNote(n1.id)).status).toBe(404);
    expect((await getNote(n2.id)).status).toBe(404);

    const trashRes = createRes();
    await handlers.handleListNotebookTrash(
      createReq('GET', '/v1/notebooks/trash'),
      trashRes.res
    );
    const trashTitles = (
      (trashRes.read().body.trash ?? []) as Array<{ title: string }>
    ).map((t) => t.title);
    expect(trashTitles).toContain('批量删除1');
    expect(trashTitles).toContain('批量删除2');

    const badRes = createRes();
    await handlers.handleBatchDeleteNotebooks(
      createReq('POST', '/v1/notebooks/batch-delete', { ids: [] }),
      badRes.res
    );
    expect(badRes.read().status).toBe(400);
  });

  it('Markdown 移动到文件夹：同根目录内建子目录移动，拒绝穿越与目标冲突', async () => {
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const srcPath = join(notesDir, 'move-src.md');
    writeFileSync(srcPath, '# move me', 'utf8');
    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const summary = (
      (listRes.read().body.notebooks ?? []) as Array<{
        id: string;
        path?: string;
      }>
    ).find((n) => n.path === srcPath);
    expect(summary).toBeDefined();

    const moveRes = createRes();
    await handlers.handleMoveNotebook(
      createReq('POST', '/v1/notebooks/x/move', { folder: '子目录/项目' }),
      moveRes.res,
      summary!.id
    );
    const movedBody = moveRes.read();
    expect(movedBody.status).toBe(200);
    const moved = movedBody.body.notebook as {
      id: string;
      path: string;
      content: string;
    };
    const targetPath = join(notesDir, '子目录', '项目', 'move-src.md');
    expect(moved.path).toBe(targetPath);
    expect(moved.content).toContain('# move me');
    expect(existsSync(targetPath)).toBe(true);
    expect(existsSync(srcPath)).toBe(false);
    // 子文件夹内笔记仍可被统一列表/搜索发现，且快照随路径迁移保留
    const listAfterMove = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listAfterMove.res
    );
    expect(
      (
        (listAfterMove.read().body.notebooks ?? []) as Array<{
          path?: string;
        }>
      ).some((n) => n.path === targetPath)
    ).toBe(true);
    const searchAfterMove = createRes();
    await handlers.handleSearchNotebooks(
      createReq('GET', '/v1/notebooks/search?q=move%20me'),
      searchAfterMove.res,
      '/v1/notebooks/search?q=move%20me'
    );
    expect(
      (
        (searchAfterMove.read().body.notes ?? []) as Array<{
          path?: string;
        }>
      ).some((n) => n.path === targetPath)
    ).toBe(true);
    const snapshotsAfterMove = createRes();
    await handlers.handleListSnapshots(
      createReq('GET', '/v1/notebooks/x/snapshots'),
      snapshotsAfterMove.res,
      moved.id
    );
    expect(
      ((snapshotsAfterMove.read().body.snapshots ?? []) as unknown[]).length
    ).toBeGreaterThanOrEqual(1);

    const badRes = createRes();
    await handlers.handleMoveNotebook(
      createReq('POST', '/v1/notebooks/x/move', { folder: '../escape' }),
      badRes.res,
      moved.id
    );
    expect(badRes.read().status).toBe(400);

    // 目标文件名已存在 ⇒ 409
    const otherPath = join(notesDir, 'move-src.md');
    writeFileSync(otherPath, '# other', 'utf8');
    const listRes2 = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes2.res
    );
    const other = (
      (listRes2.read().body.notebooks ?? []) as Array<{
        id: string;
        path?: string;
      }>
    ).find((n) => n.path === otherPath);
    expect(other).toBeDefined();
    const conflictRes = createRes();
    await handlers.handleMoveNotebook(
      createReq('POST', '/v1/notebooks/x/move', {
        folder: '子目录/项目',
      }),
      conflictRes.res,
      other!.id
    );
    expect(conflictRes.read().status).toBe(409);
    expect(existsSync(otherPath)).toBe(true);
  });

  it('审计日志超过大小上限自动轮转并保留最近条目', async () => {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const auditPath = join(dataDir, 'notes-audit.log');
    const lines = Array.from({ length: 15000 }, (_, i) =>
      JSON.stringify({
        timestamp: i,
        action: 'update',
        target: { title: `old-${i}` },
        result: 'success',
      })
    );
    writeFileSync(auditPath, `${lines.join('\n')}\n`, 'utf8');

    const createResult = createRes();
    await handlers.handleCreateNotebook(
      createReq('POST', '/v1/notebooks', {
        title: '轮转测试笔记',
        content: 'rotate',
      }),
      createResult.res
    );
    expect(createResult.read().status).toBe(200);
    const afterLines = readFileSync(auditPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    expect(afterLines.length).toBeLessThan(5000);
    expect(afterLines.some((line) => line.includes('轮转测试笔记'))).toBe(true);
    expect(afterLines.some((line) => line.includes('old-0"'))).toBe(false);
    expect(afterLines.some((line) => line.includes('old-14999'))).toBe(true);
  });

  it('回收站永久删除：支持单条清除与清空回收站', async () => {
    const n1 = await createNote('清空笔记1', 'x');
    const n2 = await createNote('清空笔记2', 'y');
    for (const note of [n1, n2]) {
      const del = createRes();
      await handlers.handleDeleteNotebook(
        createReq('DELETE', '/v1/notebooks/x'),
        del.res,
        note.id
      );
      expect(del.read().status).toBe(200);
    }
    const list1 = createRes();
    await handlers.handleListNotebookTrash(
      createReq('GET', '/v1/notebooks/trash'),
      list1.res
    );
    const items = (list1.read().body.trash ?? []) as Array<{
      trashId: string;
      title: string;
    }>;
    const item1 = items.find((i) => i.title === '清空笔记1');
    const item2 = items.find((i) => i.title === '清空笔记2');
    expect(item1).toBeDefined();
    expect(item2).toBeDefined();

    const purgeOne = createRes();
    await handlers.handlePurgeNotebookTrash(
      createReq('DELETE', `/v1/notebooks/trash/${item1!.trashId}`),
      purgeOne.res,
      item1!.trashId
    );
    expect(purgeOne.read().status).toBe(200);
    expect(
      existsSync(
        join(root, 'data', 'notebooks', '.trash', `${item1!.trashId}.json`)
      )
    ).toBe(false);
    const list2 = createRes();
    await handlers.handleListNotebookTrash(
      createReq('GET', '/v1/notebooks/trash'),
      list2.res
    );
    const titles2 = (
      (list2.read().body.trash ?? []) as Array<{ title: string }>
    ).map((i) => i.title);
    expect(titles2).not.toContain('清空笔记1');
    expect(titles2).toContain('清空笔记2');

    // 清空回收站
    const purgeAll = createRes();
    await handlers.handlePurgeNotebookTrash(
      createReq('DELETE', '/v1/notebooks/trash'),
      purgeAll.res
    );
    expect(purgeAll.read().status).toBe(200);
    const list3 = createRes();
    await handlers.handleListNotebookTrash(
      createReq('GET', '/v1/notebooks/trash'),
      list3.res
    );
    expect((list3.read().body.trash ?? []) as unknown[]).toHaveLength(0);

    const badId = createRes();
    await handlers.handlePurgeNotebookTrash(
      createReq('DELETE', '/v1/notebooks/trash/..bad'),
      badId.res,
      '../bad'
    );
    expect(badId.read().status).toBe(400);
  });

  it('Markdown 详情缓存可感知外部修改（mtime/size 变化）', async () => {
    const notesDir = join(root, 'data', 'notebooks');
    mkdirSync(notesDir, { recursive: true });
    const mdPath = join(notesDir, 'cache-md.md');
    writeFileSync(mdPath, '# v1', 'utf8');
    const listRes = createRes();
    await handlers.handleListNotebooks(
      createReq('GET', '/v1/notebooks'),
      listRes.res
    );
    const id = (
      (listRes.read().body.notebooks ?? []) as Array<{
        id: string;
        path?: string;
      }>
    ).find((n) => n.path === mdPath)!.id;
    const get1 = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/x'),
      get1.res,
      id
    );
    expect((get1.read().body.notebook as { content: string }).content).toBe(
      '# v1'
    );

    writeFileSync(mdPath, '# v2 with longer content', 'utf8');
    const get2 = createRes();
    await handlers.handleGetNotebook(
      createReq('GET', '/v1/notebooks/x'),
      get2.res,
      id
    );
    expect((get2.read().body.notebook as { content: string }).content).toBe(
      '# v2 with longer content'
    );
  });

  it('自动沉淀设置：读取/更新配置项并校验非法值', async () => {
    const manager = getConfigManager();
    const getSpy = spyOn(manager, 'getValue').mockImplementation(((
      key: string,
      def?: unknown
    ) => {
      if (key === 'notes.autoCapture.enabled') return true;
      if (key === 'notes.autoCapture.useLlm') return false;
      if (key === 'notes.autoCapture.maxNotes') return 30;
      return def;
    }) as never);
    const setSpy = spyOn(manager, 'setConfigValue').mockImplementation(
      (() => undefined) as never
    );
    try {
      const getRes = createRes();
      await handlers.handleGetNotebookSettings(
        createReq('GET', '/v1/notebooks/settings'),
        getRes.res
      );
      const got = getRes.read();
      expect(got.status).toBe(200);
      expect(got.body.settings).toEqual({
        autoCapture: { enabled: true, useLlm: false, maxNotes: 30 },
      });

      const putRes = createRes();
      await handlers.handleUpdateNotebookSettings(
        createReq('PUT', '/v1/notebooks/settings', {
          autoCapture: { enabled: false, useLlm: true, maxNotes: 20 },
        }),
        putRes.res
      );
      expect(putRes.read().status).toBe(200);
      expect(setSpy).toHaveBeenCalledWith('notes.autoCapture.enabled', false);
      expect(setSpy).toHaveBeenCalledWith('notes.autoCapture.useLlm', true);
      expect(setSpy).toHaveBeenCalledWith('notes.autoCapture.maxNotes', 20);

      const badRange = createRes();
      await handlers.handleUpdateNotebookSettings(
        createReq('PUT', '/v1/notebooks/settings', {
          autoCapture: { maxNotes: 0 },
        }),
        badRange.res
      );
      expect(badRange.read().status).toBe(400);

      const badType = createRes();
      await handlers.handleUpdateNotebookSettings(
        createReq('PUT', '/v1/notebooks/settings', {
          autoCapture: { enabled: 'yes' },
        }),
        badType.res
      );
      expect(badType.read().status).toBe(400);

      const missing = createRes();
      await handlers.handleUpdateNotebookSettings(
        createReq('PUT', '/v1/notebooks/settings', {}),
        missing.res
      );
      expect(missing.read().status).toBe(400);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });

  it('笔记摘要索引：返回最近更新的笔记摘要，limit 生效', async () => {
    const r1 = createRes();
    await handlers.handleCreateNotebook(
      createReq('POST', '/v1/notebooks', {
        title: '摘要笔记A',
        content: '摘要内容A',
        scope: 'workspace',
        source: 'chat-save',
      }),
      r1.res
    );
    expect(r1.read().status).toBe(200);
    await createNote('摘要笔记B', '摘要内容B');
    const digestRes = createRes();
    await handlers.handleGetNotebookDigest(
      createReq('GET', '/v1/notebooks/digest?limit=50'),
      digestRes.res
    );
    const got = digestRes.read();
    expect(got.status).toBe(200);
    const entries = (got.body.entries ?? []) as Array<{
      title: string;
      summary?: string;
      scope?: string;
      source?: string;
      path?: string;
    }>;
    expect(got.body.total).toBeGreaterThanOrEqual(entries.length);
    expect(entries.some((e) => e.title === '摘要笔记A')).toBe(true);
    const a = entries.find((e) => e.title === '摘要笔记A');
    expect(a?.scope).toBe('workspace');
    expect(a?.source).toBe('chat-save');
    expect(typeof a?.summary).toBe('string');
    expect(typeof a?.path).toBe('string');

    const limited = createRes();
    await handlers.handleGetNotebookDigest(
      createReq('GET', '/v1/notebooks/digest?limit=1'),
      limited.res
    );
    expect(((limited.read().body.entries ?? []) as unknown[]).length).toBe(1);
  });

  it('外部修改 .ipynb 后 GET 能读到最新内容与新 revision', async () => {
    const note = await createNote('外部修改', 'initial');
    expect(note.path).toBeTruthy();
    const raw = JSON.parse(readFileSync(note.path!, 'utf8')) as {
      cells: Array<{
        cell_type?: string;
        type?: string;
        source?: string[];
        content?: string;
      }>;
    };
    const cell = raw.cells.find(
      (c) => c.cell_type === 'markdown' || c.type === 'markdown'
    );
    expect(cell).toBeDefined();
    cell!.source = ['# external-edit'];
    cell!.content = '# external-edit';
    writeFileSync(note.path!, JSON.stringify(raw, null, 2), 'utf8');

    const got = await getNote(note.id);
    expect(got.status).toBe(200);
    const notebook = got.body.notebook as {
      content: string;
      revision?: string;
    };
    expect(notebook.content).toBe('# external-edit');
    expect(notebook.revision).toBeTruthy();
    expect(notebook.revision).not.toBe(note.revision);
  });
});
