/**
 * Issue #967：handleSaveFromChat 请求体/字段校验。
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
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
import { handleSaveFromChat } from '../../src/infrastructure/http/handlers/knowledge-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-save-chat-body-'));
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

function makeExchange(raw: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/save-from-chat';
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

describe('聊天保存请求体校验', () => {
  it('非法 body/字段返回 400 不写文件；合法保存与覆盖事件正常', async () => {
    const events: Array<{ action: string; filePath: string }> = [];
    const sub = globalEventBus.subscribe('knowledge:changed', (payload) => {
      events.push(payload as { action: string; filePath: string });
    });
    try {
      const badBodies = [
        'null',
        '[]',
        'not-json',
        JSON.stringify({ title: 123, content: 'x' }),
        JSON.stringify({ title: 'T', content: 'x', base: 123 }),
        JSON.stringify({ title: 'T', content: 'x', sessionId: 123 }),
      ];
      for (const raw of badBodies) {
        const ex = makeExchange(raw);
        await handleSaveFromChat(ex.req, ex.resObj);
        expect(ex.status()).toBe(400);
      }
      expect(events).toHaveLength(0);
      expect(existsSync(join(home, 'knowledge', 'default', 'Doc.md'))).toBe(
        false
      );

      for (let i = 0; i < 2; i++) {
        const ok = makeExchange(
          JSON.stringify({
            base: 'default',
            title: 'Doc',
            content: `body ${i}`,
          })
        );
        await handleSaveFromChat(ok.req, ok.resObj);
        expect(ok.status()).toBe(200);
      }
      expect(existsSync(join(home, 'knowledge', 'default', 'Doc.md'))).toBe(
        true
      );
      expect(events.map((e) => e.action)).toEqual(['created', 'updated']);
    } finally {
      sub.unsubscribe();
    }
  });
});
