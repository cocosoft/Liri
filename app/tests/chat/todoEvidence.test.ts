// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * D3（2026-12-07）：todo 逐项执行证据标注。
 *
 * 判据：某项**首次**转为 `completed` 时，若自上次 todo 快照以来已有成功完成的
 * 工具调用 ⇒ `verified=true`；否则 `verified=false`（UI「待验证」）。
 * 证据粒度 = 两次快照之间的工具窗口，不是"哪个工具做了哪一项"。
 */
import { describe, it, expect } from 'bun:test';
import { ToolTurnBudget } from '../../src/chat/toolTurnBudget.js';
import type { ToolLoopContext } from '../../src/chat/ToolLoopRunner.js';
import type { TodoBlockData } from '@openliri/service/runtime/api/todo-types';

function makeDeps(loopState: {
  pendingTodos: TodoBlockData[];
  toolTurnCount: number;
  totalCompletedToolCount: number;
  completedToolCallIds?: string[];
}): ToolTurnBudget {
  const ctx = {
    session: { id: 'sess-todo-evidence', metadata: {} },
  } as unknown as ToolLoopContext;
  return new ToolTurnBudget({
    getLoopState: () => ({
      ...loopState,
      completedToolNames: [],
      completedToolCallIds: loopState.completedToolCallIds ?? [],
    }),
    getCtx: () => ctx,
    getBaseMaxToolTurns: () => 6,
  });
}

function snapshot(
  tasks: Array<{
    id: string;
    status: 'pending' | 'in_progress' | 'completed';
    evidenceToolCallIds?: string[];
  }>
): TodoBlockData {
  return {
    title: '计划',
    phase: 'executing',
    createdAt: 1,
    tasks: tasks.map((t) => ({ ...t, name: t.id, dependsOn: [] })),
  };
}

describe('D3：todo 逐项执行证据', () => {
  it('首次快照即标 completed（本次 todo_write 之外无工具）⇒ verified=false', () => {
    const loopState = {
      pendingTodos: [] as TodoBlockData[],
      toolTurnCount: 0,
      totalCompletedToolCount: 1, // 仅本次 todo_write 自身
    };
    const budget = makeDeps(loopState);
    const snap = snapshot([
      { id: 'a', status: 'completed' },
      { id: 'b', status: 'in_progress' },
    ]);

    budget._recordPendingTodo(snap);

    expect(snap.tasks[0].verified).toBe(false);
    expect(snap.tasks[1].verified).toBeUndefined();
  });

  it('快照之间已有工具完成 ⇒ 新完成项 verified=true，且首次结论跨快照保留', () => {
    const loopState = {
      pendingTodos: [] as TodoBlockData[],
      toolTurnCount: 0,
      totalCompletedToolCount: 1,
    };
    const budget = makeDeps(loopState);
    const snap1 = snapshot([{ id: 'a', status: 'completed' }]);
    budget._recordPendingTodo(snap1);
    expect(snap1.tasks[0].verified).toBe(false);

    // 又完成了 2 个工具（如 file_read / file_write），随后 todo_write 快照
    loopState.totalCompletedToolCount = 3;
    const snap2 = snapshot([
      { id: 'a', status: 'completed' },
      { id: 'b', status: 'completed' },
    ]);
    budget._recordPendingTodo(snap2);

    expect(snap2.tasks[0].verified).toBe(false); // 首次结论保留
    expect(snap2.tasks[1].verified).toBe(true); // 新完成项有执行证据
  });

  it('两次快照之间没有新工具 ⇒ 新完成项 verified=false（纯模型自报）', () => {
    const loopState = {
      pendingTodos: [] as TodoBlockData[],
      toolTurnCount: 0,
      totalCompletedToolCount: 3,
    };
    const budget = makeDeps(loopState);
    budget._recordPendingTodo(snapshot([{ id: 'a', status: 'in_progress' }]));

    const snap = snapshot([
      { id: 'a', status: 'completed' },
      { id: 'b', status: 'completed' },
    ]);
    budget._recordPendingTodo(snap);

    expect(snap.tasks[0].verified).toBe(false);
    expect(snap.tasks[1].verified).toBe(false);
  });

  it('精确证据：引用的工具调用 id 已成功完成 ⇒ verified=true（即使窗口无增量）', () => {
    const loopState = {
      pendingTodos: [] as TodoBlockData[],
      toolTurnCount: 0,
      totalCompletedToolCount: 1,
      completedToolCallIds: ['c1'],
    };
    const budget = makeDeps(loopState);
    const snap = snapshot([
      { id: 'a', status: 'completed', evidenceToolCallIds: ['c1'] },
    ]);

    budget._recordPendingTodo(snap);

    expect(snap.tasks[0].verified).toBe(true);
  });

  it('精确证据：引用未完成的 id ⇒ verified=false，且不回退窗口猜测', () => {
    const loopState = {
      pendingTodos: [] as TodoBlockData[],
      toolTurnCount: 0,
      totalCompletedToolCount: 3, // 窗口内有工具（若回退会被判 true）
      completedToolCallIds: ['c1', 'c2'],
    };
    const budget = makeDeps(loopState);
    const snap = snapshot([
      { id: 'a', status: 'completed', evidenceToolCallIds: ['c9'] },
    ]);

    budget._recordPendingTodo(snap);

    expect(snap.tasks[0].verified).toBe(false);
  });

  // 2026-12-07 回归：原实现把 total 先减 1 再与 evidenceToolCount 比较，
  // 连续两次 todo_write（中间无任何工具）会算出 delta=1 ⇒ 自报完成被误判为有证据。
  it('连续两次 todo_write 之间无任何工具 ⇒ 不构成执行证据', () => {
    const loopState = {
      pendingTodos: [] as TodoBlockData[],
      toolTurnCount: 0,
      totalCompletedToolCount: 1, // 第 1 次 todo_write 自身
    };
    const budget = makeDeps(loopState);
    budget._recordPendingTodo(snapshot([{ id: 'a', status: 'pending' }]));

    loopState.totalCompletedToolCount = 2; // 第 2 次 todo_write 自身
    const snap = snapshot([{ id: 'a', status: 'completed' }]);
    budget._recordPendingTodo(snap);

    expect(snap.tasks[0].verified).toBe(false);
  });

  it('已完成项补证可单向升级：首次 false，后续带合法 cited ⇒ true', () => {
    const loopState = {
      pendingTodos: [] as TodoBlockData[],
      toolTurnCount: 0,
      totalCompletedToolCount: 1,
      completedToolCallIds: [] as string[],
    };
    const budget = makeDeps(loopState);
    const first = snapshot([{ id: 'a', status: 'completed' }]);
    budget._recordPendingTodo(first);
    expect(first.tasks[0].verified).toBe(false);

    loopState.totalCompletedToolCount = 2;
    loopState.completedToolCallIds.push('c1');
    const second = snapshot([
      { id: 'a', status: 'completed', evidenceToolCallIds: ['c1'] },
    ]);
    budget._recordPendingTodo(second);

    expect(second.tasks[0].verified).toBe(true);
  });

  it('resetRunState 清空证据字段：复用实例不继承上一任务的验证结论', () => {
    const loopState = {
      pendingTodos: [] as TodoBlockData[],
      toolTurnCount: 0,
      totalCompletedToolCount: 2, // 1 个真实工具 + 本次 todo_write
    };
    const budget = makeDeps(loopState);
    const firstRun = snapshot([{ id: 'a', status: 'completed' }]);
    budget._recordPendingTodo(firstRun);
    expect(firstRun.tasks[0].verified).toBe(true);

    budget.resetRunState();
    loopState.totalCompletedToolCount = 1; // 新 run 仅本次 todo_write 自身
    const secondRun = snapshot([{ id: 'a', status: 'completed' }]);
    budget._recordPendingTodo(secondRun);

    expect(secondRun.tasks[0].verified).toBe(false);
  });
});
