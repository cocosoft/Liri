/**
 * TAORLoop 自动验证输出解析回归（issue #2468）。
 */
import { describe, expect, it } from 'bun:test';
import { evaluateAutoVerifyOutput } from '@modules/query/TAORLoop.js';

describe('evaluateAutoVerifyOutput（issue #2468）', () => {
  it('无项目类型跳过文本不判失败；日志中的 emoji 不干扰步骤结果', () => {
    expect(
      evaluateAutoVerifyOutput(
        '未检测到已知项目类型，跳过自动验证。可通过 config set verify.commands 手动配置验证命令。'
      )
    ).toBeNull();
    expect(evaluateAutoVerifyOutput('SKIPPED')).toBeNull();
    expect(evaluateAutoVerifyOutput('')).toBeNull();

    expect(
      evaluateAutoVerifyOutput(
        '✅ check: OK\n✅ test: passed\n日志输出: ❌ noise'
      )
    ).toBe(true);
    expect(evaluateAutoVerifyOutput('✅ check: OK\n❌ test: failed')).toBe(
      false
    );
  });
});
