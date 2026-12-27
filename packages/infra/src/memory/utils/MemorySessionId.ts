/**
 * GitHub #991：frontmatter/外部 sessionId 校验归一化。
 * 仅接受非空 string；拒绝路径段遍历/分隔符/NUL，非法/缺失返回 undefined。
 */
export function normalizeMemorySessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    trimmed === '.' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    return undefined;
  }
  return trimmed;
}
