// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * O1-3：编排持久效果队列补齐（EC-5 C5）
 *
 * 覆盖：
 *  1. `enqueueIdempotent`：重复 key 不重排/不重置载荷/不重复启动；
 *  2. 崩溃/重启恢复：`attempting` 经陈旧窗口被重领（restored=true），launch/notice 载荷完整；
 *  3. 终态 retention/TTL（settled 7d / failed 30d），pending/attempting 不清理；
 *  4. 失败 3 次进入健康问题面（listProblems / getEffectProblems）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EffectQueue,
  EFFECT_CLAIM_STALE_MS,
  EFFECT_FAILURES_BEFORE_ERROR,
  EFFECT_STATUS_FAILED,
  EFFECT_STATUS_PENDING,
  EFFECT_STATUS_SETTLED,
  getEffectProblems,
  pruneEffectQueue,
  setEffectCountsQueueForTest,
} from '../../../src/tasks/effects';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-01T10:00:00Z');

let dir: string;
let dbPath: string;
let queue: EffectQueue | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'o1-3-effects-'));
  dbPath = join(dir, 'effects.db');
  queue = new EffectQueue(dbPath);
  setEffectCountsQueueForTest(queue);
});

afterEach(() => {
  setEffectCountsQueueForTest(null);
  queue?.close();
  queue = null;
  rmSync(dir, { recursive: true, force: true });
});

describe('O1-3 EffectQueue：幂等 key / 崩溃恢复 / retention / 健康问题', () => {
  it('enqueueIdempotent：重复 key 不重排不重置；已 settled 也不重新入队', async () => {
    const q = queue!;
    const first = await q.enqueueIdempotent(
      'launch',
      'sess-1|turn-1',
      { target: 'pdl' },
      { now: NOW }
    );
    expect(first).toEqual({
      generation: 1,
      created: true,
      status: EFFECT_STATUS_PENDING,
    });

    // 重复 key（未派发）⇒ 返回既有，不创建新代次
    const dup = await q.enqueueIdempotent(
      'launch',
      'sess-1|turn-1',
      { target: 'other' },
      { now: NOW + 1000 }
    );
    expect(dup.created).toBe(false);
    expect(dup.generation).toBe(1);
    const entry = await q.get('launch', 'sess-1|turn-1');
    expect(entry?.payload).toEqual({ target: 'pdl' });
    expect(entry?.generation).toBe(1);

    // 派发成功后再来重复 key ⇒ 仍不重新入队（不重复启动）
    const claim = await q.claimOne('launch', 'sess-1|turn-1', NOW);
    expect(claim.claimed).toBe(true);
    await q.settle('launch', 'sess-1|turn-1', 1, { kind: 'done' }, NOW);
    const afterDone = await q.enqueueIdempotent(
      'launch',
      'sess-1|turn-1',
      { target: 'pdl' },
      { now: NOW + 5000 }
    );
    expect(afterDone).toEqual({
      generation: 1,
      created: false,
      status: EFFECT_STATUS_SETTLED,
    });
    expect(await q.get('launch', 'sess-1|turn-1')).toMatchObject({
      status: EFFECT_STATUS_SETTLED,
      generation: 1,
    });
  });

  it('崩溃/重启恢复：attempting 超陈旧窗口后可重领（restored=true），载荷完整', async () => {
    const q1 = new EffectQueue(dbPath);
    await q1.enqueueIdempotent(
      'notice',
      'approval|sess-1|inbox-9',
      { sessionId: 'sess-1', inboxId: 'inbox-9' },
      { now: NOW }
    );
    const first = await q1.claimOne('notice', 'approval|sess-1|inbox-9', NOW);
    expect(first.claimed).toBe(true);
    expect(first.restored).toBe(false);
    // 模拟进程在 await 派发中崩溃（未 settle）
    q1.close();

    const q2 = new EffectQueue(dbPath);
    try {
      // 未超陈旧窗口 ⇒ 不可领
      expect(
        await q2.listDueCandidates(NOW + EFFECT_CLAIM_STALE_MS - 1, 10)
      ).toEqual([]);
      const due = await q2.listDueCandidates(
        NOW + EFFECT_CLAIM_STALE_MS + 1,
        10
      );
      expect(due.map((e) => e.key)).toEqual(['approval|sess-1|inbox-9']);

      const reclaimed = await q2.claimOne(
        'notice',
        'approval|sess-1|inbox-9',
        NOW + EFFECT_CLAIM_STALE_MS + 1
      );
      expect(reclaimed.claimed).toBe(true);
      expect(reclaimed.restored).toBe(true);
      expect(reclaimed.payload).toEqual({
        sessionId: 'sess-1',
        inboxId: 'inbox-9',
      });
      await q2.settle(
        'notice',
        'approval|sess-1|inbox-9',
        reclaimed.generation!,
        { kind: 'done' },
        NOW + EFFECT_CLAIM_STALE_MS + 2
      );
      expect(
        (await q2.get('notice', 'approval|sess-1|inbox-9'))?.status
      ).toBe(EFFECT_STATUS_SETTLED);
    } finally {
      q2.close();
    }
  });

  it('retention/TTL：settled 7d / failed 30d 过期清理；pending 不清理', async () => {
    const q = queue!;

    // old settled（8 天前）
    await q.enqueue('delivery', 'old-settled', {}, { now: NOW - 8 * DAY });
    await q.claimOne('delivery', 'old-settled', NOW - 8 * DAY);
    await q.settle(
      'delivery',
      'old-settled',
      1,
      { kind: 'done' },
      NOW - 8 * DAY
    );

    // recent settled（1 小时前）
    await q.enqueue('delivery', 'new-settled', {}, { now: NOW - HOUR });
    await q.claimOne('delivery', 'new-settled', NOW - HOUR);
    await q.settle('delivery', 'new-settled', 1, { kind: 'done' }, NOW - HOUR);

    // old failed（31 天前，3 次失败后置 failed）
    let t = NOW - 31 * DAY;
    await q.enqueue('launch', 'old-failed', {}, { now: t });
    for (let i = 0; i < EFFECT_FAILURES_BEFORE_ERROR; i++) {
      const claim = await q.claimOne('launch', 'old-failed', t);
      expect(claim.claimed).toBe(true);
      await q.settle(
        'launch',
        'old-failed',
        claim.generation!,
        { kind: 'failed', error: `err-${i + 1}` },
        t
      );
      const entry = await q.get('launch', 'old-failed');
      if (entry?.dueAt && i + 1 < EFFECT_FAILURES_BEFORE_ERROR) {
        t = entry.dueAt;
      }
    }
    expect((await q.get('launch', 'old-failed'))?.status).toBe(
      EFFECT_STATUS_FAILED
    );

    // pending（31 天前创建但未到期）→ 不得被清理
    await q.enqueue(
      'notice',
      'old-pending',
      {},
      { now: NOW - 31 * DAY, dueAt: NOW + HOUR }
    );

    const pruned = await q.prune(NOW);
    expect(pruned.settled).toBe(1);
    expect(pruned.failed).toBe(1);
    expect(await q.get('delivery', 'old-settled')).toBeUndefined();
    expect(await q.get('launch', 'old-failed')).toBeUndefined();
    expect((await q.get('delivery', 'new-settled'))?.status).toBe(
      EFFECT_STATUS_SETTLED
    );
    expect((await q.get('notice', 'old-pending'))?.status).toBe(
      EFFECT_STATUS_PENDING
    );

    // 健康问题面（通过 effectCounts 单例包装）同样可读
    const problems = await getEffectProblems();
    expect(problems).toEqual([]);
    const prunedAgain = await pruneEffectQueue(NOW + DAY);
    expect(prunedAgain).toEqual({ settled: 0, failed: 0 });
  });

  it('失败 3 次进入健康问题面（listProblems / getEffectProblems）', async () => {
    const q = queue!;
    await q.enqueue('notice', 'problem-key', {}, { now: NOW });
    let t = NOW;
    for (let i = 0; i < EFFECT_FAILURES_BEFORE_ERROR - 1; i++) {
      const claim = await q.claimOne('notice', 'problem-key', t);
      expect(claim.claimed).toBe(true);
      await q.settle(
        'notice',
        'problem-key',
        claim.generation!,
        { kind: 'failed', error: `fail-${i + 1}` },
        t
      );
      expect(await q.listProblems()).toEqual([]);
      t = (await q.get('notice', 'problem-key'))!.dueAt;
    }

    const lastClaim = await q.claimOne('notice', 'problem-key', t);
    expect(lastClaim.claimed).toBe(true);
    await q.settle(
      'notice',
      'problem-key',
      lastClaim.generation!,
      { kind: 'failed', error: 'fail-final' },
      t
    );
    expect((await q.get('notice', 'problem-key'))?.status).toBe(
      EFFECT_STATUS_FAILED
    );
    const problems = await getEffectProblems();
    expect(problems).toHaveLength(1);
    expect(problems![0]).toMatchObject({
      kind: 'notice',
      key: 'problem-key',
      attempts: EFFECT_FAILURES_BEFORE_ERROR,
      lastError: 'fail-final',
    });
  });
});
