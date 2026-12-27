import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { RequirementTracker } from '@modules/project/RequirementTracker';

const root = join(
  tmpdir(),
  `req-malformed-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
);
const projectId = `p-req-malformed-${Date.now()}-${Math.random().toString(16).slice(2)}`;

afterAll(() => {
  try {
    rmSync(root, { force: true, recursive: true });
    rmSync(join(resolveDataDir(), 'projects', projectId), {
      force: true,
      recursive: true,
    });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('RequirementTracker — 坏条目不导致覆盖检查崩溃', () => {
  it('load 过滤结构非法条目，list 与 checkCoverage 正常', async () => {
    const projectDir = join(root, projectId);
    mkdirSync(projectDir, { recursive: true });
    const valid = {
      id: 'req_valid',
      type: 'requirement',
      content: '支持微信支付',
      createdAt: '2026-12-27T00:00:00.000Z',
    };
    writeFileSync(
      join(projectDir, 'requirements.json'),
      JSON.stringify([{}, { id: 'req_x' }, valid]),
      'utf8'
    );

    const tracker = new RequirementTracker(projectId, root);
    expect(tracker.list().map((r) => r.id)).toEqual(['req_valid']);
    const coverage = await tracker.checkCoverage();
    expect(coverage).toHaveLength(1);
    expect(coverage[0].requirement.id).toBe('req_valid');
    expect(coverage[0].covered).toBe(false);
  });
});
