import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import http from 'node:http';
import { createNativeDocx } from '@openliri/tool-office';
import { OfficeEditSessionService } from '@openliri/office-doc/edit/OfficeEditSessionService';
import {
  handleDocEditSessionCreate,
  handleDocEditSessionGet,
  handleDocEditSessionApplyOperation,
  handleDocEditSessionUndo,
  handleDocEditSessionRedo,
  handleDocEditSessionCommit,
  handleDocEditSessionDiscard,
} from '@modules/doc/api/officeEditSessionHandlers';
import {
  resetOfficeEditSessionServiceForTest,
  setOfficeEditSessionServiceForTest,
} from '@openliri/office-doc/edit/OfficeEditSessionRuntime';
import { dispatchOfficeRoutes } from '../../../src/entrypoints/officeRouteFacades';

function mockReq(
  options: { url?: string; body?: unknown; method?: string } = {}
): http.IncomingMessage {
  const bodyText =
    options.body === undefined ? '' : JSON.stringify(options.body);
  const req = Readable.from(
    bodyText ? [bodyText] : []
  ) as unknown as http.IncomingMessage;
  req.url = options.url ?? '/';
  req.method = options.method ?? 'POST';
  req.headers = { host: '127.0.0.1:18990' } as http.IncomingHttpHeaders;
  return req;
}

function mockRes() {
  let status = 200;
  let body = '';
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(chunk?: string) {
      body = chunk ?? '';
      return res;
    },
    setHeader() {
      return res;
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read(): { status: number; body: Record<string, unknown> } {
      return {
        status,
        body: body ? (JSON.parse(body) as Record<string, unknown>) : {},
      };
    },
  };
}

describe('office edit-session HTTP handlers', () => {
  let dir = '';
  let outDir = '';
  let source = '';
  let service: OfficeEditSessionService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-edit-session-http-'));
    outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    source = createNativeDocx(
      'HTTP 文档',
      '# 旧标题\n\n旧正文',
      outDir
    ).filePath;
    let tick = 1_000;
    service = new OfficeEditSessionService({
      resolveOutputDir: () => outDir,
      editDeps: { isAvailable: async () => false },
      now: () => tick++,
      idFactory: () => 'http-sess-1',
    });
    setOfficeEditSessionServiceForTest(service);
  });

  afterEach(() => {
    resetOfficeEditSessionServiceForTest();
    rmSync(dir, { recursive: true, force: true });
  });

  it('完整 HTTP 流程：create → get → operations → undo → operations → commit', async () => {
    const before = readFileSync(source);
    let req = mockReq({ url: '/v1/doc/edit-sessions', body: { file: source } });
    let out = mockRes();
    await handleDocEditSessionCreate(req, out.res);
    let payload = out.read();
    expect(payload.status).toBe(200);
    expect(payload.body.success).toBe(true);
    const session = payload.body.session as { id: string; draftPath: string };
    expect(session.id).toBe('http-sess-1');
    expect(existsSync(session.draftPath)).toBe(true);
    expect(readFileSync(source).equals(before)).toBe(true);

    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}`,
      method: 'GET',
    });
    out = mockRes();
    await handleDocEditSessionGet(req, out.res);
    expect(out.read().status).toBe(200);
    expect((out.read().body.session as { revision: number }).revision).toBe(0);

    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}/operations`,
      body: {
        origin: 'user',
        expectedRevision: 0,
        operation: { op: 'set', path: '/body/p[1]', props: { text: '新标题' } },
      },
    });
    out = mockRes();
    await handleDocEditSessionApplyOperation(req, out.res);
    payload = out.read();
    expect(payload.status).toBe(200);
    expect((payload.body.result as { revision: number }).revision).toBe(1);
    expect(readFileSync(source).equals(before)).toBe(true);

    // stale revision → 409 REVISION_CONFLICT
    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}/operations`,
      body: {
        origin: 'ai',
        expectedRevision: 0,
        operation: {
          op: 'set',
          path: '/body/p[1]',
          props: { text: '冲突修改' },
        },
      },
    });
    out = mockRes();
    await handleDocEditSessionApplyOperation(req, out.res);
    expect(out.read().status).toBe(409);
    expect((out.read().body.error as { code?: string } | undefined)?.code).toBe(
      'REVISION_CONFLICT'
    );

    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}/undo`,
      body: { expectedRevision: 1 },
    });
    out = mockRes();
    await handleDocEditSessionUndo(req, out.res);
    payload = out.read();
    expect(payload.status).toBe(200);
    expect((payload.body.result as { revision: number }).revision).toBe(0);

    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}/redo`,
      body: { expectedRevision: 0 },
    });
    out = mockRes();
    await handleDocEditSessionRedo(req, out.res);
    payload = out.read();
    expect(payload.status).toBe(200);
    expect(
      (payload.body.result as { revision: number; redone?: boolean }).revision
    ).toBe(1);
    expect((payload.body.result as { redone?: boolean }).redone).toBe(true);

    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}/undo`,
      body: { expectedRevision: 1 },
    });
    out = mockRes();
    await handleDocEditSessionUndo(req, out.res);
    expect(out.read().status).toBe(200);

    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}/operations`,
      body: {
        origin: 'ai',
        expectedRevision: 0,
        operation: {
          op: 'set',
          path: '/body/p[1]',
          props: { text: 'AI 修改' },
        },
      },
    });
    out = mockRes();
    await handleDocEditSessionApplyOperation(req, out.res);
    expect(out.read().status).toBe(200);

    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}/commit`,
      body: { expectedRevision: 1 },
    });
    out = mockRes();
    await handleDocEditSessionCommit(req, out.res);
    payload = out.read();
    expect(payload.status).toBe(200);
    expect(payload.body.success).toBe(true);
    expect(
      (payload.body.commit as { historyEntryId?: string }).historyEntryId
    ).toBeTruthy();
    expect(readFileSync(source).equals(before)).toBe(false);
    expect(existsSync(session.draftPath)).toBe(false);

    req = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}`,
      method: 'GET',
    });
    out = mockRes();
    await handleDocEditSessionGet(req, out.res);
    expect(out.read().status).toBe(404);
  });

  it('commit mode=copy：另存副本不改原文件；非法 mode 返回 400', async () => {
    const before = readFileSync(source);
    await service.create(source);
    await service.applyOperation('http-sess-1', {
      origin: 'user',
      operation: {
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'HTTP 副本' },
      },
      expectedRevision: 0,
    });
    let req = mockReq({
      url: '/v1/doc/edit-sessions/http-sess-1/commit',
      body: { expectedRevision: 1, mode: 'bad-mode' },
    });
    let out = mockRes();
    await handleDocEditSessionCommit(req, out.res);
    expect(out.read().status).toBe(400);
    expect(await service.get('http-sess-1')).not.toBeNull();

    req = mockReq({
      url: '/v1/doc/edit-sessions/http-sess-1/commit',
      body: {
        expectedRevision: 1,
        mode: 'copy',
        filename: 'HTTP-副本',
      },
    });
    out = mockRes();
    await handleDocEditSessionCommit(req, out.res);
    const payload = out.read();
    expect(payload.status).toBe(200);
    const commit = payload.body.commit as {
      mode: string;
      savedAsCopy: boolean;
      filePath: string;
    };
    expect(commit.mode).toBe('copy');
    expect(commit.savedAsCopy).toBe(true);
    expect(commit.filePath).toBe(join(outDir, 'HTTP-副本.docx'));
    expect(existsSync(commit.filePath)).toBe(true);
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(await service.get('http-sess-1')).toBeNull();
  });

  it('discard 清理草稿且不改原文件；错误输入返回 400/404', async () => {
    const before = readFileSync(source);
    const req = mockReq({
      url: '/v1/doc/edit-sessions',
      body: { file: source },
    });
    let out = mockRes();
    await handleDocEditSessionCreate(req, out.res);
    const session = out.read().body.session as {
      id: string;
      draftPath: string;
    };

    const bad = mockReq({ url: '/v1/doc/edit-sessions', body: {} });
    out = mockRes();
    await handleDocEditSessionCreate(bad, out.res);
    expect(out.read().status).toBe(400);

    const discardReq = mockReq({
      url: `/v1/doc/edit-sessions/${session.id}/discard`,
      body: {},
    });
    out = mockRes();
    await handleDocEditSessionDiscard(discardReq, out.res);
    expect(out.read().status).toBe(200);
    expect(existsSync(session.draftPath)).toBe(false);
    expect(readFileSync(source).equals(before)).toBe(true);

    const missing = mockReq({
      url: '/v1/doc/edit-sessions/no-such-session',
      method: 'GET',
    });
    out = mockRes();
    await handleDocEditSessionGet(missing, out.res);
    expect(out.read().status).toBe(404);
  });

  it('GET /v1/doc/pdf-form-fields 直接读取原始 PDF 表单字段（不创建会话）', async () => {
    const fixture = readFileSync(
      join(import.meta.dir, '../../fixtures/pdf-form.pdf')
    );
    const pdfPath = join(outDir, 'form.pdf');
    writeFileSync(pdfPath, fixture);
    const req = mockReq({
      url: `/v1/doc/pdf-form-fields?path=${encodeURIComponent(pdfPath)}`,
      method: 'GET',
    });
    const out = mockRes();
    const handled = await dispatchOfficeRoutes(
      'GET',
      '/v1/doc/pdf-form-fields',
      req,
      out.res
    );
    expect(handled).toBe(true);
    const payload = out.read();
    expect(payload.status).toBe(200);
    const fields = payload.body.fields as Array<{
      name: string;
      required?: boolean;
    }>;
    expect(fields.some((field) => field.name === 'name')).toBe(true);
    expect(
      fields.some((field) => field.name === 'email' && field.required)
    ).toBe(true);
    // 不创建草稿目录/会话
    expect(existsSync(join(outDir, '.office-drafts'))).toBe(false);
  });

  it('office route facade 分发 /v1/doc/edit-sessions 路径', async () => {
    const req = mockReq({
      url: '/v1/doc/edit-sessions',
      body: { file: source },
    });
    const out = mockRes();
    const handled = await dispatchOfficeRoutes(
      'POST',
      '/v1/doc/edit-sessions',
      req,
      out.res
    );
    expect(handled).toBe(true);
    expect(out.read().status).toBe(200);

    const getReq = mockReq({
      url: '/v1/doc/edit-sessions/http-sess-1',
      method: 'GET',
    });
    const getOut = mockRes();
    const handledGet = await dispatchOfficeRoutes(
      'GET',
      '/v1/doc/edit-sessions/http-sess-1',
      getReq,
      getOut.res
    );
    expect(handledGet).toBe(true);
    expect(getOut.read().status).toBe(200);
  });
});
