/**
 * Issue #243：健康巡检 sourceDistribution 应取 frontmatter source 而非目录路径。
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
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleKnowledgeHealth } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

let home: string;
let previousOverride: string | null;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      runKnowledgeLint: async () => ({
        totalDocs: 2,
        issues: [],
        summary: { totalIssues: 0, byCategory: {}, bySeverity: {} },
      }),
      getKnowledgeLintRatchet: async () => ({}),
      getKnowledgePdfOcrInfo: async () => ({
        enabled: false,
        scanMinCharsPerPage: 15,
      }),
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      parseKnowledgeFrontmatter: async (content: string) =>
        parseKnowledgeFrontmatter(content).frontmatter,
    }) as never
);
const indexSpy = spyOn(
  CoreAPIImpl.prototype,
  'buildKnowledgeDocsIndex'
).mockImplementation(
  async () =>
    [
      {
        relativePath: 'default/a.md',
        title: 'A',
        content: '---\ntitle: A\nsource: "upload"\n---\n\nA body',
        category: 'default',
        tags: [],
        fileName: 'a.md',
        source: join(home, 'knowledge'),
      },
      {
        relativePath: 'default/b.md',
        title: 'B',
        content: '---\ntitle: B\nsource: "chat-save"\n---\n\nB body',
        category: 'default',
        tags: [],
        fileName: 'b.md',
        source: join(home, 'knowledge'),
      },
    ] as never
);

afterAll(() => {
  opsSpy.mockRestore();
  indexSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-health-source-'));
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

function makeExchange(): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  payload: () => string;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {};
  (req as unknown as { url: string }).url = '/v1/knowledge/health';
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
  req.push(null);
  return {
    req,
    resObj,
    payload: () => payload,
    status: () => status,
  };
}

describe('handleKnowledgeHealth sourceDistribution', () => {
  it('使用 frontmatter source 聚合而非扫描根路径', async () => {
    const { req, resObj, payload, status } = makeExchange();
    await handleKnowledgeHealth(req, resObj);

    if (status() !== 200) throw new Error(payload());
    const body = JSON.parse(payload()) as {
      sourceDistribution: Array<{ source: string; count: number }>;
    };
    const dist = body.sourceDistribution;
    expect(dist).toContainEqual({ source: 'upload', count: 1 });
    expect(dist).toContainEqual({ source: 'chat-save', count: 1 });
    expect(dist.some((d) => d.source === join(home, 'knowledge'))).toBe(false);
  });
});
