/**
 * Issue #866：handleUpdateKnowledge 请求体/目标校验。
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
import { handleUpdateKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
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
  home = mkdtempSync(join(tmpdir(), 'kb-legacy-body-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'default', 'legacy.md'),
    '---\ntitle: Old\n---\n\nold body',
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

function makeExchange(body: unknown): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const raw = JSON.stringify(body);
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/default/legacy.md';
  let status = 0;
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: () => resObj,
  } as unknown as http.ServerResponse;
  req.push(raw);
  req.push(null);
  return { req, resObj, status: () => status };
}

describe('旧版更新请求体校验', () => {
  it('空/非法 body 返回 400 不覆盖文档，目录目标 404', async () => {
    const filePath = join(home, 'knowledge', 'default', 'legacy.md');
    const before = readFileSync(filePath, 'utf-8');
    for (const body of [{}, null, { title: 123 }, { title: '   ' }]) {
      const ex = makeExchange(body);
      await handleUpdateKnowledge(ex.req, ex.resObj, 'default/legacy.md');
      expect(ex.status()).toBe(400);
      expect(readFileSync(filePath, 'utf-8')).toBe(before);
    }

    const ok = makeExchange({ title: 'New' });
    await handleUpdateKnowledge(ok.req, ok.resObj, 'default/legacy.md');
    expect(ok.status()).toBe(200);
    const updated = readFileSync(filePath, 'utf-8');
    expect(updated).not.toContain('# undefined');
    expect(updated).toContain('New');

    const dir = makeExchange({ title: 'X' });
    await handleUpdateKnowledge(dir.req, dir.resObj, 'default');
    expect(dir.status()).toBe(404);
  });
});
