/**
 * 源码规模阈值 / 行数统计**单一事实源**（2026-12-10，真机 `session_mxhlesj1a944eadb81`）
 *
 * 背景：同一批文件被三处门禁各用一套常量判定 ——
 *  - `scripts/lint-file-size.ts`：500 警告 / 2000 错误（R04-001 硬门禁）
 *  - `scripts/architecture-health.ts`：800 超限（健康度）
 *  - 行数算法一处 `split('\n')`、一处 `split(/\r?\n/)`（对 CRLF / 末尾换行结果恒等，但"两套实现"）
 * ⇒ "这个文件到底合规吗"没有唯一答案。本模块收敛常量与计数函数，两侧共同消费。
 *
 * 边界：阈值语义不同（WARN / ERROR / 健康度超限）**不是**同一件事，故保留三个常量，
 * 只消灭"同一语义多份字面量"。
 */

/** 巨型文件**警告**阈值（`lint-file-size`，> 该行数记 warning） */
export const FILE_SIZE_WARN_LINES = 500;

/** 巨型文件**错误**阈值（`lint-file-size`，R04-001 MUST；> 该行数阻断 CI） */
export const FILE_SIZE_ERROR_LINES = 2000;

/** 健康度报告的**超限**阈值（`architecture-health`，> 该行数计入 oversized） */
export const HEALTH_OVERSIZE_LINES = 800;

/** 健康度报告的**碎片**阈值（`architecture-health`，< 该行数计入 fragments） */
export const HEALTH_FRAGMENT_LINES = 100;

/**
 * 统计源码行数（`\r?\n` 与 `\n` 拆分对 CRLF / 末尾换行结果恒等，见 2026-12-10 实测）。
 * 两侧门禁必须共用本函数，避免"同一文件两种行数"。
 */
export function countSourceLines(content: string): number {
  return content.split(/\r?\n/).length;
}
