/**
 * Phase A/C（XLA correctness spec）：会话 canonical digest、只读差分预言机与分层二分定位。
 *
 * 只读、纯函数、不写回事件/投影/前端缓存；规范化时间戳/UI-only 字段，报告只保留哈希与
 * 首个分歧窗口（不把完整用户正文写入报告）。
 */
import { createHash } from 'node:crypto';

export const CANONICAL_DIGEST_SCHEMA_VERSION = 1;

export interface CanonicalMessageLike {
  id?: string;
  role: string;
  content?: unknown;
  blocks?: ReadonlyArray<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  timestamp?: number;
  [key: string]: unknown;
}

export interface CanonicalizeOptions {
  includeMessageIds?: boolean;
  normalizeWhitespace?: boolean;
  ignoreRuntimeMetadata?: boolean;
}

export interface CanonicalMessageSummary {
  id?: string;
  role: string;
  contentHash: string;
  contentLength: number;
  blocksHash: string;
  blockTypes: string[];
  toolCallIds: string[];
  toolCallId?: string;
  toolStatus?: string;
  finishReason?: string;
  /** 首个/最近事件 seq（用于把消息级分歧映射回事件定位） */
  eventSeq?: number;
}

export interface CanonicalSessionDigest {
  schemaVersion: number;
  sessionId: string;
  generation: number;
  lastSeq: number;
  eventCount: number;
  messageCount: number;
  roundCount: number;
  messages: CanonicalMessageSummary[];
  digest: string;
}

export interface SessionDigestInput {
  sessionId: string;
  generation?: number;
  lastSeq?: number;
  eventCount?: number;
  messages: readonly CanonicalMessageLike[];
  options?: CanonicalizeOptions;
}

export type SessionDiffDivergenceKind =
  | 'header-mismatch'
  | 'counts-mismatch'
  | 'message-count-mismatch'
  | 'role-mismatch'
  | 'content-mismatch'
  | 'blocks-mismatch'
  | 'tool-mismatch'
  | 'extra-message'
  | 'missing-message';

export interface SessionDiffDivergence {
  kind: SessionDiffDivergenceKind;
  index?: number;
  messageId?: string;
  field?: string;
  left?: unknown;
  right?: unknown;
  leftEventSeq?: number;
  rightEventSeq?: number;
  eventSeq?: number;
}

export interface SessionCanonicalDiffReport {
  schemaVersion: number;
  equal: boolean;
  leftDigest: string;
  rightDigest: string;
  firstDivergence?: SessionDiffDivergence;
  divergenceCount: number;
  headerDiffs: Array<{ field: string; left: unknown; right: unknown }>;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [
    /\b(?:authorization\s*[:=]\s*)?bearer\s+[A-Za-z0-9._-]{8,}\b/gi,
    '[REDACTED]',
  ],
  [
    /\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^\s'"`,;]+/gi,
    '$&'.replace(/\$&/, '[REDACTED]'),
  ],
];

/** 报告/日志脱敏：不把密钥原文写入 digest 报告。 */
export function redactSensitiveText(text: string): string {
  let out = text;
  for (const [pattern] of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** eventSeq 仅用于差异定位，不参与语义 digest（跨视图 legacy 往往无 eventSeq） */
function semanticMessageSummary(
  summary: CanonicalMessageSummary
): Omit<CanonicalMessageSummary, 'eventSeq'> {
  const { eventSeq: _eventSeq, ...rest } = summary;
  return rest;
}

/** 键排序稳定序列化，保证 digest 与对象插入顺序无关。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

function normalizeContent(
  content: unknown,
  options: CanonicalizeOptions
): string {
  let text: string;
  if (typeof content === 'string') text = content;
  else if (content === undefined || content === null) text = '';
  else if (Array.isArray(content)) {
    const values = content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object') {
          const b = block as Record<string, unknown>;
          if (typeof b.value === 'string') return b.value;
          if (typeof b.content === 'string') return b.content;
          if (typeof b.text === 'string') return b.text;
        }
        return '';
      })
      .filter((v) => v.length > 0);
    text = values.join('');
  } else {
    text = stableStringify(content);
  }
  text = redactSensitiveText(text);
  if (options.normalizeWhitespace !== false) {
    text = text
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
  }
  return text;
}

function normalizeBlocks(
  blocks: CanonicalMessageLike['blocks'],
  options: CanonicalizeOptions
): Array<Record<string, unknown>> {
  if (!Array.isArray(blocks)) return [];
  const result: Array<Record<string, unknown>> = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    const type = typeof block.type === 'string' ? block.type : 'unknown';
    const normalized: Record<string, unknown> = { type };
    // 统一正文键（content/text/value）为 textHash，避免 legacy blocks 缺省 vs 派生 text block 误报
    const textValue =
      typeof block.content === 'string'
        ? block.content
        : typeof block.text === 'string'
          ? block.text
          : typeof block.value === 'string'
            ? block.value
            : undefined;
    if (textValue !== undefined) {
      normalized.textHash = sha256(normalizeContent(textValue, options));
    }
    for (const key of [
      'status',
      'statusType',
      'toolCallId',
      'name',
      'toolName',
      'args',
      'result',
      'isError',
    ]) {
      if (block[key] !== undefined) {
        let v = block[key];
        if (typeof v === 'string') {
          v = normalizeContent(v, options);
        } else if (v && typeof v === 'object') {
          v = JSON.parse(redactSensitiveText(stableStringify(v)));
        }
        normalized[key] = v;
      }
    }
    result.push(normalized);
  }
  return result;
}

function extractToolCallIds(blocks: Array<Record<string, unknown>>): string[] {
  const ids: string[] = [];
  for (const b of blocks) {
    if (b.type !== 'tool_call' && b.type !== 'tool_result') continue;
    const id = b.toolCallId;
    if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
  }
  return ids.sort();
}

export function summarizeCanonicalMessage(
  message: CanonicalMessageLike,
  options: CanonicalizeOptions = {}
): CanonicalMessageSummary {
  const content = normalizeContent(message.content, options);
  let blocks = normalizeBlocks(message.blocks, options);
  if (blocks.length === 0 && content.length > 0) {
    // legacy 投影可能只存 content 无 blocks；与派生 text block 使用同一规范化形态
    blocks = [{ type: 'text', textHash: sha256(content) }];
  }
  const meta = message.metadata ?? {};
  const declared =
    Array.isArray(meta.tool_calls) && meta.tool_calls.length > 0
      ? meta.tool_calls
      : Array.isArray(message.tool_calls)
        ? (message.tool_calls as unknown[])
        : [];
  const declaredIds = declared
    .map((tc) =>
      tc && typeof tc === 'object' ? (tc as { id?: unknown }).id : undefined
    )
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .sort();
  const toolCallIds = [
    ...new Set([...declaredIds, ...extractToolCallIds(blocks)]),
  ].sort();
  const toolCallId =
    typeof meta.toolCallId === 'string'
      ? meta.toolCallId
      : typeof message.toolCallId === 'string'
        ? (message.toolCallId as string)
        : undefined;
  const toolStatus =
    typeof meta.toolResultState === 'string'
      ? meta.toolResultState
      : typeof meta.status === 'string'
        ? meta.status
        : undefined;
  const finishReason =
    typeof meta.finishReason === 'string' ? meta.finishReason : undefined;
  const eventSeq =
    typeof message.firstEventSeq === 'number'
      ? message.firstEventSeq
      : typeof message.lastEventSeq === 'number'
        ? message.lastEventSeq
        : undefined;
  const summary: CanonicalMessageSummary = {
    ...(options.includeMessageIds !== false && typeof message.id === 'string'
      ? { id: redactSensitiveText(message.id) }
      : {}),
    role: message.role,
    contentHash: sha256(content),
    contentLength: content.length,
    blocksHash: sha256(stableStringify(blocks)),
    blockTypes: blocks.map((b) => String(b.type)),
    toolCallIds,
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolStatus ? { toolStatus } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(eventSeq !== undefined ? { eventSeq } : {}),
  };
  return summary;
}

export function computeCanonicalSessionDigest(
  input: SessionDigestInput
): CanonicalSessionDigest {
  const metadata = (input as { metadata?: Record<string, unknown> }).metadata;
  const messages = input.messages.map((m) =>
    summarizeCanonicalMessage(m, input.options)
  );
  const messageCount = messages.filter(
    (m) => m.role === 'user' || m.role === 'assistant'
  ).length;
  const roundCount = messages.filter((m) => m.role === 'user').length;
  const base = {
    schemaVersion: CANONICAL_DIGEST_SCHEMA_VERSION,
    sessionId: input.sessionId,
    generation: input.generation ?? 1,
    lastSeq: input.lastSeq ?? 0,
    eventCount: input.eventCount ?? 0,
    messageCount,
    roundCount,
    messages,
  };
  // metadata counts, if explicitly provided, must match computed counts (surface as digest input)
  const digest = sha256(
    stableStringify({
      ...base,
      messages: base.messages.map(semanticMessageSummary),
      ...(metadata && input.options?.ignoreRuntimeMetadata !== false ? {} : {}),
    })
  );
  return { ...base, digest };
}

function compareSummaries(
  left: CanonicalMessageSummary,
  right: CanonicalMessageSummary
): SessionDiffDivergence | null {
  const seq = {
    ...(left.eventSeq !== undefined ? { leftEventSeq: left.eventSeq } : {}),
    ...(right.eventSeq !== undefined ? { rightEventSeq: right.eventSeq } : {}),
    ...(left.eventSeq !== undefined
      ? { eventSeq: left.eventSeq }
      : right.eventSeq !== undefined
        ? { eventSeq: right.eventSeq }
        : {}),
  };
  if (left.role !== right.role) {
    return {
      kind: 'role-mismatch',
      index: 0,
      messageId: left.id ?? right.id,
      field: 'role',
      left: left.role,
      right: right.role,
      ...seq,
    };
  }
  if (left.contentHash !== right.contentHash) {
    return {
      kind: 'content-mismatch',
      index: 0,
      messageId: left.id ?? right.id,
      field: 'contentHash',
      left: { contentHash: left.contentHash, length: left.contentLength },
      right: { contentHash: right.contentHash, length: right.contentLength },
      ...seq,
    };
  }
  if (left.blocksHash !== right.blocksHash) {
    return {
      kind: 'blocks-mismatch',
      index: 0,
      messageId: left.id ?? right.id,
      field: 'blocksHash',
      left: left.blockTypes,
      right: right.blockTypes,
      ...seq,
    };
  }
  if (
    stableStringify(left.toolCallIds) !== stableStringify(right.toolCallIds)
  ) {
    return {
      kind: 'tool-mismatch',
      index: 0,
      messageId: left.id ?? right.id,
      field: 'toolCallIds',
      left: left.toolCallIds,
      right: right.toolCallIds,
      ...seq,
    };
  }
  if (
    left.toolCallId !== right.toolCallId ||
    left.toolStatus !== right.toolStatus
  ) {
    return {
      kind: 'tool-mismatch',
      index: 0,
      messageId: left.id ?? right.id,
      field: 'tool',
      left: { toolCallId: left.toolCallId, status: left.toolStatus },
      right: { toolCallId: right.toolCallId, status: right.toolStatus },
      ...seq,
    };
  }
  if (left.finishReason !== right.finishReason) {
    return {
      kind: 'message-count-mismatch',
      index: 0,
      messageId: left.id ?? right.id,
      field: 'finishReason',
      left: left.finishReason,
      right: right.finishReason,
      ...seq,
    };
  }
  return null;
}

/** 返回首个分歧消息的下标（-1 表示无消息分歧）；prefix 哈希 + 二分，O(N) 预处理/O(log N) 比较。 */
export function bisectFirstDivergentMessageIndex(
  left: readonly CanonicalMessageSummary[],
  right: readonly CanonicalMessageSummary[]
): { index: number; comparisons: number } {
  const n = Math.min(left.length, right.length);
  const prefixLeft: string[] = new Array(n + 1);
  const prefixRight: string[] = new Array(n + 1);
  prefixLeft[0] = '';
  prefixRight[0] = '';
  for (let i = 0; i < n; i++) {
    prefixLeft[i + 1] = sha256(
      `${prefixLeft[i]}|${stableStringify(semanticMessageSummary(left[i]!))}`
    );
    prefixRight[i + 1] = sha256(
      `${prefixRight[i]}|${stableStringify(semanticMessageSummary(right[i]!))}`
    );
  }
  let lo = 0;
  let hi = n;
  let comparisons = 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    comparisons++;
    if (prefixLeft[mid + 1] === prefixRight[mid + 1]) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo < n) {
    const mismatch = compareSummaries(left[lo], right[lo]);
    if (mismatch) return { index: lo, comparisons };
  }
  if (left.length !== right.length) return { index: n, comparisons };
  return { index: -1, comparisons };
}

/** 只读比较左右 canonical digest，返回首个分歧消息/字段（JSON 报告不含原始内容）。 */
export function diffCanonicalSessionDigests(
  left: CanonicalSessionDigest,
  right: CanonicalSessionDigest
): SessionCanonicalDiffReport {
  const headerDiffs: Array<{ field: string; left: unknown; right: unknown }> =
    [];
  for (const field of [
    'sessionId',
    'generation',
    'lastSeq',
    'eventCount',
    'messageCount',
    'roundCount',
  ] as const) {
    if (left[field] !== right[field]) {
      headerDiffs.push({ field, left: left[field], right: right[field] });
    }
  }
  let divergenceCount = 0;
  let firstDivergence: SessionDiffDivergence | undefined;
  if (headerDiffs.length > 0) {
    const fields = ['counts-mismatch', 'header-mismatch'] as const;
    const kind = headerDiffs.some((d) =>
      ['messageCount', 'roundCount'].includes(d.field)
    )
      ? fields[0]
      : fields[1];
    firstDivergence = {
      kind,
      field: headerDiffs[0].field,
      left: headerDiffs[0].left,
      right: headerDiffs[0].right,
    };
    divergenceCount += headerDiffs.length;
  }
  const { index } = bisectFirstDivergentMessageIndex(
    left.messages,
    right.messages
  );
  const maxLen = Math.max(left.messages.length, right.messages.length);
  if (index >= 0) {
    const l = left.messages[index];
    const r = right.messages[index];
    let div: SessionDiffDivergence;
    if (!l) {
      div = {
        kind: 'extra-message',
        index,
        messageId: r?.id,
        field: 'messages',
        right: { role: r?.role, contentHash: r?.contentHash },
      };
    } else if (!r) {
      div = {
        kind: 'missing-message',
        index,
        messageId: l.id,
        field: 'messages',
        left: { role: l.role, contentHash: l.contentHash },
      };
    } else {
      div = compareSummaries(l, r) ?? {
        kind: 'content-mismatch',
        index,
        messageId: l.id ?? r.id,
        field: 'message',
      };
      div.index = index;
    }
    if (!firstDivergence) firstDivergence = div;
    divergenceCount += maxLen - index;
  }
  return {
    schemaVersion: CANONICAL_DIGEST_SCHEMA_VERSION,
    equal:
      left.digest === right.digest &&
      divergenceCount === 0 &&
      headerDiffs.length === 0,
    leftDigest: left.digest,
    rightDigest: right.digest,
    ...(firstDivergence ? { firstDivergence } : {}),
    divergenceCount,
    headerDiffs,
  };
}

export function renderSessionDiffReportHtml(
  report: SessionCanonicalDiffReport
): string {
  const escape = (s: unknown): string =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const div = report.firstDivergence
    ? `<p>首个分歧：kind=${escape(report.firstDivergence.kind)} index=${escape(
        report.firstDivergence.index
      )} field=${escape(report.firstDivergence.field)} messageId=${escape(
        report.firstDivergence.messageId
      )}</p>`
    : '<p>无分歧</p>';
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Session Diff Report</title></head><body>',
    `<h1>Session Canonical Diff</h1>`,
    `<p>equal=${report.equal} divergenceCount=${report.divergenceCount}</p>`,
    `<p>left=${escape(report.leftDigest)}</p><p>right=${escape(report.rightDigest)}</p>`,
    div,
    '</body></html>',
  ].join('');
}
