/** Issue #2824：顶层 title 缺失时回退 metadata.title。 */
import { describe, expect, it } from 'bun:test';
import { resolveSessionTitle } from '../../src/runtime/api/sessionAgentOpsSupport';

describe('resolveSessionTitle (#2824)', () => {
  it('顶层 title 缺失/空白 ⇒ 回退 metadata.title', () => {
    expect(resolveSessionTitle(undefined, { title: 'Git状态简要排查' })).toBe(
      'Git状态简要排查'
    );
    expect(resolveSessionTitle('', { title: '只读检查 Git 仓库状态' })).toBe(
      '只读检查 Git 仓库状态'
    );
    expect(resolveSessionTitle('  ', { title: 'A' })).toBe('A');
  });

  it('顶层 title 优先；均缺失返回空串', () => {
    expect(resolveSessionTitle('真实标题', { title: '旧标题' })).toBe(
      '真实标题'
    );
    expect(resolveSessionTitle(undefined, undefined)).toBe('');
  });
});
