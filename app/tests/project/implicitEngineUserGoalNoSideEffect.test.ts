import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';

const root = join(
  tmpdir(),
  `implicit-usergoal-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
);
const projectId = `p-usergoal-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const projectDir = join(root, projectId);
const dataProjectDir = join(resolveDataDir(), 'projects', projectId);

afterAll(() => {
  try {
    rmSync(root, { force: true, recursive: true });
    rmSync(dataProjectDir, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('ImplicitEngineHook.persist — 仅 userGoalHit 无写入副作用', () => {
  it('返回 hasGoal=true 且不创建项目目录或 items.db', async () => {
    const result = await ImplicitEngineHook.persist(
      projectId,
      '',
      root,
      undefined,
      '帮我做个记账软件'
    );

    expect(result.contexts).toBe(0);
    expect(result.deliverables).toBe(0);
    expect(result.hasGoal).toBe(true);
    expect(existsSync(projectDir)).toBe(false);
    expect(existsSync(dataProjectDir)).toBe(false);
  });
});
