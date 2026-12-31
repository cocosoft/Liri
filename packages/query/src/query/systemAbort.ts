/**
 * 系统侧中止 reason 构造/判据（二期 O2-1；2026-12-31 从 ReActLoop 外移守 R04-001 行数）。
 *
 * 调用方以 `controller.abort(createSystemAbortReason())` 声明“这是系统侧中止”；
 * 用显式品牌标记而非字符串推断（CS02）。实现不再依赖 ReActLoop，公开面由
 * `ReActLoop.ts` / `@modules/query` 原样再导出。
 */
import {
  SYSTEM_ABORT_BRAND,
  SYSTEM_ABORT_REASON,
} from '@openliri/infra/error/abortReason';

/**
 * 构造一次系统侧中止的 reason（带真实抛出点栈的 Error；禁止共享单例）。
 * - `name = 'AbortError'` ⇒ 被 `isAbortReason()` 判为预期中断
 * - `message = SYSTEM_ABORT_REASON` ⇒ 既有派生文案逐字不变
 * - 品牌属性 `SYSTEM_ABORT_BRAND` ⇒ 显式标记而非字符串推断
 */
export function createSystemAbortReason(): Error {
  const reason = new Error(SYSTEM_ABORT_REASON);
  reason.name = 'AbortError';
  Object.defineProperty(reason, SYSTEM_ABORT_BRAND, {
    value: true,
    enumerable: false,
  });
  return reason;
}

/**
 * 是否系统侧中止（狭义判据，单一事实源）。
 * 与 `isAbortReason()`（广义预期中断，含用户主动停止）严格分工；
 * 兼容分支保留供仍传字符串常量的既有调用与跨边界还原场景使用。
 */
export function isSystemAbortReason(reason: unknown): boolean {
  if (
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { [SYSTEM_ABORT_BRAND]?: boolean })[SYSTEM_ABORT_BRAND] === true
  ) {
    return true;
  }
  if (reason === SYSTEM_ABORT_REASON) return true;
  if (reason instanceof Error && reason.message === SYSTEM_ABORT_REASON) {
    return true;
  }
  return false;
}
