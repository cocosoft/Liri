/**
 * Issue #1002：批量删除/批量标签处理器请求体校验。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from 'bun:test';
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
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleBatchDeleteKnowledge,
  handleBatchTagKnowledge,
} from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      parseKnowledgeTags: async () => [],
      rebuildKnowledgeDigest: async () => {},
    }) as never
);
const clearSpy = spyOn(
  CoreAPIImpl.prototype,
  'clearKnowledgeDocsCache'
).mockImplementation(async () => {});

afterAll(() => {
  opsSpy.mockRestore();
  clearSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-batch-body-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'default', 'a.md'),
    '---\ntitle: A\n---\n\nbody A',
    'utf-8'
  );
  writeFileSync(
    join(home, 'knowledge', 'default', 'b.md'),
    '---\ntitle: B\n---\n\nbody B',
    'utf-8'
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(
  raw: string,
  url: string
): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
  payload: () => string;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = url;
  let status = 0;
  let payload = '';
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: (chunk?: string) => {
      payload = chunk ?? '';
      return resObj;
    },
  } as unknown as http.ServerResponse;
  req.push(raw);
  req.push(null);
  return { req, resObj, status: () => status, payload: () => payload };
}

describe('批量操作请求体校验', () => {
  it('非法 body/字段返回 400 不改文件；合法删除与打标正常', async () => {
    const badBodies = [
      'null',
      '[]',
      'not-json',
      JSON.stringify({ ids: 123 }),
      JSON.stringify({ ids: [123] }),
    ];
    for (const raw of badBodies) {
      const del = makeExchange(raw, '/v1/knowledge/batch-delete');
      await handleBatchDeleteKnowledge(del.req, del.resObj);
      expect(del.status()).toBe(400);
    }
    for (const raw of [
      ...badBodies,
      JSON.stringify({ ids: ['default/a.md'], tags: [123] }),
    ]) {
      const tag = makeExchange(raw, '/v1/knowledge/batch-tag');
      await handleBatchTagKnowledge(tag.req, tag.resObj);
      expect(tag.status()).toBe(400);
    }
    expect(existsSync(join(home, 'knowledge', 'default', 'a.md'))).toBe(true);
    expect(existsSync(join(home, 'knowledge', 'default', 'b.md'))).toBe(true);

    const delOk = makeExchange(
      JSON.stringify({ ids: ['default/a.md'] }),
      '/v1/knowledge/batch-delete'
    );
    await handleBatchDeleteKnowledge(delOk.req, delOk.resObj);
    expect(delOk.status()).toBe(200);
    expect(JSON.parse(delOk.payload())).toEqual({ deleted: 1 });
    expect(existsSync(join(home, 'knowledge', 'default', 'a.md'))).toBe(false);

    const tagOk = makeExchange(
      JSON.stringify({ ids: ['default/b.md'], tags: ['x'] }),
      '/v1/knowledge/batch-tag'
    );
    await handleBatchTagKnowledge(tagOk.req, tagOk.resObj);
    expect(tagOk.status()).toBe(200);
    expect(JSON.parse(tagOk.payload())).toEqual({ updated: 1 });
    expect(
      readFileSync(join(home, 'knowledge', 'default', 'b.md'), 'utf-8')
    ).toContain('tags: ["x"]');
  });
});
