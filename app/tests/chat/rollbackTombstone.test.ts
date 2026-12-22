/**
 * C3：检查点回滚的事件投影墓碑计算。
 */
import { describe, expect, it } from 'bun:test';
import { computeRollbackDeletedRange } from '../../src/chat/services/rollbackTombstone';

describe('computeRollbackDeletedRange', () => {
  it('检查点后的派生消息 ⇒ 从边界之后到末尾生成删除区间', () => {
    const derived = [
      { id: 'm1', lastEventSeq: 5 },
      { id: 'm2', lastEventSeq: 9 },
      { id: 'm3', lastEventSeq: 15 },
    ];
    expect(
      computeRollbackDeletedRange(derived, [{ id: 'm1' }, { id: 'm2' }])
    ).toEqual({
      startSeq: 10,
      endSeq: null,
    });
  });

  it('检查点已含全部派生消息 ⇒ 不生成墓碑', () => {
    const derived = [
      { id: 'm1', lastEventSeq: 5 },
      { id: 'm2', lastEventSeq: 9 },
    ];
    expect(
      computeRollbackDeletedRange(derived, [{ id: 'm1' }, { id: 'm2' }])
    ).toBeNull();
  });

  it('回滚到空检查点 ⇒ 隐藏全部派生消息', () => {
    const derived = [{ id: 'm1', lastEventSeq: 7 }];
    expect(computeRollbackDeletedRange(derived, [])).toEqual({
      startSeq: 7,
      endSeq: null,
    });
  });
});
