/**
 * Issue #182：export-to-notebook 必须校验 docPath 不越出知识库根目录。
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
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleExportToNotebook } from '../../src/infrastructure/http/handlers/knowledge-handlers';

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

afterAll(() => {
  opsSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-export-notebook-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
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
  (req as unknown as { url: string }).url = '/v1/knowledge/export-to-notebook';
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

describe('handleExportToNotebook 路径边界', () => {
  it('越界 docPath 被拒绝且不生成导出文件', async () => {
    writeFileSync(join(home, 'secret.txt'), 'TOP SECRET', 'utf-8');
    const { req, resObj, status } = makeExchange({
      docPath: '../secret.txt',
    });
    await handleExportToNotebook(req, resObj);

    expect(status()).not.toBe(200);
    const notebooksDir = join(home, 'output', 'notebooks');
    if (existsSync(notebooksDir)) {
      expect(readdirSync(notebooksDir)).toEqual([]);
    }
  });

  it('合法 docPath 正常导出且响应 fileName 与 exportPath 一致', async () => {
    writeFileSync(
      join(home, 'knowledge', 'default', 'a.md'),
      '# A\ncontent',
      'utf-8'
    );
    const { req, resObj, payload, status } = makeExchange({
      docPath: 'default/a.md',
    });
    await handleExportToNotebook(req, resObj);

    expect(status()).toBe(200);
    const body = JSON.parse(payload()) as {
      exportPath: string;
      fileName: string;
    };
    expect(existsSync(body.exportPath)).toBe(true);
    expect(body.fileName).toBe(basename(body.exportPath));
    expect(readFileSync(body.exportPath, 'utf-8')).toContain('content');
  });
});
