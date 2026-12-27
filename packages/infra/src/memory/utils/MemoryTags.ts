/**
 * GitHub #946：frontmatter/外部输入 tags 归一化为 string[]。
 * - 数组：仅保留 string，trim 去空；
 * - 非空字符串：归一为单元素数组（YAML `tags: single` 标量）；
 * - 其它标量/非法值：空数组。
 */
export function normalizeMemoryTags(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((tag): tag is string => typeof tag === 'string')
      .map((tag) => tag.trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}
