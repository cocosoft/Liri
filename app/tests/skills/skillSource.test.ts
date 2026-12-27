/**
 * 技能来源字段与自定义源错误语义回归（#150）
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type http from 'node:http';
import { SkillSearchEngine } from '@modules/skills/loaders/adapter/SkillSearchEngine';
import type { SearchEngineAdapter } from '@modules/skills/loaders/adapter/SkillSearchEngine';
import type { ThirdPartySkillSearchResult } from '@modules/skills/loaders/adapter/ThirdPartySkillAdapter';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

const SEARCH_RESULTS: ThirdPartySkillSearchResult[] = [
  {
    id: 'github:owner/repo',
    name: 'repo',
    version: '1.0.0',
    description: 'github repo skill',
    author: 'a',
  },
  {
    id: 'hermes:org/skill',
    name: 'hermes-skill',
    version: '1.0.0',
    description: 'hermes skill',
    author: 'a',
  },
  {
    id: 'gitee:org/skill',
    name: 'gitee-skill',
    version: '1.0.0',
    description: 'gitee skill',
    author: 'a',
  },
  {
    id: 'plain-skill',
    name: 'plain',
    version: '1.0.0',
    description: 'clawhub skill',
    author: 'a',
  },
];

let root: string;
let engine: SkillSearchEngine;
let adapterStub: { getSearchEngine: () => SkillSearchEngine };
const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI');

function makeAdapter(
  name: string | undefined,
  results: ThirdPartySkillSearchResult[] = SEARCH_RESULTS
): SearchEngineAdapter {
  return {
    ...(name !== undefined ? { name } : {}),
    async searchSkills() {
      return results;
    },
    getLocalStore() {
      return { getSkillsPath: () => root };
    },
  };
}

afterAll(() => {
  getCoreAPISpy.mockRestore();
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-skill-source-'));
  engine = new SkillSearchEngine(makeAdapter('clawhub'));
  adapterStub = { getSearchEngine: () => engine };
  getCoreAPISpy.mockReturnValue({
    getClawHubSkillAdapter: async () => adapterStub,
  } as never);
});
afterEach(() => {
  setUserDataDirCleanup();
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});

function setUserDataDirCleanup(): void {
  // 本文件未覆盖 userDataDir，无需恢复
}

const {
  handleAddSkillSource,
  handleRemoveSkillSource,
  handleSkillSources,
  handleRecommendedSkills,
} = await import('../../src/infrastructure/http/handlers/skills-handlers');

function makeReq(body?: unknown): http.IncomingMessage {
  const bodyJson = body === undefined ? '' : JSON.stringify(body);
  return {
    method: 'POST',
    url: '/',
    headers: {},
    on(event: string, cb: (chunk?: unknown) => void) {
      if (event === 'data' && bodyJson) cb(Buffer.from(bodyJson));
      if (event === 'end') queueMicrotask(() => cb());
      return this;
    },
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  let status = 0;
  let text = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
      return res;
    },
    end: (chunk?: string | Buffer) => {
      text += chunk?.toString() ?? '';
      return res;
    },
    setHeader: () => res,
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    }),
  };
}

describe('SkillSearchEngine 来源映射（#150）', () => {
  test('repo 前缀映射 github/hermes/gitee，普通结果映射适配器名', async () => {
    const results = await engine.searchRemote('', {});
    expect(results.map((r) => r.source)).toEqual([
      'github',
      'hermes',
      'gitee',
      'clawhub',
    ]);
  });

  test('内置来源始终在列表中，且按内置 source 过滤结果', async () => {
    expect(engine.getSourceNames()).toEqual(
      expect.arrayContaining([
        'clawhub',
        'github',
        'hermes',
        'gitee',
        'skillhub',
      ])
    );
    engine.addCustomSource('my-hub', 'https://hub.example.com');
    expect(engine.getSourceNames()).toContain('my-hub');
    engine.removeCustomSource('my-hub');
    expect(engine.getSourceNames()).toContain('clawhub');

    const onlyGithub = await engine.searchRemote('', { source: 'github' });
    expect(onlyGithub.map((r) => r.source)).toEqual(['github']);
    const unknownSource = await engine.searchRemote('', { source: 'my-hub' });
    expect(unknownSource).toEqual([]);
  });

  test('未知/缺失适配器名保持 remote 兼容', async () => {
    const unknown = new SkillSearchEngine(
      makeAdapter('custom-adapter', [
        {
          id: 'plain',
          name: 'p',
          version: '1.0.0',
          description: 'd',
          author: 'a',
        },
      ])
    );
    const results = await unknown.searchRemote('');
    expect(results[0]?.source).toBe('remote');
  });

  test('自定义源校验错误带机器可读 code', () => {
    const cases: Array<[string, string]> = [
      ['', 'https://ok.example.com'],
      ['bad', 'not-a-url'],
      ['bad', 'http://insecure.example.com'],
      ['bad', 'https://127.0.0.1/api'],
      ['clawhub', 'https://ok.example.com'],
      ['GitHub', 'https://ok.example.com'],
    ];
    for (const [name, url] of cases) {
      try {
        engine.addCustomSource(name, url);
        throw new Error('expected validation error');
      } catch (err) {
        expect((err as { code?: string }).code).toBe('SKILL_SOURCE_VALIDATION');
      }
    }
  });

  test('删除不存在或内置来源抛校验错误', () => {
    for (const name of ['missing', 'clawhub']) {
      try {
        engine.removeCustomSource(name);
        throw new Error('expected validation error');
      } catch (err) {
        expect((err as { code?: string }).code).toBe('SKILL_SOURCE_VALIDATION');
      }
    }
  });

  test('sources.json 脏条目跳过且后续合法源保留', () => {
    writeFileSync(
      join(root, 'sources.json'),
      JSON.stringify([
        null,
        { name: 'good-a', url: 'https://a.example.com' },
        { name: 123, url: 'https://bad.example.com' },
        { name: '', url: 'https://empty.example.com' },
        { name: 'good-b', url: 'https://b.example.com', addedAt: 1 },
      ]),
      'utf-8'
    );
    const dirtyEngine = new SkillSearchEngine(makeAdapter('clawhub'));
    const names = dirtyEngine.getSourceNames();
    expect(names).toContain('good-a');
    expect(names).toContain('good-b');
  });

  test('历史遗留的内置同名自定义源可删除', () => {
    writeFileSync(
      join(root, 'sources.json'),
      JSON.stringify([
        { name: 'clawhub', url: 'https://legacy.example.com', addedAt: 1 },
      ]),
      'utf-8'
    );
    const legacyEngine = new SkillSearchEngine(makeAdapter('clawhub'));
    legacyEngine.removeCustomSource('clawhub');
    expect(
      JSON.parse(readFileSync(join(root, 'sources.json'), 'utf-8'))
    ).toEqual([]);
    expect(() => legacyEngine.removeCustomSource('clawhub')).toThrow();
  });
});

describe('技能自定义源 HTTP 错误语义（#150）', () => {
  test('来源列表接口返回内置来源与自定义来源', async () => {
    const { res, read } = makeRes();
    await handleSkillSources(makeReq(), res);
    expect(read().status).toBe(200);
    expect(read().body.sources).toEqual(
      expect.arrayContaining([
        'clawhub',
        'github',
        'hermes',
        'gitee',
        'skillhub',
      ])
    );
  });

  test('非法 https/内网地址返回 400 机器可读错误', async () => {
    const { res, read } = makeRes();
    await handleAddSkillSource(
      makeReq({ name: 'bad', apiBaseUrl: 'http://insecure.example.com' }),
      res
    );
    expect(read().status).toBe(400);
    expect(read().body.error).toEqual(
      expect.objectContaining({ code: 'invalid_skill_source' })
    );
  });

  test('非法百分号编码删除源返回 400', async () => {
    const { res, read } = makeRes();
    await handleRemoveSkillSource(makeReq(), res, '%E0%A4%A');
    expect(read().status).toBe(400);
  });

  test('推荐接口 limit 归一化', async () => {
    adapterStub = {
      getSearchEngine: () => engine,
      getInstalledSkills: async () => [],
    } as never;
    const cases: Array<[string, number]> = [
      ['-2', 1],
      ['abc', 4],
      ['999', 4],
      ['2', 2],
    ];
    for (const [limit, expected] of cases) {
      const { res, read } = makeRes();
      const req = {
        ...makeReq(),
        url: `/v1/skills/recommended?limit=${limit}`,
        headers: { host: 'localhost' },
      } as http.IncomingMessage;
      await handleRecommendedSkills(req, res);
      expect(read().status).toBe(200);
      expect((read().body.recommended as unknown[] | undefined)?.length).toBe(
        expected
      );
    }
  });

  test('删除不存在或内置来源返回 400 机器可读错误', async () => {
    for (const name of ['missing', 'clawhub']) {
      const { res, read } = makeRes();
      await handleRemoveSkillSource(makeReq(), res, name);
      expect(read().status).toBe(400);
      expect(read().body.error).toEqual(
        expect.objectContaining({ code: 'invalid_skill_source' })
      );
    }
  });

  test('合法 https 源添加成功', async () => {
    const { res, read } = makeRes();
    await handleAddSkillSource(
      makeReq({ name: 'hub', apiBaseUrl: 'https://hub.example.com' }),
      res
    );
    expect(read().status).toBe(200);
    expect(read().body.sources).toContain('hub');
  });
});
