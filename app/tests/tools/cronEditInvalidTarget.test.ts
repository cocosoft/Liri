/**
 * CronEditTool 非法 target 校验回归（issue #2292）。
 */
import { describe, expect, it } from 'bun:test';
import { CronEditTool } from '@openliri/tool-task';

describe('CronEditTool 非法 target（issue #2292）', () => {
  it('validateInput 拒绝不在枚举内的 target', () => {
    const tool = CronEditTool.create();
    for (const target of ['existing', 'bad', '']) {
      const result = tool.validateInput?.({
        id: 'job-1',
        name: 'x',
        target,
      });
      expect(result?.result).toBe(false);
      expect(result && !result.result ? String(result.message) : '').toMatch(
        /target/i
      );
    }
    const ok = tool.validateInput?.({
      id: 'job-1',
      name: 'x',
      target: 'new_once',
    });
    expect(ok?.result).toBe(true);
  });
});
