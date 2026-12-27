/**
 * Issue #1279: source=quick-note 同标题连续保存不得覆盖已有速记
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
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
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
  home = mkdtempSync(join(tmpdir(), 'kb-quick-note-no-overwrite-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'quick-notes'), { recursive: true });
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

describe('速记同名标题不覆盖 (#1279)', () => {
  it('同标题不同正文的 quick-note 保存为独立文件且事件为 created', async () => {
    const events: Array<{ action: string }> = [];
    const sub = globalEventBus.subscribe('knowledge:changed', (payload) => {
      events.push(payload as { action: string });
    });
    try {
      for (const content of ['first quick body', 'second quick body']) {
        const ex = makeExchange(
          JSON.stringify({
            base: 'quick-notes',
            title: '同名速记',
            content,
            source: 'quick-note',
          })
        );
        await handleSaveFromChat(ex.req, ex.resObj);
        expect(ex.status()).toBe(200);
      }
      const dir = join(home, 'knowledge', 'quick-notes');
      const files = readdirSync(dir)
        .filter((name) => name.endsWith('.md'))
        .sort();
      expect(files).toHaveLength(2);
      const contents = files.map((name) =>
        readFileSync(join(dir, name), 'utf8')
      );
      expect(contents.some((text) => text.includes('first quick body'))).toBe(
        true
      );
      expect(contents.some((text) => text.includes('second quick body'))).toBe(
        true
      );
      for (const text of contents) {
        expect(text).toContain('source: "quick-note"');
        expect(text).toContain('同名速记');
      }
      expect(events.map((event) => event.action)).toEqual([
        'created',
        'created',
      ]);
    } finally {
      sub.unsubscribe();
    }
  });
});
