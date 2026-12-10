/**
 * 无害重定向剥离（P1-3，2026-11-06；2026-12-10 从 `security/compoundReadOnly` 迁到中立位置）
 *
 * 背景：`checkBashAllowlist` 原本把 `2>&1` 里的 `>`/`&` 当成 shell operator
 * ⇒ 单条非只读命令（如 `bun test 2>&1`）落入"复合只读"分支被**硬拒**（真机 4 次重试、
 * 报文还误写成"非只读命令（bun）"，连审批机会都没有）。
 *
 * 只剥离**不产生文件写入**的重定向；`> out.txt` / `>>` 原样保留（仍是硬拒面）。
 * 与 `checkCompoundReadOnly` 的 FIX-9 判定同口径（同一组 `nul` / `/dev/null` / `&1` / `&2`）。
 *
 * 消费者（同一事实源，不复制正则）：
 * - `security/compoundReadOnly.ts`（只读串联判定）；
 * - `security/BashAllowlistMatcher.ts`（allowlist 前置剥离）；
 * - `utils/toolContract/intentActionDeviation.ts`（意图-动作偏离的变更判定）。
 *
 * ⚠️ 放在 `utils/` 而非 `security/`：`security` 已依赖 `utils`，若 `utils` 反向 import
 * `security/*` 会闭合 infra 层内环（R7 棘轮）。
 */
export function stripHarmlessRedirects(command: string): string {
  const stripped = command
    .replace(/\s*[12]?>>?\s*(?:nul\b|\/dev\/null\b|&[12])\s*/gi, ' ')
    .trim();
  return stripped.length > 0 ? stripped : command;
}
