/**
 * Issue #1132：handleRestoreTrash 目录源返回 404，不得恢复进知识库。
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
import { handleRestoreTrash } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-trash-restore-type-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', '.knowledge-trash', 'default'), {
    recursive: true,
  });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(raw: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/restore-trash';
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

describe('回收站恢复文件类型校验', () => {
  it('目录源返回 404 不恢复；合法 md 正常恢复', async () => {
    const trashDir = join(home, 'knowledge', '.knowledge-trash', 'default');
    mkdirSync(join(trashDir, 'dir.md'), { recursive: true });

    const dir = makeExchange(JSON.stringify({ docPath: 'default/dir.md' }));
    await handleRestoreTrash(dir.req, dir.resObj);
    expect(dir.status()).toBe(404);
    expect(existsSync(join(home, 'knowledge', 'default', 'dir.md'))).toBe(
      false
    );
    expect(existsSync(join(trashDir, 'dir.md'))).toBe(true);

    writeFileSync(join(trashDir, 'good.md'), 'restored content', 'utf-8');
    const ok = makeExchange(JSON.stringify({ docPath: 'default/good.md' }));
    await handleRestoreTrash(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(
      readFileSync(join(home, 'knowledge', 'default', 'good.md'), 'utf-8')
    ).toBe('restored content');
  });
});
