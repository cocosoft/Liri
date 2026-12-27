/**
 * 知识图谱实体 ID 工具（{domain}:{kind}:{slug}）。
 */

/** 生成统一格式的实体 ID */
export function generateEntityId(
  domain: string,
  kind: string,
  slug: string
): string {
  return `${domain}:${kind}:${slug}`;
}

/** 从实体 ID 解析出 domain、kind、slug；不足三段返回 null */
export function parseEntityId(
  entityId: string
): { domain: string; kind: string; slug: string } | null {
  if (typeof entityId !== 'string') return null;
  const parts = entityId.split(':');
  if (parts.length < 3) return null;
  return {
    domain: parts[0]!,
    kind: parts.slice(1, -1).join(':') || parts[1]!,
    slug: parts[parts.length - 1]!,
  };
}
