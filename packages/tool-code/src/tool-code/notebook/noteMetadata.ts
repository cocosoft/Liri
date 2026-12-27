/**
 * noteMetadata — 笔记来源/作用域/标签的统一归一化（列表/详情/搜索共享）
 */

export type NoteScopeValue = 'user' | 'workspace' | 'session';

const NOTE_SOURCES = new Set([
  'manual',
  'quick-note',
  'chat-save',
  'auto-memory',
  'import',
]);
const NOTE_SCOPES = new Set(['user', 'workspace', 'session']);
export const MAX_NOTE_TAGS = 20;
export const MAX_TAG_LENGTH = 32;

export function normalizeNoteSourceValue(raw: unknown): string {
  return typeof raw === 'string' && NOTE_SOURCES.has(raw) ? raw : 'manual';
}

export function normalizeNoteScopeValue(raw: unknown): NoteScopeValue {
  return typeof raw === 'string' && NOTE_SCOPES.has(raw)
    ? (raw as NoteScopeValue)
    : 'user';
}

export function normalizeNoteTagValues(raw: unknown): string[] {
  let parts: unknown[];
  if (Array.isArray(raw)) {
    parts = raw;
  } else if (typeof raw === 'string') {
    parts = raw.split(/[,，;；]/);
  } else {
    return [];
  }
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    let tag = part.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (
      tag.length >= 2 &&
      ((tag.startsWith('"') && tag.endsWith('"')) ||
        (tag.startsWith("'") && tag.endsWith("'")))
    ) {
      tag = tag.slice(1, -1).trim();
    }
    tag = tag.slice(0, MAX_TAG_LENGTH);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= MAX_NOTE_TAGS) break;
  }
  return tags;
}
