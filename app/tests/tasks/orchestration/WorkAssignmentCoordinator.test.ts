// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * O1-2：WorkAssignmentCoordinator —— 唯一 active Assignment、幂等派工、
 * 人类优先槽位队列、workspace/重启恢复。
 *
 * 使用临时 LIRI_DATA_DIR 真 SQLite（claimActive 的串行化检查+写入依赖 SQL 事实源）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkAssignmentCoordinator } from '../../../src/tasks/orchestration/WorkAssignmentCoordinator';
import {
  closeTicketAssignmentStore,
  listTicketAssignments,
  updateTicketAssignment,
} from '../../../src/tasks/ticketAssignmentStore';

const roots: string[] = [];
const PREVIOUS_DATA_DIR = process.env.LIRI_DATA_DIR;

beforeAll(() => {
  closeTicketAssignmentStore();
});

beforeEach(() => {
  closeTicketAssignmentStore();
  const root = mkdtempSync(join(tmpdir(), 'o1-2-coordinator-'));
  roots.push(root);
  process.env.LIRI_DATA_DIR = root;
});

afterAll(async () => {
  closeTicketAssignmentStore();
  if (PREVIOUS_DATA_DIR === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = PREVIOUS_DATA_DIR;
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('O1-2 WorkAssignmentCoordinator', () => {
  it('并发/重复触发同一工作项 ⇒ 只启动一个 active Assignment', async () => {
    const coordinator = new WorkAssignmentCoordinator({ maxWorkers: 5 });
    const [a, b] = await Promise.all([
      coordinator.beginAssignment({
        workItemId: 'w-unique',
        executor: 'pdl',
        idempotencyKey: 'k-unique-1',
      }),
      coordinator.beginAssignment({
        workItemId: 'w-unique',
        executor: 'pdl',
        idempotencyKey: 'k-unique-2',
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([
      'duplicate_active',
      'started',
    ]);
    const rows = await listTicketAssignments('w-unique');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.state).toBe('running');
  });

  it('同 idempotencyKey 重复派工 ⇒ 返回既有 Assignment（不重复启动/不重复占槽）', async () => {
    const coordinator = new WorkAssignmentCoordinator({ maxWorkers: 5 });
    const first = await coordinator.beginAssignment({
      workItemId: 'w-idem',
      executor: 'pdl',
      idempotencyKey: 'same-key',
      projectId: 'proj-1',
      workspacePath: '/tmp/worktree-1',
    });
    expect(first.status).toBe('started');
    const second = await coordinator.beginAssignment({
      workItemId: 'w-idem',
      executor: 'pdl',
      idempotencyKey: 'same-key',
    });
    expect(second.status).toBe('existing');
    if (first.status === 'started' && second.status === 'existing') {
      expect(second.assignment.assignmentId).toBe(
        first.assignment.assignmentId
      );
    }
    expect(await listTicketAssignments('w-idem')).toHaveLength(1);
    expect(coordinator.slots.snapshot().activeTotal).toBe(1);
  });

  it('人类唤醒不被新任务堵住：额外槽立即执行；释放后 human 优先于先入队 normal', async () => {
    const coordinator = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    const n1 = await coordinator.beginAssignment({
      workItemId: 'w-n1',
      executor: 'pdl',
    });
    const h1 = await coordinator.beginAssignment({
      workItemId: 'w-h1',
      executor: 'manual',
      priority: 'human',
    });
    expect(n1.status).toBe('started');
    expect(h1.status).toBe('started');
    if (h1.status === 'started') {
      expect(h1.lease.humanReserve).toBe(true);
    }

    const n2 = await coordinator.beginAssignment({
      workItemId: 'w-n2',
      executor: 'pdl',
    });
    const h2 = await coordinator.beginAssignment({
      workItemId: 'w-h2',
      executor: 'manual',
      priority: 'human',
    });
    expect(n2.status).toBe('queued');
    expect(h2.status).toBe('queued');
    // 排队中的派工仍持久化（pending，不丢工作项）
    const queuedRows = await listTicketAssignments('w-n2');
    expect(queuedRows[0]!.state).toBe('pending');

    // 释放 n1：human（h2）优先于先入队的 normal（n2）被唤醒
    if (n1.status !== 'started') throw new Error('unreachable');
    const finished = await coordinator.finishAssignment(
      n1.assignment.assignmentId,
      { reportState: 'ready', reportText: 'done' }
    );
    expect(finished.assignment?.state).toBe('ended');
    expect(finished.promoted.map((p) => p.workItemId)).toEqual(['w-h2']);
    const h2Row = (await listTicketAssignments('w-h2'))[0]!;
    expect(h2Row.state).toBe('running');
    const n2Row = (await listTicketAssignments('w-n2'))[0]!;
    expect(n2Row.state).toBe('pending');

    // 再释放 h1 ⇒ 总容量允许 n2（1 human + 1 normal = max + 1）
    if (h1.status !== 'started') throw new Error('unreachable');
    const second = await coordinator.finishAssignment(
      h1.assignment.assignmentId,
      { reportState: 'ready' }
    );
    expect(second.promoted.map((p) => p.workItemId)).toEqual(['w-n2']);
    expect((await listTicketAssignments('w-n2'))[0]!.state).toBe('running');
  });

  it('重启恢复：running ⇒ ended/dropped；遗留 pending ⇒ ended/blocked；工作项可重试', async () => {
    const before = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    const running = await before.beginAssignment({
      workItemId: 'w-recover',
      executor: 'pdl',
      sessionId: 's-recover',
      projectId: 'proj-recover',
      workspacePath: '/tmp/wt-recover',
      origin: 'long_task',
    });
    expect(running.status).toBe('started');
    // 制造一个 pending 队列记录（占满槽后入队）
    const queued = await before.beginAssignment({
      workItemId: 'w-pending',
      executor: 'pdl',
      idempotencyKey: 'k-pending',
    });
    expect(queued.status).toBe('queued');

    // 模拟进程重启：新协调器 + 恢复
    closeTicketAssignmentStore();
    const after = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    const recovered = await after.recoverAfterRestart(10_000);
    expect(recovered.recovered).toHaveLength(1);
    const rec = recovered.recovered[0]!;
    expect(rec.workItemId).toBe('w-recover');
    expect(rec.state).toBe('ended');
    expect(rec.reportState).toBe('dropped');
    expect(rec.workspacePath).toBe('/tmp/wt-recover');
    expect(rec.recoveryNote).toContain('重启');
    expect(rec.recoveryNote).toContain('workspace');

    // 工作项不丢：running 收尾为 ended/dropped；遗留 pending 收尾为 ended/blocked
    // （否则陈旧 active 会永久阻塞同工作项重启后的新派工）
    const rows = await listTicketAssignments('w-recover');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.state).toBe('ended');
    expect(rows[0]!.recoveryNote).toContain('重启');
    expect(recovered.cancelledPending).toHaveLength(1);
    const pendingRows = await listTicketAssignments('w-pending');
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]!.state).toBe('ended');
    expect(pendingRows[0]!.reportState).toBe('blocked');
    expect(pendingRows[0]!.reportText).toContain('排队未执行');
    expect(pendingRows[0]!.recoveryNote).toContain('重启');

    // 重启后可对同一工作项重新派工（旧 active 已收尾，不重复占用槽位）
    const next = await after.beginAssignment({
      workItemId: 'w-recover',
      executor: 'pdl',
    });
    expect(next.status).toBe('started');
    expect(after.slots.snapshot().activeTotal).toBe(1);
    // 排队未执行的 pending 工作项同样可重新派工（不被陈旧 active 阻塞）
    const nextPending = await after.beginAssignment({
      workItemId: 'w-pending',
      executor: 'pdl',
    });
    expect(nextPending.status).toBe('queued');
  });

  it('O1-2 可注入 pending 恢复器：接管 ⇒ 行保持 pending 且不取消；未接管仍 blocked', async () => {
    const before = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    await before.beginAssignment({ workItemId: 'w-hold', executor: 'pdl' });
    await before.beginAssignment({ workItemId: 'w-resume-me', executor: 'pdl' });
    await before.beginAssignment({
      workItemId: 'w-cancel-me',
      executor: 'pdl',
    });
    expect(before.slots.snapshot().queuedNormal).toBe(2);

    closeTicketAssignmentStore();
    const after = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    const seen: string[] = [];
    const recovered = await after.recoverAfterRestart(20_000, {
      resumePending: (row) => {
        seen.push(row.workItemId);
        return row.workItemId === 'w-resume-me';
      },
    });
    expect(seen).toEqual(['w-resume-me', 'w-cancel-me']);
    expect(recovered.resumedPending.map((r) => r.workItemId)).toEqual([
      'w-resume-me',
    ]);
    expect(recovered.cancelledPending.map((r) => r.workItemId)).toEqual([
      'w-cancel-me',
    ]);
    expect((await listTicketAssignments('w-resume-me'))[0]!.state).toBe(
      'pending'
    );
    expect((await listTicketAssignments('w-cancel-me'))[0]).toMatchObject({
      state: 'ended',
      reportState: 'blocked',
    });
  });

  it('queueIfBusy=false：无槽 ⇒ denied 且行收尾 ended/blocked，不留下队列项/幽灵 running', async () => {
    const coordinator = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    const a = await coordinator.beginAssignment({
      workItemId: 'w-noslot-a',
      executor: 'pdl',
    });
    expect(a.status).toBe('started');
    const b = await coordinator.beginAssignment({
      workItemId: 'w-noslot-b',
      executor: 'pdl',
      queueIfBusy: false,
    });
    expect(b.status).toBe('denied');
    if (b.status !== 'denied') throw new Error('unreachable');
    expect(b.reason).toBe('no_slot');
    expect(b.assignment.state).toBe('ended');
    expect(coordinator.slots.snapshot().queuedNormal).toBe(0);
    if (a.status !== 'started') throw new Error('unreachable');
    const finishedA = await coordinator.finishAssignment(
      a.assignment.assignmentId,
      { reportState: 'ready' }
    );
    expect(finishedA.promoted).toEqual([]);
    expect((await listTicketAssignments('w-noslot-b'))[0]!.state).toBe('ended');
    expect(coordinator.slots.snapshot().activeTotal).toBe(0);
  });

  it('启动 sweep 提前把行置 ended 后：finish 仍释放租约；DB 已 ended 的排队项不被 promote', async () => {
    const coordinator = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    const a = await coordinator.beginAssignment({
      workItemId: 'w-swept-a',
      executor: 'pdl',
    });
    const b = await coordinator.beginAssignment({
      workItemId: 'w-swept-b',
      executor: 'pdl',
    });
    expect(a.status).toBe('started');
    expect(b.status).toBe('queued');
    if (a.status !== 'started' || b.status !== 'queued') {
      throw new Error('unreachable');
    }
    // 模拟启动 sweep 把 DB 行直接置 ended（内存租约/队列仍在）
    await updateTicketAssignment(a.assignment.assignmentId, {
      state: 'ended',
      reportState: 'dropped',
    });
    await updateTicketAssignment(b.assignment.assignmentId, {
      state: 'ended',
      reportState: 'blocked',
    });
    const finishedA = await coordinator.finishAssignment(
      a.assignment.assignmentId,
      { reportState: 'ready' }
    );
    expect(finishedA.promoted).toEqual([]);
    expect(coordinator.slots.snapshot().activeTotal).toBe(0);
    expect((await listTicketAssignments('w-swept-b'))[0]!.state).toBe('ended');
  });

  it('finish 排队中（pending）派工：取消队列项，不复活为 running、不泄漏槽位', async () => {
    const coordinator = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    const a = await coordinator.beginAssignment({
      workItemId: 'w-a-pending-test',
      executor: 'pdl',
    });
    const b = await coordinator.beginAssignment({
      workItemId: 'w-b-pending-test',
      executor: 'pdl',
    });
    expect(a.status).toBe('started');
    expect(b.status).toBe('queued');
    if (b.status !== 'queued') throw new Error('unreachable');

    // 排队中的 B 在尚未获得槽位时就被结束
    const endedB = await coordinator.finishAssignment(
      b.assignment.assignmentId,
      { reportState: 'ready', reportText: 'cancelled before start' }
    );
    expect(endedB.assignment?.state).toBe('ended');
    expect((await listTicketAssignments('w-b-pending-test'))[0]!.state).toBe(
      'ended'
    );

    // 释放 A 后不得把已结束的 B 复活/占用槽位
    if (a.status !== 'started') throw new Error('unreachable');
    const finishedA = await coordinator.finishAssignment(
      a.assignment.assignmentId,
      { reportState: 'ready' }
    );
    expect(finishedA.promoted).toEqual([]);
    expect((await listTicketAssignments('w-b-pending-test'))[0]!.state).toBe(
      'ended'
    );
    expect(coordinator.slots.snapshot().activeTotal).toBe(0);
  });

  it('finish 幂等：重复结束不重复释放/不重复唤醒', async () => {
    const coordinator = new WorkAssignmentCoordinator({ maxWorkers: 1 });
    const a = await coordinator.beginAssignment({
      workItemId: 'w-a',
      executor: 'pdl',
    });
    const b = await coordinator.beginAssignment({
      workItemId: 'w-b',
      executor: 'pdl',
    });
    expect(a.status).toBe('started');
    expect(b.status).toBe('queued');
    if (a.status !== 'started') throw new Error('unreachable');
    const first = await coordinator.finishAssignment(a.assignment.assignmentId);
    expect(first.promoted.map((p) => p.workItemId)).toEqual(['w-b']);
    expect(coordinator.slots.snapshot().activeTotal).toBe(1);

    const again = await coordinator.finishAssignment(a.assignment.assignmentId);
    expect(again.promoted).toEqual([]);
    expect(coordinator.slots.snapshot().activeTotal).toBe(1);
  });
});
