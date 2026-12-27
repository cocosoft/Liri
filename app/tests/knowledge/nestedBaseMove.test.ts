/**
 * Issue #316：嵌套文档更新时 base 比较使用首段并保留 base 内相对子路径。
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
  home = mkdtempSync(join(tmpdir(), 'kb-nested-base-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default', 'sub'), { recursive: true });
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

function writeDoc(path: string): void {
  writeFileSync(
    path,
    '---\ntitle: "Deep"\ncategory: "default"\n---\n\n# Deep\nold body',
    'utf-8'
  );
}

describe('嵌套文档 base 移动', () => {
  it('同 base 保存不移动、保持嵌套路径', async () => {
    const target = join(home, 'knowledge', 'default', 'sub', 'deep.md');
    writeDoc(target);
    const { req, resObj, status } = makeExchange({
      docPath: 'default/sub/deep.md',
      content: '# Deep\nnew body',
      base: 'default',
    });
    await handleUpdateKnowledgeDoc(req, resObj);

    expect(status()).toBe(200);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf-8')).toContain('new body');
    expect(existsSync(join(home, 'knowledge', 'default', 'deep.md'))).toBe(
      false
    );
  });

  it('跨 base 移动保留 sub 相对子路径', async () => {
    const source = join(home, 'knowledge', 'default', 'sub', 'two.md');
    writeDoc(source);
    const { req, resObj, status } = makeExchange({
      docPath: 'default/sub/two.md',
      content: '# Deep\nmoved body',
      base: 'other',
    });
    await handleUpdateKnowledgeDoc(req, resObj);

    expect(status()).toBe(200);
    expect(existsSync(source)).toBe(false);
    expect(existsSync(join(home, 'knowledge', 'other', 'two.md'))).toBe(false);
    const moved = join(home, 'knowledge', 'other', 'sub', 'two.md');
    expect(existsSync(moved)).toBe(true);
    expect(readFileSync(moved, 'utf-8')).toContain('moved body');
  });
});
