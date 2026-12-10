/**
 * LoopRun 台账（P1-1，2026-12-03）
 *
 * 锁定三件事：
 * ① 写入后可按时间倒序读回（含 roleId / triggerKind / policyVersion）；
 * ② 停止原因 → 状态派生唯一（completed ⇒ succeeded，aborted ⇒ aborted，
 *    paused 系 ⇒ paused，其余 failed）；
 * ③ 按 loopType 聚合 total / succeeded / failed / aborted / paused / unclassified 与 byStopReason。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';

import { Database } from '@openliri/infra/external';
import {
  LOOP_RUNS_TABLE,
  LoopRunStore,
  aggregateLoopRuns,
  aggregateLoopRunsBy,
  backfillPausedStatus,
  mapTerminationToStopReason,
  statusForStopReason,
} from '@openliri/infra/system/loopRuns';
import type {
  LoopRunRow,
  LoopStopReason,
  LoopType,
} from '@openliri/infra/system/loopRuns';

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

  it('原始原因优先：awaiting_approval 落 loop_paused；无原因的跳过仍是 failed', async () => {
    const { store } = makeStore();
    const now = Date.now();
    await store.record({
      loopType: 'react',
      stopReason: 'loop_blocked',
      terminationReason: 'awaiting_approval',
      triggerKind: 'chat',
      startedAt: now,
      endedAt: now,
    });
    await store.record({
      loopType: 'dream',
      stopReason: 'loop_blocked',
      triggerKind: 'system',
      startedAt: now,
      endedAt: now,
    });

    const rows = await store.listRecent(10);
    expect(rows.find((r) => r.loopType === 'react')?.status).toBe(
      'loop_paused'
    );
    // 无原始原因的「跳过未执行」：桶默认 facet 是 incomplete，P2 决策仍落 failed
    expect(rows.find((r) => r.loopType === 'dream')?.status).toBe(
      'loop_failed'
    );

    const summary = await store.aggregate(10);
    expect(summary.find((s) => s.loopType === 'react')).toMatchObject({
      total: 1,
      paused: 1,
      failed: 0,
    });
    await store.close();
  });

  it('父循环关联：parentLoopKey 写入并读回 parentId（无父循环则不写该字段）', async () => {
    const { store } = makeStore();
    await store.record({
      loopType: 'pdca',
      loopKey: 'stage-task-1:requirement',
      parentLoopKey: 'stage-task-1',
      stopReason: 'loop_completed',
      startedAt: 1,
      endedAt: 2,
    });
    await store.record({
      loopType: 'react',
      loopKey: 'sess-1',
      stopReason: 'loop_completed',
      startedAt: 1,
      endedAt: 2,
    });

    const rows = await store.listRecent(10);
    expect(rows.find((r) => r.loopType === 'pdca')?.parentId).toBe(
      'stage-task-1'
    );
    expect(rows.find((r) => r.loopType === 'react')).not.toHaveProperty(
      'parentId'
    );
    await store.close();
  });

  it('旧库（无 parent_id 列）自动补列，迁移幂等且不丢数据', async () => {
    const path = join(
      tmpdir(),
      `loop-runs-legacy-${randomUUID().slice(0, 8)}.db`
    );
    paths.push(path);
    const legacy = await new Promise<Database>((resolve, reject) => {
      const opened = new Database(path, (err: Error | null) =>
        err ? reject(err) : resolve(opened)
      );
    });
    await new Promise<void>((resolve, reject) => {
      legacy.run(
        `CREATE TABLE ${LOOP_RUNS_TABLE} (
           id TEXT PRIMARY KEY, loop_type TEXT NOT NULL, loop_key TEXT,
           session_id TEXT, role_id TEXT, status TEXT NOT NULL,
           stop_reason TEXT NOT NULL, trigger_kind TEXT, policy_version TEXT,
           retries INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL,
           ended_at INTEGER NOT NULL, metadata_json TEXT)`,
        (err: Error | null) => (err ? reject(err) : resolve())
      );
    });
    await new Promise<void>((resolve) => legacy.close(() => resolve()));

    const store = new LoopRunStore(path);
    await store.record({
      loopType: 'pdca',
      loopKey: 'child',
      parentLoopKey: 'parent',
      stopReason: 'loop_completed',
      startedAt: 1,
      endedAt: 2,
    });
    expect((await store.listRecent(1))[0]?.parentId).toBe('parent');
    await store.close();

    // 再次打开：列已存在 ⇒ 不重复 ALTER，数据仍在
    const again = new LoopRunStore(path);
    expect((await again.listRecent(1))[0]?.parentId).toBe('parent');
    await again.close();
  });

  it('本地原因 stage_awaiting_approval ⇒ loop_paused（阶段等审批不再记失败）', async () => {
    const { store } = makeStore();
    await store.record({
      loopType: 'stage',
      stopReason: 'loop_blocked',
      terminationReason: 'stage_awaiting_approval',
      triggerKind: 'pdca',
      startedAt: 1,
      endedAt: 2,
    });

    const [row] = await store.listRecent(1);
    expect(row?.status).toBe('loop_paused');
    expect(row?.metadata).toMatchObject({
      terminationReason: 'stage_awaiting_approval',
    });
    await store.close();
  });

  it('原始原因自动并入 metadata（供读取侧重算 facet，不丢失输入）', async () => {
    const { store } = makeStore();
    await store.record({
      loopType: 'react',
      stopReason: 'loop_max_turns',
      terminationReason: 'max_turns',
      metadata: { iteration: 2 },
      startedAt: 1,
      endedAt: 2,
    });

    expect((await store.listRecent(1))[0]?.metadata).toEqual({
      iteration: 2,
      terminationReason: 'max_turns',
    });
    await store.close();
  });

  it('聚合从落库原始原因还原 incomplete / resumable（含 failed-but-resumable）', async () => {
    const { store } = makeStore();
    const base = { startedAt: 1, endedAt: 2 } as const;
    await store.record({
      ...base,
      loopType: 'pdca',
      stopReason: 'loop_max_turns',
      terminationReason: 'max_turns',
    });
    // compaction_failed：outcome=failed 但 resumable=true（粗桶无法还原）
    await store.record({
      ...base,
      loopType: 'pdca',
      stopReason: 'loop_error',
      terminationReason: 'compaction_failed',
    });
    await store.record({
      ...base,
      loopType: 'pdca',
      stopReason: 'loop_error',
    });

    const pdca = (await store.aggregate(10)).find((s) => s.loopType === 'pdca');
    expect(pdca).toMatchObject({
      total: 3,
      failed: 3,
      incomplete: 1,
      resumable: 2,
      needsHuman: 0,
    });
    // 分布键按原始原因（粗桶会把 max_turns / compaction_failed 合并成 loop_error）
    expect(pdca?.byStopReason).toEqual({
      max_turns: 1,
      compaction_failed: 1,
      loop_error: 1,
    });
    await store.close();
  });

  it('给了原始原因 ⇒ stop_reason 取 facet.bucket（不与 status 双源）', async () => {
    const { store } = makeStore();
    await store.record({
      loopType: 'pdca',
      // 调用方传错桶：真相是 max_turns（可续），stop_reason 应以 facet 为准
      stopReason: 'loop_error',
      terminationReason: 'max_turns',
      startedAt: 1,
      endedAt: 2,
    });

    const [row] = await store.listRecent(1);
    expect(row?.stopReason).toBe('loop_max_turns');
    expect(row?.status).toBe('loop_failed');
    await store.close();
  });

  it('聚合 needsHuman：审批挂起单独计数，不混入 failed', async () => {
    const { store } = makeStore();
    await store.record({
      loopType: 'react',
      stopReason: 'loop_blocked',
      terminationReason: 'awaiting_approval',
      startedAt: 1,
      endedAt: 2,
    });
    await store.record({
      loopType: 'react',
      stopReason: 'loop_error',
      startedAt: 1,
      endedAt: 2,
    });

    const react = (await store.aggregate(10)).find(
      (s) => s.loopType === 'react'
    );
    expect(react).toMatchObject({
      total: 2,
      paused: 1,
      failed: 1,
      needsHuman: 1,
    });
    expect(react?.byStopReason).toEqual({
      awaiting_approval: 1,
      loop_error: 1,
    });
    await store.close();
  });

  it('未登记的 loopType 拒写（运行时野值不落库）', async () => {
    const { store } = makeStore();
    await store.record({
      loopType: 'wild_loop' as LoopType,
      stopReason: 'loop_error',
      startedAt: 1,
      endedAt: 2,
    });

    expect(await store.listRecent(10)).toEqual([]);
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

describe('历史状态回填（P2-3）', () => {
  it('仅把可证明的暂停行改为 loop_paused；跳过行保持 failed；重复执行幂等', async () => {
    const { store, path } = makeStore();
    await store.aggregate(1); // 触发 init：建表
    await store.close();

    const db = await new Promise<Database>((resolve, reject) => {
      const opened = new Database(path, (err: Error | null) =>
        err ? reject(err) : resolve(opened)
      );
    });
    const insert = (
      id: string,
      stopReason: string,
      status: string,
      metadataJson: string | null
    ): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        db.run(
          `INSERT INTO ${LOOP_RUNS_TABLE}
             (id, loop_type, loop_key, session_id, role_id, status, stop_reason,
              trigger_kind, policy_version, retries, started_at, ended_at, metadata_json)
           VALUES (?, 'react', NULL, NULL, NULL, ?, ?, NULL, NULL, 0, 0, 0, ?)`,
          [id, status, stopReason, metadataJson],
          (err: Error | null) => (err ? reject(err) : resolve())
        );
      });

    await insert('env', 'loop_environment_blocked', 'loop_failed', null);
    await insert(
      'approval',
      'loop_blocked',
      'loop_failed',
      '{"terminationReason":"awaiting_approval"}'
    );
    await insert(
      'skipped',
      'loop_blocked',
      'loop_failed',
      '{"terminationReason":null}'
    );
    await insert('error', 'loop_error', 'loop_failed', null);

    expect(await backfillPausedStatus(db)).toBe(2);
    // 幂等：第二次命中 0 行
    expect(await backfillPausedStatus(db)).toBe(0);

    const rows = await new Promise<Array<{ id: string; status: string }>>(
      (resolve, reject) => {
        db.all(
          `SELECT id, status FROM ${LOOP_RUNS_TABLE} ORDER BY id`,
          (err: Error | null, result: Array<{ id: string; status: string }>) =>
            err ? reject(err) : resolve(result ?? [])
        );
      }
    );
    expect(rows).toEqual([
      { id: 'approval', status: 'loop_paused' },
      { id: 'env', status: 'loop_paused' },
      { id: 'error', status: 'loop_failed' },
      { id: 'skipped', status: 'loop_failed' },
    ]);
    await new Promise<void>((resolve) => db.close(() => resolve()));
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
    // P2：环境阻塞 = 暂停/需人，不再伪装成失败
    expect(statusForStopReason('loop_environment_blocked')).toBe('loop_paused');
    for (const reason of [
      'loop_max_turns',
      'loop_budget_exhausted',
      'loop_timeout',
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

  it('库内未知 stop_reason（DDL 无 CHECK）按未分类兜底，不抛错', () => {
    const legacy: LoopRunRow = {
      id: 'legacy-1',
      loopType: 'react',
      status: 'loop_failed',
      stopReason: 'legacy_reason' as LoopStopReason,
      startedAt: 0,
      endedAt: 0,
    };
    const summary = aggregateLoopRuns([legacy]);

    expect(summary[0]).toMatchObject({
      total: 1,
      failed: 1,
      unclassified: 1,
      incomplete: 0,
      resumable: 0,
    });
    expect(statusForStopReason('legacy_reason' as LoopStopReason)).toBe(
      'loop_failed'
    );
  });
});
