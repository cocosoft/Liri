// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 压缩提交不变量（P2-4，2026-12-21）
 *
 * 契约：
 * - 同一 windowBasis 比较 before/after；applied 必须 after < before；
 * - 摘要非空且不嵌套历史摘要；
 * - 压缩提交必须携带任务续接状态（目标/未完成步骤/下一步）；
 * - buildContinuationSummary 输出可注入的结构化任务续接摘要。
 */

import { describe, expect, test } from 'bun:test';
import {
  buildContinuationSummary,
  validateCompactionCommit,
  type ContinuationSummary,
} from '@modules/compaction/compactionInvariant';

const TASK_STATE: ContinuationSummary = {
  goal: '完成会话模块整改',
  completed: ['P0 诊断基线'],
  pending: ['P1 状态内核', 'P2 长任务质量'],
  blockers: ['需要运行真实回放'],
  nextStep: '实现事件追加边界校验',
};

describe('validateCompactionCommit', () => {
  test('合法压缩返回 OK 与精确 savingRatio', () => {
    const decision = validateCompactionCommit({
      beforeTokens: 1000,
      afterTokens: 600,
      beforeBasis: 'model',
      afterBasis: 'model',
      summary: 'valid summary',
      taskState: TASK_STATE,
    });
    expect(decision).toEqual({ ok: true, savingRatio: 0.4 });
  });

  test('after >= before 拒绝 no_reduction', () => {
    expect(
      validateCompactionCommit({
        beforeTokens: 100,
        afterTokens: 150,
        beforeBasis: 'model',
        afterBasis: 'model',
        summary: 'valid summary',
        taskState: TASK_STATE,
      })
    ).toEqual({ ok: false, reason: 'no_reduction' });
  });

  test('windowBasis 混算拒绝 basis_mismatch', () => {
    expect(
      validateCompactionCommit({
        beforeTokens: 100,
        afterTokens: 50,
        beforeBasis: 'layerWindow',
        afterBasis: 'modelWindow',
        summary: 'valid summary',
        taskState: TASK_STATE,
      })
    ).toEqual({ ok: false, reason: 'basis_mismatch' });
  });

  test('空摘要/嵌套历史摘要被拒绝', () => {
    expect(
      validateCompactionCommit({
        beforeTokens: 100,
        afterTokens: 50,
        beforeBasis: 'model',
        afterBasis: 'model',
        summary: '   ',
        taskState: TASK_STATE,
      })
    ).toEqual({ ok: false, reason: 'empty_summary' });
    expect(
      validateCompactionCommit({
        beforeTokens: 100,
        afterTokens: 50,
        beforeBasis: 'model',
        afterBasis: 'model',
        summary:
          '[Previous conversation summary]\nold\n[Previous conversation summary]\nolder',
        taskState: TASK_STATE,
      })
    ).toEqual({ ok: false, reason: 'nested_summary' });
  });

  test('缺少任务续接状态拒绝 missing_task_state', () => {
    expect(
      validateCompactionCommit({
        beforeTokens: 100,
        afterTokens: 50,
        beforeBasis: 'model',
        afterBasis: 'model',
        summary: 'valid summary',
      })
    ).toEqual({ ok: false, reason: 'missing_task_state' });
  });
});

describe('buildContinuationSummary', () => {
  test('保留目标/已完成/未完成/阻塞/下一步并规范化去空', () => {
    const summary = buildContinuationSummary({
      goal: '  完成整改  ',
      completed: [' P0 ', ''],
      pending: ['P1', 'P2'],
      blockers: ['等待评审'],
      nextStep: ' 执行 P1 ',
    });
    expect(summary).toEqual({
      goal: '完成整改',
      completed: ['P0'],
      pending: ['P1', 'P2'],
      blockers: ['等待评审'],
      nextStep: '执行 P1',
    });
  });
});
