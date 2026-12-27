/**
 * Issue #400：回收站 trash 接口只允许 Markdown 文件，拒绝目录/非 md。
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
import { handleTrashKnowledge } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-trash-dir-guard-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  writeFileSync(join(home, 'knowledge', 'default', 'a.md'), '# A', 'utf-8');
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
  (req as unknown as { url: string }).url = '/v1/knowledge/trash';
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

describe('trash 接口目录防护', () => {
  it('拒绝把 base 目录移入回收站，目录内容保持不变', async () => {
    const { req, resObj, status } = makeExchange({ docPath: 'default' });
    await handleTrashKnowledge(req, resObj);

    expect(status()).toBe(400);
    const doc = join(home, 'knowledge', 'default', 'a.md');
    expect(existsSync(doc)).toBe(true);
    expect(readFileSync(doc, 'utf-8')).toBe('# A');
    expect(
      existsSync(join(home, 'knowledge', '.knowledge-trash', 'default'))
    ).toBe(false);
  });

  it('拒绝非 Markdown 文件移入回收站', async () => {
    const txt = join(home, 'knowledge', 'default', 'a.txt');
    writeFileSync(txt, 'txt', 'utf-8');
    const { req, resObj, status } = makeExchange({
      docPath: 'default/a.txt',
    });
    await handleTrashKnowledge(req, resObj);

    expect(status()).toBe(400);
    expect(existsSync(txt)).toBe(true);
  });
});
