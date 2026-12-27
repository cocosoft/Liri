/**
 * Issue #253：聊天保存/上传/文件导入写入后必须发布 knowledge:changed。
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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { globalEventBus } from '@openliri/kernel';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleSaveFromChat,
  handleKnowledgeUpload,
  handleImportFromFile,
} from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;
let events: Array<{ action: string; filePath: string }>;
let unsubscribe: (() => void) | null = null;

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
  home = mkdtempSync(join(tmpdir(), 'kb-write-events-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  events = [];
  const sub = globalEventBus.subscribe('knowledge:changed', (evt: unknown) => {
    events.push(evt as { action: string; filePath: string });
  });
  unsubscribe = () => sub.unsubscribe();
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = null;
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

describe('写入路径事件发布', () => {
  it('save-from-chat 发布 knowledge:changed', async () => {
    const { req, resObj, payload, status } = makeExchange(
      { base: 'default', title: 'ChatDoc', content: 'body' },
      '/v1/knowledge/save-from-chat'
    );
    await handleSaveFromChat(req, resObj);
    if (status() !== 200) throw new Error(payload());
    expect(events).toContainEqual({
      action: 'created',
      filePath: join(home, 'knowledge', 'default', 'ChatDoc.md'),
    });
  });

  it('upload .md 发布 knowledge:changed', async () => {
    const { req, resObj, payload, status } = makeExchange(
      {
        baseName: 'default',
        filename: 'up.md',
        data: Buffer.from('# Up\nbody', 'utf-8').toString('base64'),
      },
      '/v1/knowledge/upload'
    );
    await handleKnowledgeUpload(req, resObj);
    if (status() !== 200) throw new Error(payload());
    expect(events).toContainEqual({
      action: 'created',
      filePath: join(home, 'knowledge', 'default', 'up.md'),
    });
  });

  it('import-from-file 发布 knowledge:changed', async () => {
    const source = join(home, 'src.txt');
    writeFileSync(source, '# Src\nbody', 'utf-8');
    const { req, resObj, payload, status } = makeExchange(
      { filePath: source, baseName: 'default' },
      '/v1/knowledge/import-from-file'
    );
    await handleImportFromFile(req, resObj);
    if (status() !== 200) throw new Error(payload());
    expect(events).toContainEqual({
      action: 'created',
      filePath: join(home, 'knowledge', 'default', 'src.md'),
    });
  });
});
