import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RequirementTracker } from '@modules/project/RequirementTracker';

const root = join(
  tmpdir(),
  `req-invalid-type-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
);
const projectId = `p-req-invalid-type-${Date.now()}-${Math.random().toString(16).slice(2)}`;

afterAll(() => {
  try {
    rmSync(root, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('RequirementTracker.register — type 枚举校验', () => {
  it('非法 type 抛错且不创建 requirements.json', () => {
    const projectDir = join(root, projectId);
    mkdirSync(projectDir, { recursive: true });
    const tracker = new RequirementTracker(projectId, root);

    expect(() =>
      tracker.register({
        type: 'bogus' as never,
        content: '支持微信支付',
      })
    ).toThrow(/Invalid requirement type/);
    expect(existsSync(join(projectDir, 'requirements.json'))).toBe(false);
    expect(tracker.list()).toEqual([]);
  });
});
