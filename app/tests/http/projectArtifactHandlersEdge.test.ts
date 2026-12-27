import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Readable } from 'stream';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  getUserDataDirOverride,
  resolveDataDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ProjectContextService } from '@modules/project/ProjectContextService';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let summaryItems: Array<{ type: string; content: string; domain?: string }> =
  [];
let itemStoreCalls = 0;
let upsertedItems: Array<Record<string, unknown>> = [];
const projectIds: string[] = [];
const previousOverride = getUserDataDirOverride();
let overrideHome: string | null = null;

function useTempHome(): void {
  overrideHome = mkdtempSync(join(tmpdir(), 'liri-project-handler-home-'));
  setUserDataDirOverride(overrideHome);
}

const itemStore = {
  initialize: async () => {},
  needsMigration: () => false,
  list: async (kind?: string) => {
    itemStoreCalls++;
    return kind === 'context' ? summaryItems : [];
  },
  upsert: async (item: Record<string, unknown>) => {
    upsertedItems.push(item);
  },
  delete: async () => {},
  close: async () => {},
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspaceOpsPort: async () => ({
    getProjectStore: async () => ({
      get: (id: string) =>
        projectIds.includes(id)
          ? { id, sandboxPath: join(tmpdir(), id) }
          : null,
    }),
    getProjectItemStore: async () => itemStore,
  }),
  getProjectOpsPort: async () => ({
    getProjectArtifactStore: async () => ({
      list: () => [],
      save: () => {},
      delete: () => true,
    }),
  }),
} as never);

const {
  handleSaveProjectContext,
  handleGetSummaries,
  handleGetProjectContext,
} =
  await import('../../src/infrastructure/http/handlers/project-artifact-handlers');

afterEach(() => {
  itemStoreCalls = 0;
  summaryItems = [];
  upsertedItems = [];
  setUserDataDirOverride(previousOverride);
  if (overrideHome) {
    try {
      rmSync(overrideHome, { force: true, recursive: true });
    } catch {
      /* 清理失败不阻断 */
    }
    overrideHome = null;
  }
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
  for (const id of projectIds) {
    try {
      rmSync(join(resolveDataDir(), 'projects', id), {
        force: true,
        recursive: true,
      });
    } catch {
      /* 清理失败不阻断 */
    }
  }
});

function makeProjectDir(prefix: string): { projectId: string; dir: string } {
  const projectId = `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  projectIds.push(projectId);
  const dir = join(resolveDataDir(), 'projects', projectId);
  mkdirSync(dir, { recursive: true });
  return { projectId, dir };
}

function makeReq(
  method: string,
  url: string,
  body?: string
): http.IncomingMessage {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(body, 'utf8')]
  );
  return Object.assign(stream, {
    method,
    url,
    headers: {},
  }) as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: unknown };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as unknown) : {},
    }),
  };
}

describe('handleSaveProjectContext — 换行归一化', () => {
  test('content/domain 换行归一化为单行，rules.md 可正确解析', async () => {
    useTempHome();
    const { projectId, dir } = makeProjectDir('p-ctx-edge');
    const rulesPath = join(dir, 'rules.md');
    writeFileSync(rulesPath, '', 'utf8');

    const { res, read } = makeRes();
    await handleSaveProjectContext(
      makeReq(
        'POST',
        `/v1/projects/${projectId}/context`,
        JSON.stringify({
          type: 'goal',
          content: '第一行\r\n第二行\n第三行',
          domain: 'A\nB',
        })
      ),
      res,
      projectId
    );

    expect(read().status).toBe(200);
    const entries = ProjectContextService.parseRulesFile(rulesPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: 'goal',
      content: '第一行 第二行 第三行',
      domain: 'A B',
    });
  });

  test('legacy rules.md 重复 POST 同一上下文不重复写入', async () => {
    useTempHome();
    const { projectId, dir } = makeProjectDir('p-ctx-dedupe');
    const rulesPath = join(dir, 'rules.md');
    writeFileSync(rulesPath, '', 'utf8');
    const body = JSON.stringify({
      type: 'goal',
      content: '去重目标',
      domain: 'A',
    });

    for (let i = 0; i < 2; i++) {
      const { res, read } = makeRes();
      await handleSaveProjectContext(
        makeReq('POST', `/v1/projects/${projectId}/context`, body),
        res,
        projectId
      );
      expect(read().status).toBe(200);
    }

    const entries = ProjectContextService.parseRulesFile(rulesPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: 'goal',
      content: '去重目标',
      domain: 'A',
    });
  });

  test('归一化后 content 为空返回 400 且不写入', async () => {
    useTempHome();
    const { projectId, dir } = makeProjectDir('p-ctx-empty');
    const rulesPath = join(dir, 'rules.md');
    writeFileSync(rulesPath, '', 'utf8');

    const { res, read } = makeRes();
    await handleSaveProjectContext(
      makeReq(
        'POST',
        `/v1/projects/${projectId}/context`,
        JSON.stringify({ type: 'goal', content: '\n\r\n' })
      ),
      res,
      projectId
    );

    expect(read().status).toBe(400);
    expect(readFileSync(rulesPath, 'utf8')).toBe('');
  });
});

describe('handleGetProjectContext — domain 透传', () => {
  test('迁移态 saveContext 写入 domain 且 getContext 返回 domain', async () => {
    useTempHome();
    const { projectId } = makeProjectDir('p-ctx-domain');
    const save = makeRes();
    await handleSaveProjectContext(
      makeReq(
        'POST',
        `/v1/projects/${projectId}/context`,
        JSON.stringify({
          type: 'goal',
          content: '带域目标',
          domain: '领域A',
        })
      ),
      save.res,
      projectId
    );
    expect(save.read().status).toBe(200);
    expect(upsertedItems).toHaveLength(1);
    expect(upsertedItems[0]).toMatchObject({
      type: 'goal',
      content: '带域目标',
      domain: '领域A',
    });

    summaryItems = [{ type: 'goal', content: '带域目标', domain: '领域A' }];
    const get = makeRes();
    await handleGetProjectContext(
      makeReq('GET', `/v1/projects/${projectId}/context`),
      get.res,
      projectId
    );
    expect(get.read().status).toBe(200);
    expect(get.read().body).toEqual([
      { type: 'goal', content: '带域目标', domain: '领域A', line: 1 },
    ]);
  });
});

describe('handleGetProjectContext — 摘要条目过滤', () => {
  test('items.db 中 type=summary 条目不作为上下文返回', async () => {
    useTempHome();
    const { projectId } = makeProjectDir('p-ctx-filter');
    summaryItems = [
      {
        type: 'summary',
        content: JSON.stringify({ summary: '摘要不应出现在 context' }),
      },
      { type: 'goal', content: '目标内容' },
    ];
    const { res, read } = makeRes();
    await handleGetProjectContext(
      makeReq('GET', `/v1/projects/${projectId}/context`),
      res,
      projectId
    );
    expect(read().status).toBe(200);
    expect(read().body).toEqual([
      { type: 'goal', content: '目标内容', line: 1 },
    ]);
  });
});

describe('handleGetSummaries — 摘要文件损坏回退', () => {
  test('summaries.json 非法 JSON 先备份再回退 items.db', async () => {
    useTempHome();
    const { projectId, dir } = makeProjectDir('p-sum-edge');
    const summariesPath = join(dir, 'summaries.json');
    writeFileSync(summariesPath, '{broken', 'utf8');
    summaryItems = [
      {
        type: 'summary',
        content: JSON.stringify({ id: 's1', title: '摘要', content: 'ok' }),
      },
    ];

    const { res, read } = makeRes();
    await handleGetSummaries(
      makeReq('GET', `/v1/projects/${projectId}/summaries`),
      res,
      projectId
    );

    expect(read().status).toBe(200);
    expect(read().body).toEqual([{ id: 's1', title: '摘要', content: 'ok' }]);
    expect(existsSync(summariesPath)).toBe(false);
    const backups = readdirSync(dir).filter(
      (f) => f.startsWith('summaries.json.corrupt-') && f.endsWith('.bak')
    );
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]), 'utf8')).toBe('{broken');
    expect(itemStoreCalls).toBeGreaterThan(0);
  });
});
