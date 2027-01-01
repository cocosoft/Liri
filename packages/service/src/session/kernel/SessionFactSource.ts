/**
 * v0.5.0：会话事实源标识（kernel 唯一事实源）。
 */
export const SESSION_FACT_SOURCE = {
  kernel: 'kernel',
} as const;

export type SessionFactSource =
  (typeof SESSION_FACT_SOURCE)[keyof typeof SESSION_FACT_SOURCE];

