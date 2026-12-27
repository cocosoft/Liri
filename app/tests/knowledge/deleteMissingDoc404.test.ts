/**
 * Issue #665：handleDeleteKnowledge 删除不存在文档应返回 404 且不广播事件。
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
import { globalEventBus } from '@openliri/kernel';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleDeleteKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;
let clearCalls = 0;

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
).mockImplementation(async () => {
  clearCalls++;
});

afterAll(() => {
  opsSpy.mockRestore();
  clearSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-delete-missing-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  clearCalls = 0;
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeRes(): {
  res: http.ServerResponse;
  status: () => number;
} {
  let status = 0;
  const res = {
    writeHead: (code: number) => {
      status = code;
      return res;
    },
    end: () => res,
  } as unknown as http.ServerResponse;
  return { res, status: () => status };
}

describe('删除不存在文档', () => {
  it('不存在返回 404 且无事件；存在文件正常删除', async () => {
    const events: Array<{ action: string; filePath: string }> = [];
    const sub = globalEventBus.subscribe('knowledge:changed', (payload) => {
      events.push(payload as { action: string; filePath: string });
    });
    try {
      const req1 = new PassThrough() as unknown as http.IncomingMessage;
      const res1 = makeRes();
      await handleDeleteKnowledge(req1, res1.res, 'missing.md');
      expect(res1.status()).toBe(404);
      expect(clearCalls).toBe(0);
      expect(events).toHaveLength(0);

      const doc = join(home, 'knowledge', 'default', 'a.md');
      writeFileSync(doc, '# A', 'utf-8');
      const req2 = new PassThrough() as unknown as http.IncomingMessage;
      const res2 = makeRes();
      await handleDeleteKnowledge(req2, res2.res, 'default/a.md');
      expect(res2.status()).toBe(200);
      expect(existsSync(doc)).toBe(false);
      expect(clearCalls).toBe(1);
      expect(
        events.some(
          (e) => e.action === 'deleted' && e.filePath.endsWith('a.md')
        )
      ).toBe(true);
    } finally {
      sub.unsubscribe();
    }
  });
});
