/**
 * W6：扩展发布者公钥配置解析（环境变量注入）。
 *
 * 未配置时保留本地开发模式（只校验签名声明存在）；配置后启用 Ed25519
 * 验签；配置内容非法时返回空表，使验签 fail-closed 而非退化放行。
 */
export function parsePublisherPublicKeys(
  raw: string | undefined | null
): Readonly<Record<string, string>> | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // @ignore-catch — 配置非法返回空公钥表（fail-closed）
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  const keys: Record<string, string> = {};
  for (const [publisher, value] of Object.entries(parsed)) {
    if (publisher.trim() && typeof value === 'string' && value.trim()) {
      keys[publisher.trim()] = value.trim();
    }
  }
  return keys;
}

export const EXTENSION_PUBLISHER_KEYS_ENV = 'LIRI_EXTENSION_PUBLISHER_KEYS';
