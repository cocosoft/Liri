/**
 * GitWorktreeProvider 项目根一致性回归（issue #2593）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitWorktreeProvider } from '../../../packages/workspaces/src/workspaces/provider/GitWorktreeProvider';

describe('GitWorktreeProvider projectRoot（issue #2593）', () => {
  it('isApplicable 拒绝不同项目根；prepare 校验不一致', async () => {
    const a = mkdtempSync(join(tmpdir(), 'wt-root-a-'));
    const b = mkdtempSync(join(tmpdir(), 'wt-root-b-'));
    try {
      const provider = new GitWorktreeProvider({ projectRoot: a });
      expect(await provider.isApplicable(b)).toBe(false);
      await expect(
        provider.prepare({ runId: 'r1', projectRoot: b } as never)
      ).rejects.toThrow(/projectRoot mismatch/i);
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });
});
