/**
 * P36-b · 启动期孤儿派工收尾（2026-11-02）
 *
 * 覆盖方案 §7「重启恢复」：
 * ① 上一进程遗留的 `running` 派工 ⇒ 启动收尾为 `ended` + `reportState='dropped'`；
 * ② 收尾后 ownership 读侧返回 `none`（消息被 `accept`，不会被永久排队）；
 * ③ 幂等（再收一次返回 0）；`pending` 行不受影响（它不构成"持有"）；
 * ④ `ended_at` 只在缺省时写入（不覆盖既有结束时刻）。
 *
 * 用临时 `LIRI_DATA_DIR` 建真库：这条判据依赖 SQL 语义（`WHERE state='running'`），
 * 内存假实现无法证明。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  closeOrphanRunningAssignments,
  closeTicketAssignmentStore,
  getTicketAssignment,
  listTicketAssignmentsBySession,
  upsertTicketAssignment,
} from '../../src/tasks/ticketAssignmentStore';
import {
  registerPendingAssignmentResumer,
  resetOrphanAssignmentSweepForTest,
  resetPendingAssignmentResumersForTest,
  sweepOrphanAssignments,
} from '../../src/tasks/ticketAssignmentRecovery';
import { resolveSessionOwner } from '../../src/chat/ownership/resolveSessionOwner';

const ROOT = mkdtempSync(join(tmpdir(), 'p36-orphans-'));
const PREVIOUS_DATA_DIR = process.env.LIRI_DATA_DIR;

beforeAll(() => {
  process.env.LIRI_DATA_DIR = ROOT;
  closeTicketAssignmentStore();
});

afterAll(async () => {
  closeTicketAssignmentStore();
  if (PREVIOUS_DATA_DIR === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = PREVIOUS_DATA_DIR;
  // Windows 上 sqlite 句柄释放是异步回调 ⇒ 等一拍再删（否则偶发 EBUSY）
  await new Promise((resolve) => setTimeout(resolve, 50));
  rmSync(ROOT, { recursive: true, force: true });
});

describe('P36-b: closeOrphanRunningAssignments', () => {
  it('running ⇒ ended/dropped，读侧随即 none；幂等且不动 pending', async () => {
    await upsertTicketAssignment({
      assignmentId: 'a-crashed',
      workItemId: 'w-1',
      executor: 'alwayson',
      state: 'running',
      sessionId: 's-crashed',
      startedAt: 1,
      updatedAt: 1,
    });
    await upsertTicketAssignment({
      assignmentId: 'a-pending',
      workItemId: 'w-2',
      executor: 'alwayson',
      state: 'pending',
      sessionId: 's-pending',
      startedAt: 1,
      updatedAt: 1,
    });

    // 崩溃前：读侧认为会话被自主持有
    const before = await resolveSessionOwner('s-crashed', (sid) =>
      listTicketAssignmentsBySession(sid)
    );
    expect(before.kind).toBe('autonomous');

    const closed = await closeOrphanRunningAssignments(1_000);
    expect(closed).toBe(1);

    const rows = await listTicketAssignmentsBySession('s-crashed');
    expect(rows[0]).toMatchObject({
      assignmentId: 'a-crashed',
      state: 'ended',
      reportState: 'dropped',
      endedAt: 1_000,
    });

    // 收尾后：消息可以 accept（不会永久排队）
    const after = await resolveSessionOwner('s-crashed', (sid) =>
      listTicketAssignmentsBySession(sid)
    );
    expect(after).toEqual({ kind: 'none' });

    // 幂等：再收一次 0 行
    expect(await closeOrphanRunningAssignments(2_000)).toBe(0);

    // pending 不构成持有 ⇒ 不收尾（也不被误改成 ended）
    const pending = await listTicketAssignmentsBySession('s-pending');
    expect(pending[0].state).toBe('pending');
    expect(pending[0].reportState).toBeUndefined();
  });

  it('已有 ended_at ⇒ 不覆盖（只补缺省）', async () => {
    await upsertTicketAssignment({
      assignmentId: 'a-legacy',
      workItemId: 'w-3',
      executor: 'alwayson',
      state: 'running',
      sessionId: 's-legacy',
      startedAt: 1,
      endedAt: 777,
      updatedAt: 1,
    });

    expect(await closeOrphanRunningAssignments(9_999)).toBe(1);
    const rows = await listTicketAssignmentsBySession('s-legacy');
    expect(rows[0]).toMatchObject({ state: 'ended', endedAt: 777 });
  });
});

describe('O1-2: sweepOrphanAssignments 一次性启动恢复', () => {
  it('收尾 running/pending；进程内二次调用不再触碰本进程新建的派工行', async () => {
    resetOrphanAssignmentSweepForTest();
    await upsertTicketAssignment({
      assignmentId: 'a-sweep-run',
      workItemId: 'w-sweep-1',
      executor: 'alwayson',
      state: 'running',
      sessionId: 's-sweep-run',
      startedAt: 10,
      updatedAt: 10,
    });
    await upsertTicketAssignment({
      assignmentId: 'a-sweep-pend',
      workItemId: 'w-sweep-2',
      executor: 'alwayson',
      state: 'pending',
      sessionId: 's-sweep-pend',
      startedAt: 10,
      updatedAt: 10,
    });

    // 本文件前序用例遗留的 pending（a-pending）也会被一并收尾 ⇒ 至少 2 行
    expect(await sweepOrphanAssignments()).toBeGreaterThanOrEqual(2);
    const runRows = await listTicketAssignmentsBySession('s-sweep-run');
    expect(runRows[0]).toMatchObject({
      state: 'ended',
      reportState: 'dropped',
    });
    const pendRows = await listTicketAssignmentsBySession('s-sweep-pend');
    expect(pendRows[0]).toMatchObject({
      state: 'ended',
      reportState: 'blocked',
    });

    // 本进程后续新建的 running 行：第二次 sweep 不得再误收尾（once-per-process）
    await upsertTicketAssignment({
      assignmentId: 'a-sweep-current',
      workItemId: 'w-sweep-3',
      executor: 'alwayson',
      state: 'running',
      sessionId: 's-sweep-current',
      startedAt: 20,
      updatedAt: 20,
    });
    expect(await sweepOrphanAssignments()).toBe(0);
    const currentRows = await listTicketAssignmentsBySession('s-sweep-current');
    expect(currentRows[0]!.state).toBe('running');
  });

  it('O1-2 通用恢复协议：注册恢复器接管 ⇒ pending 保留；无恢复器/抛错 ⇒ ended/blocked', async () => {
    resetOrphanAssignmentSweepForTest();
    resetPendingAssignmentResumersForTest();
    await upsertTicketAssignment({
      assignmentId: 'a-resume-ok',
      workItemId: 'w-resume-ok',
      executor: 'pdl',
      state: 'pending',
      sessionId: 's-resume-ok',
      startedAt: 100,
      updatedAt: 100,
    });
    await upsertTicketAssignment({
      assignmentId: 'a-resume-none',
      workItemId: 'w-resume-none',
      executor: 'unknown',
      state: 'pending',
      sessionId: 's-resume-none',
      startedAt: 100,
      updatedAt: 100,
    });
    await upsertTicketAssignment({
      assignmentId: 'a-resume-throw',
      workItemId: 'w-resume-throw',
      executor: 'boom',
      state: 'pending',
      sessionId: 's-resume-throw',
      startedAt: 100,
      updatedAt: 100,
    });
    const seen: string[] = [];
    registerPendingAssignmentResumer('pdl', (row) => {
      seen.push(row.assignmentId);
      return true;
    });
    registerPendingAssignmentResumer('boom', () => {
      throw new Error('resumer-failed');
    });

    await sweepOrphanAssignments();

    expect(seen).toEqual(['a-resume-ok']);
    const resumed = await getTicketAssignment('a-resume-ok');
    expect(resumed?.state).toBe('pending');
    expect(resumed?.reportState).toBeUndefined();

    const noResumer = await getTicketAssignment('a-resume-none');
    expect(noResumer).toMatchObject({
      state: 'ended',
      reportState: 'blocked',
    });
    expect(noResumer?.recoveryNote).toBeTruthy();

    const thrown = await getTicketAssignment('a-resume-throw');
    expect(thrown).toMatchObject({ state: 'ended', reportState: 'blocked' });
    expect(thrown?.recoveryNote).toBeTruthy();

    // 注销恢复器后，下一次 sweep 该 pending 行回落为取消
    resetOrphanAssignmentSweepForTest();
    resetPendingAssignmentResumersForTest();
    await sweepOrphanAssignments();
    expect(await getTicketAssignment('a-resume-ok')).toMatchObject({
      state: 'ended',
      reportState: 'blocked',
    });
  });
});
