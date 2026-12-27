/**
 * Issue #205：回收站移入/恢复遇到同名目标时必须返回 409，不得覆盖文件。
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
  handleTrashKnowledge,
  handleRestoreTrash,
} from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-trash-conflict-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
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

function makeExchange(
  body: unknown,
  url: string
): {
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
  return {
    req,
    resObj,
    payload: () => payload,
    status: () => status,
  };
}

describe('回收站同名冲突', () => {
  it('restore 遇到原路径新文档时返回 409 且两边不变', async () => {
    const dest = join(home, 'knowledge', 'default', 'dup.md');
    const src = join(
      home,
      'knowledge',
      '.knowledge-trash',
      'default',
      'dup.md'
    );
    writeFileSync(dest, 'new doc', 'utf-8');
    writeFileSync(src, 'old trashed', 'utf-8');

    const { req, resObj, status } = makeExchange(
      { docPath: 'default/dup.md' },
      '/v1/knowledge/restore-trash'
    );
    await handleRestoreTrash(req, resObj);

    expect(status()).toBe(409);
    expect(readFileSync(dest, 'utf-8')).toBe('new doc');
    expect(readFileSync(src, 'utf-8')).toBe('old trashed');
  });

  it('trash 遇到回收站已有同名文件时返回 409 且两边不变', async () => {
    const src = join(home, 'knowledge', 'default', 'x.md');
    const dest = join(home, 'knowledge', '.knowledge-trash', 'default', 'x.md');
    writeFileSync(src, 'current', 'utf-8');
    writeFileSync(dest, 'old trash', 'utf-8');

    const { req, resObj, status } = makeExchange(
      { docPath: 'default/x.md' },
      '/v1/knowledge/trash'
    );
    await handleTrashKnowledge(req, resObj);

    expect(status()).toBe(409);
    expect(readFileSync(src, 'utf-8')).toBe('current');
    expect(readFileSync(dest, 'utf-8')).toBe('old trash');
  });

  it('无冲突时 trash/restore 往返正常', async () => {
    const path = join(home, 'knowledge', 'default', 'ok.md');
    writeFileSync(path, 'ok content', 'utf-8');

    const trashRes = makeExchange(
      { docPath: 'default/ok.md' },
      '/v1/knowledge/trash'
    );
    await handleTrashKnowledge(trashRes.req, trashRes.resObj);
    expect(trashRes.status()).toBe(200);
    expect(existsSync(path)).toBe(false);

    const restoreRes = makeExchange(
      { docPath: 'default/ok.md' },
      '/v1/knowledge/restore-trash'
    );
    await handleRestoreTrash(restoreRes.req, restoreRes.resObj);
    expect(restoreRes.status()).toBe(200);
    expect(readFileSync(path, 'utf-8')).toBe('ok content');
  });
});
