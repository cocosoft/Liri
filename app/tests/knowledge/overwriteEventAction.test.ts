/**
 * Issue #664：save-from-chat / upload 覆盖已有文件时应发布 updated 事件。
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
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
  home = mkdtempSync(join(tmpdir(), 'kb-overwrite-events-'));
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

function makeExchange(
  body: unknown,
  url: string
): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const raw = JSON.stringify(body);
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = url;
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

describe('覆盖写入事件动作', () => {
  it('save-from-chat 与 upload .md 覆盖时事件为 updated', async () => {
    const events: Array<{ action: string; filePath: string }> = [];
    const sub = globalEventBus.subscribe('knowledge:changed', (payload) => {
      events.push(payload as { action: string; filePath: string });
    });
    try {
      for (let i = 0; i < 2; i++) {
        const { req, resObj, status } = makeExchange(
          { base: 'default', title: 'Doc', content: `body ${i}` },
          '/v1/knowledge/save-from-chat'
        );
        await handleSaveFromChat(req, resObj);
        expect(status()).toBe(200);
      }
      const docEvents = events.filter((e) => e.filePath.includes('Doc.md'));
      expect(docEvents.map((e) => e.action)).toEqual(['created', 'updated']);

      events.length = 0;
      const data = Buffer.from('# U\nbody').toString('base64');
      for (let i = 0; i < 2; i++) {
        const { req, resObj, status } = makeExchange(
          { baseName: 'default', filename: 'u.md', data },
          '/v1/knowledge/upload'
        );
        await handleKnowledgeUpload(req, resObj);
        expect(status()).toBe(200);
      }
      const uploadEvents = events.filter((e) => e.filePath.includes('u.md'));
      expect(uploadEvents.map((e) => e.action)).toEqual(['created', 'updated']);
    } finally {
      sub.unsubscribe();
    }
  });
});
