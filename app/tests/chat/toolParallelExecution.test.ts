/**
 * S5（2026-12-12）：工具执行「分组判据 + 有界并发池」
 *
 * 来源：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §3 S5
 *（问题：串行执行 + 多处特例、无 exclusive/parallel 分组；做法：分组 + 连接池上限）。
 *
 * 不变量：
 *  1. 分组只有一个判据：工具自声明的 `isConcurrencySafe(input)`；未声明 ⇒ **exclusive**
 *    （默认独占、按声明放开，fail-closed）；
 *  2. 并发批次同时最多 `limit` 个在飞，且**结果按输入顺序**返回（落盘/事件顺序与串行一致）；
 *  3. `limit <= 1` 等价串行；异常传播语义与 `Promise.all` 一致（任一 reject ⇒ reject）。
 */
import { describe, expect, it } from 'bun:test';

import {
  MAX_PARALLEL_TOOL_CALLS,
  resolveToolExecutionGroup,
  runToolCallsWithLimit,
} from '../../src/chat/toolParallelExecution.js';

describe('分组判据：默认 exclusive，按工具自声明放开', () => {
  it('isConcurrencySafe 返回 true ⇒ parallel', () => {
    expect(
      resolveToolExecutionGroup(
        { isConcurrencySafe: () => true },
        { file_path: 'a.ts' }
      )
    ).toBe('parallel');
  });

  it('isConcurrencySafe 返回 false ⇒ exclusive', () => {
    expect(
      resolveToolExecutionGroup({ isConcurrencySafe: () => false }, {})
    ).toBe('exclusive');
  });

  it('工具未注册 / 未声明能力 ⇒ exclusive（fail-closed）', () => {
    expect(resolveToolExecutionGroup(undefined, {})).toBe('exclusive');
    expect(resolveToolExecutionGroup({}, {})).toBe('exclusive');
  });

  it('判据按参数求值（同一工具可随参数独占）', () => {
    const tool = {
      isConcurrencySafe: (input?: Record<string, unknown>) =>
        input?.saveToFile !== true,
    };
    expect(resolveToolExecutionGroup(tool, { saveToFile: false })).toBe(
      'parallel'
    );
    expect(resolveToolExecutionGroup(tool, { saveToFile: true })).toBe(
      'exclusive'
    );
  });
});

describe('有界并发池：上限生效且结果保持输入顺序', () => {
  it('同时在飞数量不超过 limit', async () => {
    const items = [0, 1, 2, 3, 4, 5];
    let inFlight = 0;
    let peak = 0;

    const results = await runToolCallsWithLimit(
      items,
      async (item) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        // 让出事件循环，确保多个 worker 有机会同时进入临界区
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return item * 10;
      },
      2
    );

    expect(peak).toBe(2);
    expect(results).toEqual([0, 10, 20, 30, 40, 50]);
  });

  it('limit = 1 等价串行（峰值 1，顺序不变）', async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await runToolCallsWithLimit(
      ['a', 'b', 'c'],
      async (item) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return item.toUpperCase();
      },
      1
    );

    expect(peak).toBe(1);
    expect(results).toEqual(['A', 'B', 'C']);
  });

  it('慢任务不阻塞其后任务的结果归位（结果按索引而非完成顺序）', async () => {
    const results = await runToolCallsWithLimit(
      [30, 1, 20, 0],
      async (delay) => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return delay;
      },
      4
    );
    expect(results).toEqual([30, 1, 20, 0]);
  });

  it('空输入 ⇒ 空结果（不拉起 worker）', async () => {
    let calls = 0;
    const results = await runToolCallsWithLimit(
      [],
      async () => {
        calls++;
        return null;
      },
      4
    );
    expect(results).toEqual([]);
    expect(calls).toBe(0);
  });

  it('任一项 reject ⇒ 整体 reject（与 Promise.all 同语义）', async () => {
    await expect(
      runToolCallsWithLimit(
        [1, 2, 3],
        async (item) => {
          if (item === 2) throw new Error('boom');
          return item;
        },
        2
      )
    ).rejects.toThrow('boom');
  });

  it('默认上限与连接池常量一致（读类常规批次 ≤8 ⇒ 行为不变）', async () => {
    expect(MAX_PARALLEL_TOOL_CALLS).toBe(8);

    let inFlight = 0;
    let peak = 0;
    await runToolCallsWithLimit(
      Array.from({ length: MAX_PARALLEL_TOOL_CALLS + 4 }, (_, i) => i),
      async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return null;
      }
    );
    expect(peak).toBe(MAX_PARALLEL_TOOL_CALLS);
  });
});
