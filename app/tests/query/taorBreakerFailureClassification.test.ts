/**
 * #1864：TAOR 熔断硬失败分型回归。
 *
 * 现场：5 轮工具失败被统一记为 tool_error，其中多数轮次还有成功工具调用，
 * 且最后一轮是 safety_blocked ⇒ 被误判“连续相同错误 5 次”熔断。
 */
import { describe, expect, it } from 'bun:test';
import { hardFailureErrorKeyForTurn } from '@modules/query/taor/helpers';

describe('#1864 hardFailureErrorKeyForTurn', () => {
  it('含成功结果的轮次不计硬失败', () => {
    expect(
      hardFailureErrorKeyForTurn([
        { status: 'success' },
        { status: 'error', failureKind: 'tool_error' },
      ])
    ).toBeNull();
  });

  it('全失败 tool_error ⇒ tool_error', () => {
    expect(
      hardFailureErrorKeyForTurn([
        { status: 'error', failureKind: 'tool_error' },
        { status: 'error' },
      ])
    ).toBe('tool_error');
  });

  it('混合失败类型按 failureKind 组合区分，不混计为相同错误', () => {
    expect(
      hardFailureErrorKeyForTurn([
        { status: 'error', failureKind: 'tool_error' },
        { status: 'error', failureKind: 'safety_blocked' },
      ])
    ).toBe('safety_blocked+tool_error');
  });

  it('环境阻塞类全失败走 environment_blocked 预算，不计硬失败', () => {
    expect(
      hardFailureErrorKeyForTurn([
        { status: 'error', failureKind: 'permission_denied' },
        { status: 'error', failureKind: 'safety_blocked' },
      ])
    ).toBeNull();
  });

  it('expected_nonzero_exit / sandbox_write_denied 属有效证据，不计硬失败', () => {
    expect(
      hardFailureErrorKeyForTurn([
        { status: 'error', failureKind: 'expected_nonzero_exit' },
      ])
    ).toBeNull();
    expect(
      hardFailureErrorKeyForTurn([
        { status: 'error', failureKind: 'sandbox_write_denied' },
      ])
    ).toBeNull();
  });

  it('中止/待审批为中性，不计硬失败', () => {
    expect(
      hardFailureErrorKeyForTurn([
        { status: 'aborted', failureKind: 'aborted' },
      ])
    ).toBeNull();
    expect(
      hardFailureErrorKeyForTurn([
        {
          status: 'error',
          failureKind: 'workspace_escape_pending_approval',
        },
      ])
    ).toBeNull();
  });
});
