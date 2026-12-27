/**
 * Issue #1180：KnowledgeSearchTool 非字符串 domain/base/recordType/ruleKind 归一。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type {
  IKnowledgeSearch,
  KnowledgeRouterOptions,
} from '@openliri/docs/knowledge-types';
import { KnowledgeSearchTool } from '@openliri/knowledge/tools/KnowledgeSearchTool';
import { resetRuleStoreScopedForTest } from '@openliri/knowledge/rule/RuleStore';
import { resetRecordStoreScopedForTest } from '@openliri/knowledge/record/RecordStore';
import { resetSourceChunkStoreScopedForTest } from '@openliri/knowledge/source/SourceChunkStore';

const dataDir = mkdtempSync(join(tmpdir(), 'kb-search-tool-types-data-'));
const previousDataDir = process.env.LIRI_DATA_DIR;
let home: string;
let previousOverride: string | null;
let calls: Array<KnowledgeRouterOptions | undefined> = [];

function makeTool(): KnowledgeSearchTool {
  const router = {
    search: async (_q: string, options?: KnowledgeRouterOptions) => {
      calls.push(options);
      return [];
    },
  } as unknown as IKnowledgeSearch;
  return new KnowledgeSearchTool(router);
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-search-tool-types-home-'));
  setUserDataDirOverride(home);
  process.env.LIRI_DATA_DIR = dataDir;
  calls = [];
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

afterAll(() => {
  resetRuleStoreScopedForTest();
  resetRecordStoreScopedForTest();
  resetSourceChunkStoreScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeSearchTool 字符串参数类型归一', () => {
  it('非字符串 domain/base/recordType/ruleKind 视为未设置', async () => {
    const tool = makeTool();
    const record = await tool.execute(
      { query: 'needle', recordType: 123 as never },
      {} as never
    );
    expect(record.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(calls).toHaveLength(1);

    calls = [];
    const rule = await tool.execute(
      { query: 'needle', ruleKind: 123 as never },
      {} as never
    );
    expect(rule.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(calls).toHaveLength(1);

    calls = [];
    await tool.execute(
      { query: 'needle', domain: 123 as never, base: 123 as never },
      {} as never
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.domain).toBeUndefined();
    expect(calls[0]?.base).toBeUndefined();

    calls = [];
    await tool.execute(
      { query: 'needle', domain: 'd', base: 'default' },
      {} as never
    );
    expect(calls[0]?.domain).toBe('d');
    expect(calls[0]?.base).toBe('default');
  });
});
