import { createHash } from 'crypto';

/** 2026-12-25（对标 Codex external-agent-sessions）：外部会话 JSONL 解析与幂等 ledger */
export interface ExternalSessionImportMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp?: number;
}

export interface ExternalSessionParseResult {
  ok: boolean;
  format: 'generic-jsonl';
  title?: string;
  cwd?: string;
  messages: ExternalSessionImportMessage[];
  skippedLines: number;
  errors: string[];
}

export interface ExternalImportLedgerEntry {
  sourceKey: string;
  contentHash: string;
  sessionId: string;
  importedAt: number;
  messageCount: number;
}

export interface ExternalImportLedger {
  version: 1;
  entries: ExternalImportLedgerEntry[];
}

export interface ExternalImportEventTemplate {
  type: 'turn/start' | 'turn/end' | 'user/message' | 'assistant/text';
  time: number;
  data: Record<string, unknown>;
}

function extractTextContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item);
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const type = record.type;
      if (
        (type === 'text' || type === 'input_text' || type === 'output_text') &&
        typeof record.text === 'string'
      ) {
        parts.push(record.text);
      }
    }
    return parts.join('\n');
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    if (typeof record.content === 'string') return record.content;
  }
  return '';
}

function normalizeRole(value: unknown): 'user' | 'assistant' | null {
  if (value === 'user' || value === 'assistant') return value;
  if (value === 'human') return 'user';
  if (value === 'ai' || value === 'model') return 'assistant';
  return null;
}

function parseJsonlRecord(record: Record<string, unknown>): {
  role: 'user' | 'assistant' | null;
  content: string;
  timestamp?: number;
  title?: string;
  cwd?: string;
} {
  const nested =
    record.message && typeof record.message === 'object'
      ? (record.message as Record<string, unknown>)
      : record.payload && typeof record.payload === 'object'
        ? (record.payload as Record<string, unknown>)
        : undefined;
  const role = normalizeRole(
    record.role ?? nested?.role ?? record.type ?? nested?.type
  );
  const content = extractTextContent(
    nested?.content ??
      record.content ??
      nested?.text ??
      record.text ??
      record.message
  );
  const timestampRaw = record.timestamp ?? nested?.timestamp ?? record.time;
  const timestamp =
    typeof timestampRaw === 'number' && Number.isFinite(timestampRaw)
      ? timestampRaw
      : typeof timestampRaw === 'string' &&
          !Number.isNaN(Date.parse(timestampRaw))
        ? Date.parse(timestampRaw)
        : undefined;
  const title =
    typeof record.title === 'string' && record.title.trim().length > 0
      ? record.title.trim()
      : undefined;
  const cwd =
    typeof record.cwd === 'string' && record.cwd.trim().length > 0
      ? record.cwd.trim()
      : undefined;
  return { role, content, timestamp, title, cwd };
}

export function parseExternalSessionJsonl(
  raw: string
): ExternalSessionParseResult {
  const messages: ExternalSessionImportMessage[] = [];
  const errors: string[] = [];
  let skippedLines = 0;
  let title: string | undefined;
  let cwd: string | undefined;
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // @ignore-catch — 损坏行按 skippedLines 统计并继续
      skippedLines += 1;
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      skippedLines += 1;
      continue;
    }
    const record = parsed as Record<string, unknown>;
    const info = parseJsonlRecord(record);
    if (!title && info.title) title = info.title;
    if (!cwd && info.cwd) cwd = info.cwd;
    if (!info.role || info.content.trim().length === 0) {
      skippedLines += 1;
      continue;
    }
    messages.push({
      role: info.role,
      content: info.content,
      ...(info.timestamp !== undefined ? { timestamp: info.timestamp } : {}),
    });
  }
  if (!title) {
    const firstUser = messages.find((m) => m.role === 'user');
    if (firstUser) {
      const normalized = firstUser.content.replace(/\s+/g, ' ').trim();
      title =
        normalized.length > 80 ? `${normalized.slice(0, 80)}…` : normalized;
    }
  }
  return {
    ok: messages.length > 0,
    format: 'generic-jsonl',
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    messages,
    skippedLines,
    errors,
  };
}

export function externalImportSourceHash(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function createEmptyExternalImportLedger(): ExternalImportLedger {
  return { version: 1, entries: [] };
}

export function readExternalImportLedger(raw: unknown): ExternalImportLedger {
  if (!raw || typeof raw !== 'object') return createEmptyExternalImportLedger();
  const record = raw as { version?: unknown; entries?: unknown };
  if (record.version !== 1 || !Array.isArray(record.entries)) {
    return createEmptyExternalImportLedger();
  }
  const entries: ExternalImportLedgerEntry[] = [];
  for (const item of record.entries) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Partial<ExternalImportLedgerEntry>;
    if (
      typeof entry.sourceKey === 'string' &&
      typeof entry.contentHash === 'string' &&
      typeof entry.sessionId === 'string' &&
      typeof entry.importedAt === 'number' &&
      typeof entry.messageCount === 'number'
    ) {
      entries.push({
        sourceKey: entry.sourceKey,
        contentHash: entry.contentHash,
        sessionId: entry.sessionId,
        importedAt: entry.importedAt,
        messageCount: entry.messageCount,
      });
    }
  }
  return { version: 1, entries };
}

export function isExternalSessionImported(
  ledger: ExternalImportLedger,
  sourceKey: string,
  contentHash: string
): boolean {
  return ledger.entries.some(
    (entry) =>
      entry.sourceKey === sourceKey && entry.contentHash === contentHash
  );
}

export function recordExternalSessionImport(
  ledger: ExternalImportLedger,
  entry: ExternalImportLedgerEntry
): ExternalImportLedger {
  return {
    version: 1,
    entries: [
      ...ledger.entries.filter(
        (existing) =>
          !(
            existing.sourceKey === entry.sourceKey &&
            existing.contentHash === entry.contentHash
          )
      ),
      { ...entry },
    ],
  };
}

export function buildExternalImportEvents(
  messages: readonly ExternalSessionImportMessage[],
  baseTime: number = Date.now()
): ExternalImportEventTemplate[] {
  if (messages.length === 0) return [];
  const events: ExternalImportEventTemplate[] = [];
  let time = baseTime;
  const nextTime = (timestamp?: number): number => {
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
      time = Math.max(time, timestamp);
    }
    const current = time;
    time += 1;
    return current;
  };
  const turn = 1;
  events.push({ type: 'turn/start', time: nextTime(), data: { turn } });
  let seqIndex = 0;
  for (const message of messages) {
    seqIndex += 1;
    if (message.role === 'user') {
      events.push({
        type: 'user/message',
        time: nextTime(message.timestamp),
        data: {
          content: message.content,
          messageId: `ext_user_${seqIndex}`,
        },
      });
    } else {
      events.push({
        type: 'assistant/text',
        time: nextTime(message.timestamp),
        data: {
          content: message.content,
          messageId: `ext_assistant_${seqIndex}`,
        },
      });
    }
  }
  events.push({
    type: 'turn/end',
    time: nextTime(),
    data: { turn, finishReason: 'stop' },
  });
  return events;
}
