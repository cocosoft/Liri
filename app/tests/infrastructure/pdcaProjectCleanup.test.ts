// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P2-5（2026-12-05）：项目删除时的编排清理选择器。
 *
 * 锁定两条口径：
 * - 只选该项目下的检查点；
 * - phase / status 任一为终态即跳过（与 `handlePdcaAbortTask` 同源）。
 */
import { describe, expect, it } from 'bun:test';
import { selectActiveProjectPdcaTasks } from '../../src/infrastructure/http/handlers/pdcaProjectCleanup';

const sets = {
  terminal: new Set(['completed', 'failed', 'abort', 'cancelled']),
  terminalPhases: new Set(['completed', 'failed', 'abort']),
};

function indexOf(
  rows: Array<[string, Record<string, unknown>]>
): Map<string, Record<string, unknown>> {
  return new Map(rows);
}

describe('selectActiveProjectPdcaTasks', () => {
  it('只返回目标项目的非终态任务', () => {
    const index = indexOf([
      [
        'pdca_a',
        {
          projectId: 'p1',
          phase: 'execute',
          status: 'running',
          workItemId: 'wi_a',
        },
      ],
      ['pdca_b', { projectId: 'p1', phase: 'completed', status: 'completed' }],
      ['pdca_c', { projectId: 'p2', phase: 'execute', status: 'running' }],
    ]);

    expect(selectActiveProjectPdcaTasks(index, 'p1', sets)).toEqual([
      { taskId: 'pdca_a', workItemId: 'wi_a' },
    ]);
  });

  it('status 为终态时即使 phase 非终态也跳过', () => {
    const index = indexOf([
      ['pdca_d', { projectId: 'p1', phase: 'execute', status: 'cancelled' }],
      ['pdca_e', { projectId: 'p1', phase: 'plan_pending', status: 'running' }],
    ]);

    expect(selectActiveProjectPdcaTasks(index, 'p1', sets)).toEqual([
      { taskId: 'pdca_e' },
    ]);
  });

  it('缺少 projectId 的检查点不选中', () => {
    const index = indexOf([
      ['pdca_f', { phase: 'execute', status: 'running' }],
    ]);
    expect(selectActiveProjectPdcaTasks(index, 'p1', sets)).toEqual([]);
  });
});
