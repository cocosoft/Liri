/**
 * #2909：压缩前原始轨迹归档。
 *
 * 将折叠前的消息轨迹（含工具调用参数与返回摘要）落盘到会话 temp archive 目录，
 * 摘要只附带路径与区间索引，不把全文注入上下文；带大小上限/TTL 清理与凭据脱敏。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { resolveTempDir } from '@openliri/infra/environment';
import type { ChatMessage } from '@openliri/infra/utils/aiContract';

export interface CompactionArchiveOptions {
  sessionId?: string;
  beforeTokens: number;
  afterTokens: number;
  seqFrom?: number;
  seqTo?: number;
  messages: ChatMessage[];
}

export interface CompactionArchiveResult {
  path: string;
  bytes: number;
  seqFrom?: number;
  seqTo?: number;
}

const MAX_ARCHIVE_FILE_BYTES = 512 * 1024;
const MAX_ARCHIVE_DIR_BYTES = 16 * 1024 * 1024;
const MAX_ARCHIVE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_MESSAGE_CONTENT_CHARS = 2000;

const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /\bsk-[A-Za-z0-9_-]{12,}\b/g, replacement: '[REDACTED_KEY]' },
  {
    re: /\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^\s"']+/gi,
    replacement: '$& [REDACTED]',
  },
  { re: /\bBearer\s+[A-Za-z0-9._-]{12,}\b/g, replacement: 'Bearer [REDACTED]' },
];

function redact(text: string): string {
  let current = text;
  for (const pattern of SECRET_PATTERNS) {
    current = current.replace(pattern.re, pattern.replacement);
  }
  return current;
}

function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) || 'unknown';
}

function pruneArchiveDir(dir: string, now: number): void {
  let entries: Array<{
    name: string;
    path: string;
    mtimeMs: number;
    size: number;
  }> = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs > MAX_ARCHIVE_AGE_MS) {
          rmSync(p, { force: true });
          continue;
        }
        entries.push({ name, path: p, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* 单个文件 stat 失败不阻断归档 */
      }
    }
  } catch {
    return;
  }
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  entries = entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of entries) {
    if (total <= MAX_ARCHIVE_DIR_BYTES) break;
    try {
      rmSync(entry.path, { force: true });
      total -= entry.size;
    } catch {
      /* 清理失败保留，待下次重试 */
    }
  }
}

export function archiveCompactionTrajectory(
  options: CompactionArchiveOptions
): CompactionArchiveResult | null {
  try {
    if (!options.sessionId || options.messages.length === 0) return null;
    const dir = join(
      resolveTempDir(),
      'sessions',
      safeSessionId(options.sessionId),
      'archive'
    );
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    pruneArchiveDir(dir, Date.now());
    const seqFrom = options.seqFrom;
    const seqTo = options.seqTo;
    const summary = options.messages.map((message) => {
      const rawContent =
        typeof message.content === 'string'
          ? message.content
          : JSON.stringify(message.content ?? '');
      const rawMessage = message as unknown as Record<string, unknown>;
      return {
        role: message.role,
        ...(typeof rawMessage['name'] === 'string'
          ? { name: rawMessage['name'] }
          : {}),
        content: redact(rawContent.slice(0, MAX_MESSAGE_CONTENT_CHARS)),
        ...(message.tool_calls ? { toolCalls: message.tool_calls } : {}),
        ...(message.tool_call_id ? { toolCallId: message.tool_call_id } : {}),
      };
    });
    const payload = {
      sessionId: options.sessionId,
      archivedAt: new Date().toISOString(),
      beforeTokens: options.beforeTokens,
      afterTokens: options.afterTokens,
      seqFrom: seqFrom ?? null,
      seqTo: seqTo ?? null,
      messageCount: options.messages.length,
      messages: summary,
    };
    let json = JSON.stringify(payload, null, 2);
    if (Buffer.byteLength(json, 'utf8') > MAX_ARCHIVE_FILE_BYTES) {
      // 超单文件上限：只保留尾部最近 100 条摘要
      payload.messages = summary.slice(-100);
      json = JSON.stringify(payload, null, 2);
    }
    const stamp = Date.now();
    const filePath = join(
      dir,
      `compaction-${seqFrom ?? 0}-${seqTo ?? stamp}-${stamp}.json`
    );
    writeFileSync(filePath, json, 'utf8');
    return {
      path: filePath,
      bytes: Buffer.byteLength(json, 'utf8'),
      ...(seqFrom !== undefined ? { seqFrom } : {}),
      ...(seqTo !== undefined ? { seqTo } : {}),
    };
  } catch {
    // 归档属可回读增强，失败不阻断压缩主流程
    return null;
  }
}
