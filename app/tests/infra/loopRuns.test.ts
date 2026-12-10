/**
 * LoopRun 台账（P1-1，2026-12-03）
 *
 * 锁定三件事：
 * ① 写入后可按时间倒序读回（含 roleId / triggerKind / policyVersion）；
 * ② 停止原因 → 状态派生唯一（completed ⇒ succeeded，aborted ⇒ aborted，其余 failed）；
 * ③ 按 loopType 聚合 total / succeeded / failed / aborted / unclassified 与 byStopReason。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';

import {
  LoopRunStore,
  aggregateLoopRuns,
  aggregateLoopRunsBy,
  mapTerminationToStopReason,
  statusForStopReason,
} from '@openliri/infra/system/loopRuns';
import type { LoopRunRow } from '@openliri/infra/system/loopRuns';

const paths: string[] = [];

function makeStore(): { store: LoopRunStore; path: string } {
  const path = join(tmpdir(), `loop-runs-${randomUUID().slice(0, 8)}.db`);
  paths.push(path);
  return { store: new LoopRunStore(path), path };
}

afterEach(() => {
  for (const path of paths.splice(0)) {
    for (const f of [path, `${path}-wal`, `${path}-shm`]) {
      try {
        unlinkSync(f);
      } catch {
        // @ignore-catch: 临时文件可能未创建
      }
    }
  }
});

describe('LoopRunStore', () => {
  it('写入后可读回，并保留角色 / 触发依据', async () => {
    const { store } = makeStore();
    const startedAt = Date.now() - 1000;
    await store.record({
      loopType: 'pdca',
      loopKey: 'task-1',
      sessionId: 'sess-1',
      roleId: 'reviewer',
      stopReason: 'loop_completed',
      triggerKind: 'pdca',
      policyVersion: 'v1',
      retries: 2,
      startedAt,
      endedAt: Date.now(),
      metadata: { note: 'ok' },
    });

    const rows = await store.listRecent(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      loopType: 'pdca',
      loopKey: 'task-1',
      sessionId: 'sess-1',
      roleId: 'reviewer',
      status: 'loop_succeeded',
      stopReason: 'loop_completed',
      triggerKind: 'pdca',
      policyVersion: 'v1',
      retries: 2,
    });
    expect(rows[0].metadata).toEqual({ note: 'ok' });
    await store.close();
  });

  it('聚合按类型统计成功 / 失败 / 中止与停止原因', async () => {
    const { store } = makeStore();
    const now = Date.now();
    const base = { startedAt: now - 10, endedAt: now } as const;
    await store.record({
      ...base,
      loopType: 'cron',
      stopReason: 'loop_completed',
      triggerKind: 'schedule',
    });
    await store.record({
      ...base,
      loopType: 'cron',
      stopReason: 'loop_error',
      triggerKind: 'schedule',
    });
    await store.record({
      ...base,
      loopType: 'react',
      stopReason: 'loop_aborted',
      triggerKind: 'chat',
    });
    await store.record({
      ...base,
      loopType: 'cron',
      stopReason: 'loop_unclassified',
      triggerKind: 'schedule',
    });

    const summary = await store.aggregate(10);
    const cron = summary.find((s) => s.loopType === 'cron');
    expect(cron).toMatchObject({
      total: 3,
      succeeded: 1,
      failed: 2,
      aborted: 0,
      unclassified: 1,
    });
    expect(cron?.byStopReason).toEqual({
      loop_completed: 1,
      loop_error: 1,
      loop_unclassified: 1,
    });
    const react = summary.find((s) => s.loopType === 'react');
    expect(react).toMatchObject({ total: 1, aborted: 1 });
    await store.close();
  });

  it('写失败 fail-open：台账不可用时不把错误抛给循环', async () => {
    // 目录不存在 ⇒ SQLite 打不开；record 只 warn，不 reject
    const badPath = join(tmpdir(), `loop-runs-missing-${randomUUID()}`, 'x.db');
    const store = new LoopRunStore(badPath);

    await expect(
      store.record({
        loopType: 'react',
        stopReason: 'loop_error',
        startedAt: Date.now(),
        endedAt: Date.now(),
      })
    ).resolves.toBeUndefined();
  });

  it('条件查询按 loopType / roleId / triggerKind 精确过滤', async () => {
    const { store } = makeStore();
    const base = { startedAt: 1, endedAt: 2 } as const;
    await store.record({
      ...base,
      loopType: 'cron',
      roleId: 'reviewer',
      triggerKind: 'schedule',
      stopReason: 'loop_completed',
    });
    await store.record({
      ...base,
      loopType: 'pdca',
      roleId: 'planner',
      triggerKind: 'pdca',
      stopReason: 'loop_completed',
    });
    await store.record({
      ...base,
      loopType: 'react',
      triggerKind: 'chat',
      stopReason: 'loop_error',
    });

    expect(
      (await store.query({ loopType: 'cron' })).map((r) => r.loopType)
    ).toEqual(['cron']);
    expect(
      (await store.query({ roleId: 'planner' })).map((r) => r.loopType)
    ).toEqual(['pdca']);
    expect(
      (await store.query({ triggerKind: 'chat' })).map((r) => r.loopType)
    ).toEqual(['react']);
    // 组合条件按 AND
    expect(await store.query({ loopType: 'cron', roleId: 'planner' })).toEqual(
      []
    );
    await store.close();
  });
});

describe('stopReason 映射（单一派生点）', () => {
  it('TerminationReason → LoopStopReason', () => {
    expect(mapTerminationToStopReason('completed')).toBe('loop_completed');
    expect(mapTerminationToStopReason('max_turns')).toBe('loop_max_turns');
    expect(mapTerminationToStopReason('budget_exhausted')).toBe(
      'loop_budget_exhausted'
    );
    // 同义原因共享同一台账原因（输出预算耗尽仍是预算类）
    expect(mapTerminationToStopReason('output_budget_exhausted')).toBe(
      'loop_budget_exhausted'
    );
    expect(mapTerminationToStopReason('aborted')).toBe('loop_aborted');
    expect(mapTerminationToStopReason('system_aborted')).toBe('loop_aborted');
    // 审批挂起：粗桶仍是 loop_blocked（历史口径），精确语义由 facet 表达为 paused
    expect(mapTerminationToStopReason('awaiting_approval')).toBe(
      'loop_blocked'
    );
    expect(mapTerminationToStopReason('timeout')).toBe('loop_timeout');
    expect(mapTerminationToStopReason('environment_blocked')).toBe(
      'loop_environment_blocked'
    );
    // 已知原因归 error 族粗桶（facet 另行区分 resumable / needsHuman，见覆盖率测试）
    expect(mapTerminationToStopReason('loop_detected')).toBe('loop_error');
    // P1：未登记 / 空原因不再塌陷成 loop_error，而是显式未分类（可聚合计数）
    expect(mapTerminationToStopReason(undefined)).toBe('loop_unclassified');
    expect(mapTerminationToStopReason('')).toBe('loop_unclassified');
  });

  it('聚合结果按 total 倒序（便于端点直接展示大头）', () => {
    const row = (
      id: string,
      loopType: LoopRunRow['loopType'],
      status: LoopRunRow['status'],
      stopReason: string
    ): LoopRunRow => ({
      id,
      loopType,
      status,
      stopReason: stopReason as LoopRunRow['stopReason'],
      startedAt: 0,
      endedAt: 0,
    });
    const summary = aggregateLoopRuns([
      row('1', 'react', 'loop_succeeded', 'loop_completed'),
      row('2', 'cron', 'loop_succeeded', 'loop_completed'),
      row('3', 'cron', 'loop_failed', 'loop_error'),
    ]);

    expect(summary.map((s) => s.loopType)).toEqual(['cron', 'react']);
  });

  it('按 roleId 聚合：缺失角色归 unassigned，成功率与停止原因同口径', () => {
    const row = (
      id: string,
      roleId: string | undefined,
      status: LoopRunRow['status'],
      stopReason: string
    ): LoopRunRow => ({
      id,
      loopType: 'pdca',
      ...(roleId ? { roleId } : {}),
      status,
      stopReason: stopReason as LoopRunRow['stopReason'],
      startedAt: 0,
      endedAt: 0,
    });
    const summary = aggregateLoopRunsBy(
      [
        row('1', 'reviewer', 'loop_succeeded', 'loop_completed'),
        row('2', 'reviewer', 'loop_failed', 'loop_error'),
        row('3', undefined, 'loop_aborted', 'loop_aborted'),
      ],
      'roleId'
    );

    expect(summary.map((s) => s.key)).toEqual(['reviewer', 'unassigned']);
    expect(summary[0]).toMatchObject({ total: 2, succeeded: 1, failed: 1 });
    expect(summary[1]).toMatchObject({ total: 1, aborted: 1 });
  });

  it('状态由原因派生（不各写一套）', () => {
    expect(statusForStopReason('loop_completed')).toBe('loop_succeeded');
    expect(statusForStopReason('loop_aborted')).toBe('loop_aborted');
    for (const reason of [
      'loop_max_turns',
      'loop_budget_exhausted',
      'loop_timeout',
      'loop_environment_blocked',
      'loop_blocked',
      'loop_error',
      'loop_unclassified',
    ] as const) {
      expect(statusForStopReason(reason)).toBe('loop_failed');
    }
  });

  it('聚合纯函数对空输入返回空数组', () => {
    expect(aggregateLoopRuns([])).toEqual([]);
  });
});
