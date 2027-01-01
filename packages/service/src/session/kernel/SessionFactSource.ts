/**
 * v0.5.0：会话事实源读源标记（双轨金丝雀策略已退休，仅保留读源标识用于观测/诊断）。
 */
export const SESSION_FACT_SOURCE = {
  legacy: 'legacy',
  kernel: 'kernel',
} as const;

export type SessionFactSource =
  (typeof SESSION_FACT_SOURCE)[keyof typeof SESSION_FACT_SOURCE];
