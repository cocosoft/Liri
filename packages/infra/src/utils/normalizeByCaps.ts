/**
 * 参数归一化：从允许值列表中取最接近的有效值（共享纯函数，避免核心层依赖媒体工具包）。
 */
export function normalizeByCaps<T>(
  value: T | undefined,
  allowed: readonly T[],
  defaultVal: T
): T {
  if (value !== undefined && allowed.includes(value)) return value;
  return defaultVal;
}
