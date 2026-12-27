import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';
import { RequirementTracker } from '@modules/project/RequirementTracker';

const projectsRoot = join(tmpdir(), `req-dual-store-test-${Date.now()}`);
const projectId = `p-req-dual-${Date.now()}`;
const projectId2 = `p-req-dual-reqid-${Date.now()}`;
const dataProjectDir = join(resolveDataDir(), 'projects', projectId);
const dataProjectDir2 = join(resolveDataDir(), 'projects', projectId2);

afterAll(() => {
  try {
    rmSync(projectsRoot, { force: true, recursive: true });
    rmSync(dataProjectDir, { force: true, recursive: true });
    rmSync(dataProjectDir2, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('RequirementTracker.checkCoverage — artifacts.json 与 items.db 双存储', () => {
  it('artifacts.json 仅含 input 时仍合并 items.db 的 output 证据', async () => {
    const projectDir = join(projectsRoot, projectId);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, 'artifacts.json'),
      JSON.stringify([
        {
          id: 'input-1',
          projectId,
          kind: 'input',
          title: '需求原始附件',
          content: '用户上传的会议纪要',
          createdAt: new Date().toISOString(),
        },
      ]),
      'utf-8'
    );

    const store = new ProjectItemStore(projectId);
    try {
      await store.initialize();
      await store.upsert({
        id: 'db-output-1',
        projectId,
        kind: 'artifact',
        type: 'artifact',
        title: '结算模块设计文档',
        content: '支付网关接入说明',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    } finally {
      await store.close().catch(() => {});
    }

    const tracker = new RequirementTracker(projectId, projectsRoot);
    const req = tracker.register({
      type: 'requirement',
      content: '结算模块设计文档需要支持多种支付方式',
    });

    const coverage = await tracker.checkCoverage();
    const entry = coverage.find((c) => c.requirement.id === req.id);
    expect(entry).toBeDefined();
    expect(entry!.covered).toBe(true);
    expect(entry!.evidence).toContain('结算模块设计文档');
  });

  it('items.db 产物按 requirementId 直接覆盖（无需内容片段命中）', async () => {
    const projectDir = join(projectsRoot, projectId2);
    mkdirSync(projectDir, { recursive: true });
    const tracker = new RequirementTracker(projectId2, projectsRoot);
    const req = tracker.register({
      type: 'requirement',
      content: '需要支持导出功能',
    });

    const store = new ProjectItemStore(projectId2);
    try {
      await store.initialize();
      await store.upsert({
        id: 'db-output-req',
        projectId: projectId2,
        kind: 'artifact',
        type: 'artifact',
        title: '完全无关交付物标题',
        content: '完全无关的交付物内容XYZ',
        requirementId: req.id,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    } finally {
      await store.close().catch(() => {});
    }

    const coverage = await tracker.checkCoverage();
    const entry = coverage.find((c) => c.requirement.id === req.id);
    expect(entry?.covered).toBe(true);
    expect(entry?.evidence).toContain('完全无关交付物标题');
  });
});
