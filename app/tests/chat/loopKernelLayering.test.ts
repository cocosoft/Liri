/**
 * 循环内核分层棘轮（S3，2026-12-11）
 *
 * 来源：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §3 S3 ——
 * 「循环内核收敛为 **turn / step** 两层」。
 *
 * 为什么扫源码而不是普通单测：本读数防的是**结构回归**（有人再写一个结构循环，
 * 或把已收敛的纯转发循环写回来），不是某条分支的行为；与
 * `tests/chat/loopPersistFunnel.test.ts` / `tests/chat/loopSuspensionPrimitive.test.ts` 同一手法。
 *
 * **可达口径**（原文「while 降到 2 个」按实测订正，见方案 S3 段；P3 后按"层"计）：
 *   - 结构循环所属 **层** = **1**（step）：L3 P3（2026-12-12）把「尝试/重试循环」从 turn 边界
 *     下移进 step 原语（`attempt/stepAttempt.ts`）⇒ 结构循环只剩 step 层持有：尝试/重试
 *     （`stepAttempt` 的 `while (true)`）+ 轮次骨架（`ReActLoop.run` 的 `while (true)`）；
 *     turn 边界（`streamMessageAttempts.ts`）**零手写循环**，只 `yield*` 委托 step 原语；
 *   - 其余 `while` 必须是**领域小循环**，逐条登记在下方名单里并说明为什么不可合并
 *     （心跳竞速 / chunk 处理 / 带副作用的逐事件转发）。
 *
 * 判据：
 *   1. `ReActLoop.run()` 内 `while (true)` = 1（rounds，step 层），且两处 generator 消费走 `yield*` 委托；
 *   2. turn 边界**零手写循环**：S4 外移后 `streamMessageFlow.ts` = 0；L3 P3 下移后
 *      `streamMessageAttempts.ts` 也为 0（只剩 `yield*` 委托 + 结果整形）；
 *      尝试/重试循环全仓唯一 1 个，在 `chat/attempt/stepAttempt.ts`（step 原语；同文件的
 *      `while (!result.done)` 是 chunk 泵，属领域小循环，与 `streamingLlm` 的泵同口径）；
 *   3. `streamingLlm.ts` 内 `while (` = 1（chunk 处理）；
 *   4. 等待原语集中在 `chunkIdleWait.ts`（首块 / chunk 间两个），该文件不含手写 `while (`；
 *      两个等待原语用 `for (;;)` 实现，**已登记**（2026-12-12 自检补口：只数 `while (` 会漏）；
 *   5. 领域小循环三处（toolLoop 心跳 / orchestrator 心跳 / interaction 心跳）各 1 个 —— 不可合并；
 *   6. S5（2026-12-12）：工具并发池 `toolParallelExecution.ts` 的 worker 取项循环 1 个 —— 不产生轮次，只登记。
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const APP_SRC = join(import.meta.dir, '../../src');
const PACKAGE_SRC = join(import.meta.dir, '../../../packages/query/src');

/** 去掉整行注释（注释里解释"为什么不再用 while"是允许的） */
function codeLines(path: string): string[] {
  return readFileSync(path, 'utf-8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((text) => !text.startsWith('//') && !text.startsWith('*'));
}

function count(lines: string[], needle: string): number {
  return lines.filter((text) => text.includes(needle)).length;
}

const reactLoop = codeLines(join(PACKAGE_SRC, 'query/ReActLoop.ts'));
const streamFlow = codeLines(
  join(APP_SRC, 'chat/orchestrator/streamMessageFlow.ts')
);
const streamAttempts = codeLines(
  join(APP_SRC, 'chat/orchestrator/streamMessageAttempts.ts')
);
// L3 P3（2026-12-12）：尝试/重试循环下移进 step 原语（turn 边界不再持有它）
const stepAttempt = codeLines(join(APP_SRC, 'chat/attempt/stepAttempt.ts'));
// S4 片 A（2026-12-12）：chunk 泵的逐帧处理外移 ⇒ 泵内**不得**再长出结构循环
const chunkPump = codeLines(
  join(APP_SRC, 'chat/orchestrator/streamMessageChunkPump.ts')
);
const streamingLlm = codeLines(join(APP_SRC, 'chat/streamingLlm.ts'));
const chunkIdleWait = codeLines(
  join(APP_SRC, 'chat/orchestrator/chunkIdleWait.ts')
);

describe('循环内核分层（S3 棘轮）', () => {
  it('step 循环唯一：ReActLoop.run 内只允许 1 个 while (true)', () => {
    expect(count(reactLoop, 'while (true)')).toBe(1);
  });

  it('ReActLoop 不再手写转发循环（reason / act 一律 yield* 委托）', () => {
    // 仅剩 `runCollect` 的"抽干并取 return 值"（非生成器，无法委托）
    expect(count(reactLoop, 'while (!')).toBe(1);
    expect(count(reactLoop, 'yield* this.reason(')).toBe(1);
    expect(count(reactLoop, 'yield* actIter')).toBe(1);
  });

  it('turn 边界零手写循环：尝试循环下移 step 原语，flow 只委托', () => {
    // S4（2026-12-11）：turn 边界的尝试/重试循环整段外移 ⇒ flow 自身零手写循环
    expect(count(streamFlow, 'while (')).toBe(0);
    // L3 P3（2026-12-12）：「这次尝试怎么重试」归 step 原语 ⇒ 此处也不再有循环
    expect(count(streamAttempts, 'while (')).toBe(0);
    expect(count(streamAttempts, 'yield* runStepAttempt(')).toBe(1);
    // S4 片 A（2026-12-12）：泵体逐帧处理外移后仍不拥有循环
    expect(count(chunkPump, 'while (')).toBe(0);
    expect(count(chunkPump, 'for (;;)')).toBe(0);
  });

  it('尝试/重试循环全仓唯一：在 step 原语（stepAttempt），泵循环仅 1 个', () => {
    // P3 前 turn 边界同时持有「尝试循环 + chunk 泵」（while ( = 2）；
    // P3 后两者随尝试体下移 ⇒ 结构循环只由 step 层持有（本文件 + ReActLoop 轮次骨架）。
    expect(count(stepAttempt, 'while (true)')).toBe(1);
    expect(count(stepAttempt, 'while (')).toBe(2);
    expect(count(stepAttempt, 'yield* awaitFirstChunkWithHeartbeat(')).toBe(1);
  });

  it('首块等待与工具轮都是委托（不恢复为内联手写循环）', () => {
    // L3（2026-12-12）：外层只做**一次**委托；`Tracked` 包装仅补 `threw` 标记（不拥有循环）
    expect(count(streamFlow, 'yield* runStreamAttemptsTracked(')).toBe(1);
    expect(count(streamAttempts, 'yield* runStreamAttempts(')).toBe(1);
    expect(count(streamFlow, 'yield* runStreamToolLoop(')).toBe(1);
  });

  it('streamingLlm 只保留 chunk 处理循环，消费 generator 走 yield*', () => {
    expect(count(streamingLlm, 'while (')).toBe(1);
    expect(count(streamingLlm, 'return yield* this._streamLlm(')).toBe(1);
  });

  it('等待原语集中在 chunkIdleWait（首块 / chunk 间各一份）', () => {
    const text = chunkIdleWait.join('\n');
    expect(text).toContain('export async function awaitNextChunkWithHeartbeat');
    expect(text).toContain(
      'export async function* awaitFirstChunkWithHeartbeat'
    );
    expect(count(chunkIdleWait, 'while (')).toBe(0);
    // 2026-12-12（自检补口 C3）：该文件的两个等待原语用 `for (;;)` 手写无限循环 ——
    // 只数 `while (` 会让"结构循环全集"漏掉它们。两个都属领域小循环（超时 / 心跳竞速），
    // 已登记、不可并入 step。
    expect(count(chunkIdleWait, 'for (;;)')).toBe(2);
  });

  it('结构循环不藏在 `for (;;)` 里（计数口径补洞）', () => {
    // 2026-12-12（自检补口 C3）：登记口径此前只认 `while (` / `while (true)`，
    // 换成 `for (;;)` 即可绕过 ⇒ 这里把"除已登记两个等待原语外，其余主链文件 0 个"锁死。
    expect(count(reactLoop, 'for (;;)')).toBe(0);
    expect(count(streamFlow, 'for (;;)')).toBe(0);
    expect(count(streamAttempts, 'for (;;)')).toBe(0);
    // L3 P3（2026-12-12）：尝试循环下移后同样不得换写成 `for (;;)`
    expect(count(stepAttempt, 'for (;;)')).toBe(0);
    expect(count(streamingLlm, 'for (;;)')).toBe(0);
    const pool = codeLines(join(APP_SRC, 'chat/toolParallelExecution.ts'));
    expect(count(pool, 'for (;;)')).toBe(0);
    expect(count(pool, 'while (true)')).toBe(1);
  });

  it('领域小循环名单：心跳竞速不可并入 step（合并即丢保活）', () => {
    const toolLoop = codeLines(
      join(APP_SRC, 'chat/orchestrator/streamMessageToolLoop.ts')
    );
    const orchestrator = codeLines(
      join(APP_SRC, 'chat/orchestrator/ChatOrchestrator.ts')
    );
    const interaction = codeLines(join(APP_SRC, 'chat/agentInteraction.ts'));
    expect(count(toolLoop, 'while (true)')).toBe(1);
    expect(count(orchestrator, 'while (true)')).toBe(1);
    expect(count(interaction, 'while (true)')).toBe(1);
  });

  it('领域小循环名单：工具并发池的 worker 取项循环（S5）', () => {
    // S5（2026-12-12）：`runToolCallsWithLimit` 的 worker 用"取下一个索引 → 跑完再取"
    // 实现有界并发；它不产生轮次，也不参与 turn/step 分层 ⇒ 只登记，不可并入 step。
    const pool = codeLines(join(APP_SRC, 'chat/toolParallelExecution.ts'));
    expect(count(pool, 'while (true)')).toBe(1);
  });
});
