import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';
import { RequirementTracker } from '@modules/project/RequirementTracker';

const root = join(tmpdir(), `implicit-dedupe-test-${Date.now()}`);
const projectId = `p-implicit-dedupe-${Date.now()}`;
const projectId2 = `p-implicit-dedupe-req-${Date.now()}`;
const dataProjectDir = join(resolveDataDir(), 'projects', projectId);
const dataProjectDir2 = join(resolveDataDir(), 'projects', projectId2);

afterAll(() => {
  try {
    rmSync(root, { force: true, recursive: true });
    rmSync(dataProjectDir, { force: true, recursive: true });
    rmSync(dataProjectDir2, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('ImplicitEngineHook 意图识别与迁移态落库去重', () => {
  it('“项目目标：”只产出一条 goal 上下文', () => {
    const matches = ImplicitEngineHook.analyze('项目目标：开发发票识别工具');
    const goals = matches.filter(
      (m) => m.intent === 'plan' && m.contextType === 'goal'
    );
    expect(goals).toHaveLength(1);
    expect(goals[0].content).toBe('开发发票识别工具');
  });

  it('迁移态 persist 同一上下文只写入一条 items.db 记录且计数为 1', async () => {
    const projectDir = join(root, projectId);
    mkdirSync(projectDir, { recursive: true });
    // 不创建 rules.md ⇒ 走 migrated(items.db) 分支

    const result = await ImplicitEngineHook.persist(
      projectId,
      '项目目标：开发发票识别工具',
      root
    );

    expect(result.contexts).toBe(1);
    expect(result.hasGoal).toBe(true);

    const store = new ProjectItemStore(projectId);
    try {
      await store.initialize();
      const contexts = await store.list('context');
      expect(contexts).toHaveLength(1);
      expect(contexts[0].content).toBe('开发发票识别工具');
      expect(contexts[0].type).toBe('goal');
    } finally {
      await store.close().catch(() => {});
    }
  });

  it('迁移态 persist 产物写入需求 requirementId', async () => {
    const projectDir = join(root, projectId2);
    mkdirSync(projectDir, { recursive: true });
    const result = await ImplicitEngineHook.persist(
      projectId2,
      '项目目标：开发票据处理工具\n产出：E:\\out\\invoice.pdf',
      root
    );
    expect(result.deliverables).toBe(1);

    const requirement = new RequirementTracker(projectId2, root)
      .list()
      .find((r) => r.content === '开发票据处理工具');
    expect(requirement).toBeDefined();

    const store = new ProjectItemStore(projectId2);
    try {
      await store.initialize();
      const artifacts = await store.list('artifact');
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0].requirementId).toBe(requirement!.id);
    } finally {
      await store.close().catch(() => {});
    }
  });
});
