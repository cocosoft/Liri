export interface ParsedGlobalEventSearchParams {
  q: string;
  limit: number;
  kinds?: string[];
  types?: string[];
  surfaces?: string[];
  cursor?: string;
  moduleType: string;
  includeArchived: boolean;
}

const VALID_KINDS = new Set(['message', 'tool']);
const VALID_SURFACES = new Set(['current', 'shadowed', 'log-only']);

export function parseGlobalEventSearchParams(
  url: URL
):
  | { ok: true; params: ParsedGlobalEventSearchParams }
  | { ok: false; message: string } {
  const q = (url.searchParams.get('q') ?? '').trim();
  if (!q) return { ok: false, message: '缺少搜索关键词 q' };
  const limitRaw = url.searchParams.get('limit');
  let limit = 20;
  if (limitRaw !== null) {
    const parsed = Number.parseInt(limitRaw, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { ok: false, message: 'limit must be a positive integer' };
    }
    limit = Math.min(parsed, 100);
  }
  const kindsRaw = url.searchParams.get('kinds');
  const kinds = kindsRaw
    ? kindsRaw
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
    : undefined;
  if (kinds && kinds.some((k) => !VALID_KINDS.has(k))) {
    return { ok: false, message: 'kinds 仅支持 message/tool' };
  }
  const typesRaw = url.searchParams.get('types');
  const types = typesRaw
    ? typesRaw
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;
  const surfacesRaw = url.searchParams.get('surface');
  const surfaces = surfacesRaw
    ? surfacesRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  if (surfaces && surfaces.some((s) => !VALID_SURFACES.has(s))) {
    return {
      ok: false,
      message: 'surface 仅支持 current/shadowed/log-only',
    };
  }
  const cursor = url.searchParams.get('cursor') ?? undefined;
  const moduleType = (url.searchParams.get('moduleType') ?? '').trim();
  const includeArchived = url.searchParams.get('includeArchived') === 'true';
  return {
    ok: true,
    params: {
      q,
      limit,
      ...(kinds && kinds.length > 0 ? { kinds } : {}),
      ...(types && types.length > 0 ? { types } : {}),
      ...(surfaces && surfaces.length > 0 ? { surfaces } : {}),
      ...(cursor ? { cursor } : {}),
      moduleType,
      includeArchived,
    },
  };
}

export function formatGlobalSearchSseEvent(
  event: 'partial' | 'final' | 'error',
  data: unknown
): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
