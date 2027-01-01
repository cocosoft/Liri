/**
 * P0（issue #2596）：项目域子存储的 `projectId` 路径段防线回归。
 *
 * 修复前：`ProjectHistoryStore` / `RequirementTracker` 直接把 `projectId` 拼进路径 ⇒
 * `../../evil` 可在数据根之外创建/覆盖文件。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ProjectHistoryStore } from '../../../packages/project/src/project/ProjectHistoryStore';
import { RequirementTracker } from '../../../packages/project/src/project/RequirementTracker';

const created: string[] = [];

function makeDataRoot(): { root: string; projectsDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'project-store-guard-'));
  created.push(root);
  const projectsDir = join(root, 'projects');
  mkdirSync(projectsDir, { recursive: true });
  return { root, projectsDir };
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ProjectHistoryStore / RequirementTracker — projectId 路径段防线（#2596）', () => {
  it('ProjectHistoryStore 拒绝越界 projectId', () => {
    expect(() => new ProjectHistoryStore('../../evilhist')).toThrow(
      /projectId 非法/
    );
    expect(() => new ProjectHistoryStore('a\\b')).toThrow(/projectId 非法/);
  });

  it('RequirementTracker 拒绝越界 projectId', () => {
    expect(() => new RequirementTracker('../../evilreq')).toThrow(
      /projectId 非法/
    );
    expect(() => new RequirementTracker('..')).toThrow(/projectId 非法/);
  });

  it('正常 projectId 可构造', () => {
    const { projectsDir } = makeDataRoot();
    expect(() => new ProjectHistoryStore('p1')).not.toThrow();
    expect(() => new RequirementTracker('p1', projectsDir)).not.toThrow();
  });
});
