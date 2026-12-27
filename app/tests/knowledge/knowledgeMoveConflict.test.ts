/**
 * Issue #183：更新文档跨库移动时，目标同名文件不得被静默覆盖。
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
import { handleUpdateKnowledgeDoc } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      rebuildKnowledgeDigest: async () => {},
      parseKnowledgeTags: async () => [],
      parseKnowledgeFrontmatter: async () => ({}),
    }) as never
);
const clearCacheSpy = spyOn(
  CoreAPIImpl.prototype,
  'clearKnowledgeDocsCache'
).mockImplementation(async () => {});

afterAll(() => {
  opsSpy.mockRestore();
  clearCacheSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-move-conflict-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  mkdirSync(join(home, 'knowledge', 'other'), { recursive: true });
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
  payload: () => string;
  status: () => number;
} {
  const raw = JSON.stringify(body);
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/docs';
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
  return {
    req,
    resObj,
    payload: () => payload,
    status: () => status,
  };
}

describe('handleUpdateKnowledgeDoc 跨库移动冲突', () => {
  it('目标已存在同名文档时返回 409 且两边文件都不变', async () => {
    const sourcePath = join(home, 'knowledge', 'default', 'dup.md');
    const targetPath = join(home, 'knowledge', 'other', 'dup.md');
    writeFileSync(sourcePath, 'source body', 'utf-8');
    writeFileSync(targetPath, 'target body', 'utf-8');

    const { req, resObj, status } = makeExchange({
      docPath: 'default/dup.md',
      content: 'new source',
      base: 'other',
    });
    await handleUpdateKnowledgeDoc(req, resObj);

    expect(status()).toBe(409);
    expect(readFileSync(sourcePath, 'utf-8')).toBe('source body');
    expect(readFileSync(targetPath, 'utf-8')).toBe('target body');
  });

  it('目标无冲突时移动并更新内容', async () => {
    const sourcePath = join(home, 'knowledge', 'default', 'only.md');
    const targetPath = join(home, 'knowledge', 'other', 'only.md');
    writeFileSync(sourcePath, 'old body', 'utf-8');

    const { req, resObj, status } = makeExchange({
      docPath: 'default/only.md',
      content: 'new body',
      base: 'other',
    });
    await handleUpdateKnowledgeDoc(req, resObj);

    expect(status()).toBe(200);
    expect(existsSync(sourcePath)).toBe(false);
    expect(existsSync(targetPath)).toBe(true);
    expect(readFileSync(targetPath, 'utf-8')).toContain('new body');
  });
});
