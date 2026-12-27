/**
 * 翻译历史导出完整性回归（Issue #1358）
 *
 * GET /v1/translate/history/export 不能因存储层单页上限 100 而静默截断。
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test';
import type http from 'http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleTranslateExport } from '../../src/ai/api/TranslateAPI';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';

const TENANT = `tr-export-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const USER: Principal = {
  tenantId: TENANT,
  userId: 'exporter',
  roles: ['user'],
};
const dataDir = mkdtempSync(join(tmpdir(), 'translate-export-'));

const as = <T>(fn: () => T): T => runWithPrincipal(USER, fn);

interface CapturedResponse {
  res: http.ServerResponse;
  body: () => unknown;
  status: () => number;
}

function createResponse(): CapturedResponse {
  let status = 0;
  let raw = '';
  const resObj: {
    headersSent: boolean;
    writeHead: (code: number) => typeof resObj;
    end: (data?: string | Buffer) => typeof resObj;
  } = {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      resObj.headersSent = true;
      return resObj;
    },
    end(data?: string | Buffer) {
      if (data !== undefined) raw += data.toString();
      resObj.headersSent = true;
      return resObj;
    },
  };
  const res = resObj as unknown as http.ServerResponse;
  return {
    res,
    body: () => JSON.parse(raw),
    status: () => status,
  };
}

const record = (index: number) => ({
  groupId: 'g-export',
  sourceText: `source-${index}`,
  translatedText: `translated-${index}`,
  sourceLang: 'zh',
  targetLang: 'en',
  model: 'test-model',
  durationMs: 1,
  usageJson: null,
});

beforeAll(() => {
  process.env.LIRI_DATA_DIR = dataDir;
  TranslateHistoryStore.resetScopedForTest();
});

afterAll(() => {
  TranslateHistoryStore.resetScopedForTest();
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后 ⇒ 交给系统临时目录清理
  }
});

beforeEach(async () => {
  await as(() => TranslateHistoryStore.getInstance().clearAll());
});

describe('翻译历史导出完整性', () => {
  it('导出超过 100 条时返回全部记录而非截断在 100 条', async () => {
    await as(async () => {
      const store = TranslateHistoryStore.getInstance();
      for (let i = 0; i < 105; i++) {
        await store.insert(record(i));
      }

      const captured = createResponse();
      const req = {
        url: '/v1/translate/history/export',
        method: 'GET',
        headers: {},
      } as unknown as http.IncomingMessage;

      await handleTranslateExport(req, captured.res, null);

      expect(captured.status()).toBe(200);
      const payload = captured.body() as {
        data: Array<{ sourceText: string }>;
      };
      expect(payload.data).toHaveLength(105);
      const sources = new Set(payload.data.map((r) => r.sourceText));
      expect(sources.size).toBe(105);
      expect(sources.has('source-0')).toBe(true);
      expect(sources.has('source-104')).toBe(true);
    });
  });
});
