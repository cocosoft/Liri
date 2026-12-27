/**
 * Issue #725：批量删除/批量打标签只对实际变更项广播事件。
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
import { setBroadcastHandler } from '@openliri/infra/utils/eventBroadcast';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleBatchDeleteKnowledge,
  handleBatchTagKnowledge,
} from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;
let broadcasts: Array<{ event: string; data?: Record<string, unknown> }> = [];

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      parseKnowledgeTags: async (raw: string) =>
        raw
          .replace(/^\[|\]$/g, '')
          .split(',')
          .map((s) => s.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean),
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
  home = mkdtempSync(join(tmpdir(), 'kb-batch-events-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  broadcasts = [];
  setBroadcastHandler((event, data) => {
    broadcasts.push({ event, data });
  });
});

afterEach(() => {
  setBroadcastHandler(() => {});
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
  payload: () => string;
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
    status: () => status,
    payload: () => payload,
  };
}

describe('批量操作事件仅实际变更项', () => {
  it('batch-delete 与 batch-tag 不广播未变更 id', async () => {
    writeFileSync(
      join(home, 'knowledge', 'default', 'a.md'),
      '---\ntitle: A\n---\n\n# A',
      'utf-8'
    );
    {
      const delEx = makeExchange(
        { ids: ['default/a.md', 'missing.md'] },
        '/v1/knowledge/batch-delete'
      );
      await handleBatchDeleteKnowledge(delEx.req, delEx.resObj);
      expect(delEx.status()).toBe(200);
      expect(JSON.parse(delEx.payload())).toEqual({ deleted: 1 });
      expect(broadcasts.filter((b) => b.event === 'knowledge:deleted')).toEqual(
        [{ event: 'knowledge:deleted', data: { id: 'default/a.md' } }]
      );

      writeFileSync(
        join(home, 'knowledge', 'default', 'b.md'),
        '---\ntitle: B\ntags: [old]\n---\n\n# B',
        'utf-8'
      );
      writeFileSync(
        join(home, 'knowledge', 'default', 'no-fm.md'),
        '# No FM',
        'utf-8'
      );
      const tagEx = makeExchange(
        {
          ids: ['default/b.md', 'default/no-fm.md', 'missing.md'],
          tags: ['t1'],
        },
        '/v1/knowledge/batch-tag'
      );
      await handleBatchTagKnowledge(tagEx.req, tagEx.resObj);
      expect(tagEx.status()).toBe(200);
      expect(JSON.parse(tagEx.payload())).toEqual({ updated: 1 });
      expect(broadcasts.filter((b) => b.event === 'knowledge:updated')).toEqual(
        [{ event: 'knowledge:updated', data: { id: 'default/b.md' } }]
      );
    }
  });
});
