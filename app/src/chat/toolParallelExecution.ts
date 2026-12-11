// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 工具并行执行：**分组判据** + **有界并发池**（S5，2026-12-12）
 *
 * 来源：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §3 S5。
 *
 * 本模块只回答两个问题，判定点各一处：
 *  1. 一次调用属于 `exclusive`（独占，必须串行）还是 `parallel`（可并发）—— `resolveToolExecutionGroup`；
 *  2. 并发批次最多同时跑几个 —— `runToolCallsWithLimit` + `MAX_PARALLEL_TOOL_CALLS`。
 *
 * **为什么不在此维护"哪些工具可并发"的名单**：并发能力是工具自己的能力，事实来源是
 * 工具类内的 `isConcurrencySafe(input)`（`lint:tool-schema` 已覆盖全部注册工具的能力声明）。
 * 名单式实现（历史上有两份：`packages/tool` 的 `READ_ONLY_TOOLS`、`packages/query` 的
 * `PARALLEL_SAFE_TOOLS`）会随新增工具静默失效 —— 新增工具要改循环分支，正是 S5 要消除的形态。
 */

/** 工具执行分组：`exclusive` 独占（串行） / `parallel` 可并发 */
export type ToolExecutionGroup = 'exclusive' | 'parallel';

/**
 * 并发批次上限（S5 连接池）。
 *
 * **为什么有上限**：原实现是 `Promise.all(items.map(run))` 无上界 —— 模型一次下发 20 个
 * 只读调用时会瞬时拉起 20 个工具（文件句柄 / 子进程 / 网络连接同时膨胀）。上限让批次
 * **按调用顺序排队**，超出部分等前面的完成再启动。
 *
 * **取值 8**：与 `packages/query` 既有的 `MAX_PARALLEL_WORKERS` 同值，且实际读类批次
 * 通常 ≤8 ⇒ 常规轮次行为与改动前逐字一致（零回归），只有超大批次才会排队。
 */
export const MAX_PARALLEL_TOOL_CALLS = 8;

/**
 * 一次工具调用归属哪个执行分组（**单一判据**）。
 *
 * 默认 `exclusive`（独占），只按工具自声明的 `isConcurrencySafe` 放开为 `parallel`：
 * 未注册工具 / 未声明能力的工具一律独占（fail-closed）—— 与 S5 风险项
 * 「默认 exclusive、按白名单放开」一致。
 *
 * @param tool 工具注册表元数据（`ToolLoopContext.toolRegistry.getTool()` 的返回结构）
 * @param input 本次调用的参数（并发安全可按参数变化，如 `web_fetch` 的 `saveToFile`）
 */
export function resolveToolExecutionGroup(
  tool:
    | {
        isConcurrencySafe?: (input?: Record<string, unknown>) => boolean;
      }
    | undefined,
  input: Record<string, unknown>
): ToolExecutionGroup {
  return tool?.isConcurrencySafe?.(input) === true ? 'parallel' : 'exclusive';
}

/**
 * 有界并发执行（连接池）：最多 `limit` 个任务同时在飞，**结果按输入顺序返回**。
 *
 * 与 `Promise.all(items.map(run))` 的差别只有并发度：任务、顺序、异常传播语义一致
 * （任一任务 reject ⇒ 本函数 reject，其余任务照常跑完，与 `Promise.all` 相同）。
 * `limit <= 1` 等价于逐个串行；空输入返回空数组。
 */
export async function runToolCallsWithLimit<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  limit: number = MAX_PARALLEL_TOOL_CALLS
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;

  const workerCount = Math.max(
    1,
    Math.min(Math.floor(limit) || 1, items.length)
  );
  // 游标自增是同步的（无 await 间隙）⇒ 两个 worker 不会取到同一项
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await run(items[index]);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
