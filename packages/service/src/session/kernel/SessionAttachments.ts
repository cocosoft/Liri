/**
 * 2026-12-25（对标 Codex thread_attachments）：
 * 会话级持久附件成员表（type + identityKey 幂等）纯派生/校验模块。
 * 存储于 metadata.attachments（随 metadataRevision 乐观并发更新）。
 */
export interface SessionAttachment {
  type: string;
  identityKey: string;
  payload: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface SessionAttachmentInput {
  type: string;
  identityKey: string;
  payload: Record<string, unknown>;
}

export interface ListSessionAttachmentsOptions {
  type?: string;
  limit?: number;
  cursor?: string;
}

export interface ListSessionAttachmentsResult {
  items: SessionAttachment[];
  total: number;
  nextCursor?: string;
}

export const SESSION_ATTACHMENT_PAYLOAD_MAX_BYTES = 16 * 1024;
export const SESSION_ATTACHMENTS_MAX_COUNT = 200;
export const SESSION_ATTACHMENTS_DEFAULT_LIMIT = 50;
export const SESSION_ATTACHMENTS_MAX_LIMIT = 200;

function assertValidToken(
  value: unknown,
  label: string,
  maxLength: number
): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new Error(`${label} length must be in [1, ${maxLength}]`);
  }
  if (!/^[A-Za-z0-9._:\-]+$/.test(trimmed)) {
    throw new Error(`${label} contains unsupported characters`);
  }
  return trimmed;
}

export function normalizeAttachmentType(value: unknown): string {
  return assertValidToken(value, 'type', 64);
}

export function normalizeAttachmentIdentityKey(value: unknown): string {
  return assertValidToken(value, 'identityKey', 128);
}

export function validateAttachmentPayload(
  value: unknown
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('payload must be a JSON object');
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error('payload must be JSON serializable');
  }
  if (typeof serialized !== 'string' || serialized.length === 0) {
    throw new Error('payload must be JSON serializable');
  }
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > SESSION_ATTACHMENT_PAYLOAD_MAX_BYTES) {
    throw new Error(
      `payload exceeds ${SESSION_ATTACHMENT_PAYLOAD_MAX_BYTES} bytes`
    );
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

function isSessionAttachment(value: unknown): value is SessionAttachment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<SessionAttachment>;
  return (
    typeof item.type === 'string' &&
    item.type.length > 0 &&
    typeof item.identityKey === 'string' &&
    item.identityKey.length > 0 &&
    !!item.payload &&
    typeof item.payload === 'object' &&
    !Array.isArray(item.payload) &&
    typeof item.createdAt === 'number' &&
    Number.isFinite(item.createdAt) &&
    typeof item.updatedAt === 'number' &&
    Number.isFinite(item.updatedAt)
  );
}

/** 读取 metadata.attachments，损坏条目安全忽略（派生视图不崩） */
export function readSessionAttachments(metadata: unknown): SessionAttachment[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const raw = (metadata as Record<string, unknown>).attachments;
  if (!Array.isArray(raw)) return [];
  return raw.filter(isSessionAttachment).map((item) => ({
    type: item.type,
    identityKey: item.identityKey,
    payload: item.payload,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }));
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): number | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as { offset?: unknown };
    return typeof parsed.offset === 'number' &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
      ? parsed.offset
      : null;
  } catch {
    // @ignore-catch — 非法 cursor 按首页处理
    return null;
  }
}

export function listSessionAttachments(
  metadata: unknown,
  options: ListSessionAttachmentsOptions = {}
): ListSessionAttachmentsResult {
  const type = options.type?.trim();
  const all = readSessionAttachments(metadata)
    .filter((item) => !type || item.type === type)
    .sort(
      (a, b) =>
        a.type.localeCompare(b.type) ||
        a.identityKey.localeCompare(b.identityKey)
    );
  const limitRaw =
    typeof options.limit === 'number' &&
    Number.isFinite(options.limit) &&
    options.limit > 0
      ? Math.floor(options.limit)
      : SESSION_ATTACHMENTS_DEFAULT_LIMIT;
  const limit = Math.min(SESSION_ATTACHMENTS_MAX_LIMIT, limitRaw);
  const offset = options.cursor ? (decodeCursor(options.cursor) ?? 0) : 0;
  const items = all.slice(offset, offset + limit);
  return {
    items,
    total: all.length,
    ...(offset + items.length < all.length
      ? { nextCursor: encodeCursor(offset + items.length) }
      : {}),
  };
}

export interface UpsertSessionAttachmentResult {
  attachments: SessionAttachment[];
  attachment: SessionAttachment;
  created: boolean;
}

export function upsertSessionAttachment(
  metadata: unknown,
  input: SessionAttachmentInput,
  now: number = Date.now()
): UpsertSessionAttachmentResult {
  const type = normalizeAttachmentType(input.type);
  const identityKey = normalizeAttachmentIdentityKey(input.identityKey);
  const payload = validateAttachmentPayload(input.payload);
  const existing = readSessionAttachments(metadata);
  const index = existing.findIndex(
    (item) => item.type === type && item.identityKey === identityKey
  );
  const createdAt = index >= 0 ? existing[index].createdAt : now;
  const attachment: SessionAttachment = {
    type,
    identityKey,
    payload,
    createdAt,
    updatedAt: now,
  };
  if (index >= 0) {
    existing[index] = attachment;
    return { attachments: existing, attachment, created: false };
  }
  if (existing.length >= SESSION_ATTACHMENTS_MAX_COUNT) {
    throw new Error(
      `session attachments exceed limit ${SESSION_ATTACHMENTS_MAX_COUNT}`
    );
  }
  existing.push(attachment);
  return { attachments: existing, attachment, created: true };
}

export function removeSessionAttachment(
  metadata: unknown,
  typeInput: unknown,
  identityKeyInput: unknown
): { attachments: SessionAttachment[]; removed: boolean } {
  const type = normalizeAttachmentType(typeInput);
  const identityKey = normalizeAttachmentIdentityKey(identityKeyInput);
  const existing = readSessionAttachments(metadata);
  const next = existing.filter(
    (item) => !(item.type === type && item.identityKey === identityKey)
  );
  return {
    attachments: next,
    removed: next.length !== existing.length,
  };
}

/** 2026-12-25（对标 Codex thread_attachments copy-on-fork）：fork 时复制附件成员（深拷贝 payload） */
export function copySessionAttachmentsForFork(
  metadata: unknown
): SessionAttachment[] | undefined {
  const attachments = readSessionAttachments(metadata);
  if (attachments.length === 0) return undefined;
  return attachments.map((item) => ({
    ...item,
    payload: JSON.parse(JSON.stringify(item.payload)) as Record<
      string,
      unknown
    >,
  }));
}

export function findAttachmentOwnerIds(
  sessions: readonly { id: string; metadata?: unknown }[],
  typeInput: unknown,
  identityKeyInput: unknown
): string[] {
  const type = normalizeAttachmentType(typeInput);
  const identityKey = normalizeAttachmentIdentityKey(identityKeyInput);
  const owners: string[] = [];
  for (const session of sessions) {
    const hit = readSessionAttachments(session.metadata).some(
      (item) => item.type === type && item.identityKey === identityKey
    );
    if (hit) owners.push(session.id);
  }
  return [...new Set(owners)].sort((a, b) => a.localeCompare(b));
}
