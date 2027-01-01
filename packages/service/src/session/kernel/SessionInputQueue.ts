import type { LiriEvent } from '../types/events';

export const SESSION_INPUT_STATUS = {
  queued: 'queued',
  admitted: 'admitted',
  canceled: 'canceled',
} as const;

export type SessionInputStatus =
  (typeof SESSION_INPUT_STATUS)[keyof typeof SESSION_INPUT_STATUS];

export interface QueuedSessionInput {
  inputId: string;
  text: string;
  source: string;
  status: SessionInputStatus;
  createdAt: number;
  seq: number;
  admittedSeq?: number;
  idempotencyKey?: string;
  /** 2026-12-25：队列顺序（缺省按 seq）；reorder/start 可调整 */
  order?: number;
}

const VALID_STATUSES: ReadonlySet<string> = new Set(
  Object.values(SESSION_INPUT_STATUS)
);
const VALID_QUEUE_OPERATIONS: ReadonlySet<string> = new Set([
  'update',
  'reorder',
  'start',
]);

export function validateQueueTransition(
  previous: SessionInputStatus | undefined,
  next: SessionInputStatus,
  operation?: string
): boolean {
  if (next === SESSION_INPUT_STATUS.queued) {
    if (previous === undefined) return true;
    return (
      previous === SESSION_INPUT_STATUS.queued &&
      operation !== undefined &&
      VALID_QUEUE_OPERATIONS.has(operation)
    );
  }
  if (previous !== SESSION_INPUT_STATUS.queued) return false;
  return (
    next === SESSION_INPUT_STATUS.admitted ||
    next === SESSION_INPUT_STATUS.canceled
  );
}

/**
 * 从事件日志派生持久化输入队列（可删除可重建，不另存事实源）。
 * 只有带 inputId/status 的 context/steering 才是队列记录；旧即时 steering 事件保持原语义。
 */
export function deriveSessionInputQueue(
  events: readonly LiriEvent[]
): QueuedSessionInput[] {
  const byId = new Map<string, QueuedSessionInput>();
  for (const ev of events) {
    if (ev.type !== 'context/steering') continue;
    const data = (ev.data ?? {}) as Record<string, unknown>;
    const inputId = typeof data.inputId === 'string' ? data.inputId : '';
    const statusRaw = typeof data.status === 'string' ? data.status : '';
    if (!inputId || !VALID_STATUSES.has(statusRaw)) continue;
    // 2026-12-26：工作目录模型通知走 durable steering，但不属于用户输入队列
    if (
      data.source === 'workspace' ||
      inputId.startsWith('workspace_notice_')
    ) {
      continue;
    }
    const status = statusRaw as SessionInputStatus;
    const operation =
      typeof data.operation === 'string' &&
      VALID_QUEUE_OPERATIONS.has(data.operation)
        ? data.operation
        : undefined;
    const existing = byId.get(inputId);
    if (!validateQueueTransition(existing?.status, status, operation)) continue;
    const text =
      typeof data.message === 'string' ? data.message : (existing?.text ?? '');
    const source =
      typeof data.source === 'string'
        ? data.source
        : (existing?.source ?? 'user');
    const createdAt =
      typeof data.createdAt === 'number'
        ? data.createdAt
        : (existing?.createdAt ?? ev.time);
    const order =
      typeof data.order === 'number' &&
      Number.isFinite(data.order) &&
      Number.isInteger(data.order)
        ? data.order
        : existing?.order;
    byId.set(inputId, {
      inputId,
      text,
      source,
      status,
      createdAt,
      seq: existing?.seq ?? ev.seq,
      ...(status === SESSION_INPUT_STATUS.admitted
        ? { admittedSeq: ev.seq }
        : existing?.admittedSeq !== undefined
          ? { admittedSeq: existing.admittedSeq }
          : {}),
      ...(typeof data.idempotencyKey === 'string'
        ? { idempotencyKey: data.idempotencyKey }
        : existing?.idempotencyKey
          ? { idempotencyKey: existing.idempotencyKey }
          : {}),
      ...(order !== undefined ? { order } : {}),
    });
  }
  return [...byId.values()].sort(
    (a, b) => (a.order ?? a.seq) - (b.order ?? b.seq) || a.seq - b.seq
  );
}

export interface SessionQueueEventsReader {
  getSessionEvents(
    sessionId: string,
    query?: { fromSeq?: number; types?: Array<string>; limit?: number }
  ): Promise<{
    events: LiriEvent[];
    hasMore?: boolean;
    tailSeq?: number;
  }>;
}

/**
 * 2026-12-27 Issue #634：按 context/steering 类型分页读取队列事件。
 * 长会话下一次性 getSessionEvents(limit=1e9) 会被 legacy 10000 条窗口截断，
 * 导致近期 queued 输入不可见；此处在匹配事件上从 fromSeq 递增翻页。
 */
export async function readSessionQueueEvents(
  reader: SessionQueueEventsReader,
  sessionId: string
): Promise<LiriEvent[]> {
  const events: LiriEvent[] = [];
  let fromSeq = 1;
  for (let page = 0; page < 1000; page++) {
    const result = await reader.getSessionEvents(sessionId, {
      fromSeq,
      types: ['context/steering'],
      limit: 10000,
    });
    const batch = result.events ?? [];
    if (batch.length === 0) break;
    events.push(...batch);
    const lastSeq = batch[batch.length - 1]!.seq;
    if (result.hasMore === false) break;
    if (batch.length < 10000 && result.hasMore !== true) break;
    const nextFrom = lastSeq + 1;
    if (nextFrom <= fromSeq) break;
    fromSeq = nextFrom;
  }
  return events;
}

/** 2026-12-26（Codex MAX_QUEUE_ITEMS=100）：单会话待消费输入上限 */
export const MAX_SESSION_INPUT_QUEUE_ITEMS = 100;

export function countQueuedSessionInputs(events: readonly LiriEvent[]): number {
  // 2026-12-27 Issue #570（对标 Codex MAX_QUEUE_ITEMS）：只统计当前 queued；
  // admitted/canceled 是历史终态，不得占用队列容量（否则累计 100 条后永久 queue_full）。
  return deriveSessionInputQueue(events).filter(
    (item) => item.status === SESSION_INPUT_STATUS.queued
  ).length;
}

export function planSessionInputEnqueue(
  events: readonly LiriEvent[],
  limit: number = MAX_SESSION_INPUT_QUEUE_ITEMS
):
  | { ok: true; queued: number; limit: number }
  | {
      ok: false;
      reason: 'queue_full';
      queued: number;
      limit: number;
    } {
  const queued = countQueuedSessionInputs(events);
  const effectiveLimit =
    Number.isInteger(limit) && limit > 0
      ? limit
      : MAX_SESSION_INPUT_QUEUE_ITEMS;
  if (queued >= effectiveLimit) {
    return {
      ok: false,
      reason: 'queue_full',
      queued,
      limit: effectiveLimit,
    };
  }
  return { ok: true, queued, limit: effectiveLimit };
}

export function nextQueuedInput(
  events: readonly LiriEvent[]
): QueuedSessionInput | null {
  return (
    deriveSessionInputQueue(events).find(
      (item) => item.status === SESSION_INPUT_STATUS.queued
    ) ?? null
  );
}

export function findQueuedInputByIdempotencyKey(
  events: readonly LiriEvent[],
  idempotencyKey: string
): QueuedSessionInput | null {
  const matches = deriveSessionInputQueue(events).filter(
    (item) => item.idempotencyKey === idempotencyKey
  );
  if (matches.length === 0) return null;
  // #2868：同一幂等键可能存在「旧 admitted 记录 + 启动失败重入队的新 queued 记录」；
  // 优先返回新的 queued 项（同状态取最新 seq），避免旧 admitted 遮蔽重试输入。
  const queued = matches.filter(
    (item) => item.status === SESSION_INPUT_STATUS.queued
  );
  if (queued.length > 0) {
    return queued.reduce((latest, item) =>
      item.seq >= latest.seq ? item : latest
    );
  }
  return matches.reduce((latest, item) =>
    item.seq >= latest.seq ? item : latest
  );
}

export type QueueOperationFailure =
  | 'not_found'
  | 'not_queued'
  | 'invalid_order';

export function planSessionInputUpdate(
  events: readonly LiriEvent[],
  inputId: string,
  text: string
):
  | { ok: true; item: QueuedSessionInput; data: Record<string, unknown> }
  | { ok: false; reason: QueueOperationFailure } {
  const trimmed = text.trim();
  const item = deriveSessionInputQueue(events).find(
    (i) => i.inputId === inputId
  );
  if (!item) return { ok: false, reason: 'not_found' };
  if (item.status !== SESSION_INPUT_STATUS.queued) {
    return { ok: false, reason: 'not_queued' };
  }
  if (trimmed.length === 0) return { ok: false, reason: 'invalid_order' };
  return {
    ok: true,
    item,
    data: {
      message: trimmed,
      text: trimmed,
      source: item.source,
      inputId: item.inputId,
      status: SESSION_INPUT_STATUS.queued,
      operation: 'update',
      createdAt: item.createdAt,
      ...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}),
      ...(item.order !== undefined ? { order: item.order } : {}),
    },
  };
}

export function planSessionInputReorder(
  events: readonly LiriEvent[],
  inputIds: readonly string[]
):
  | {
      ok: true;
      items: QueuedSessionInput[];
      updates: Array<{ inputId: string; order: number }>;
    }
  | { ok: false; reason: QueueOperationFailure } {
  const queued = deriveSessionInputQueue(events).filter(
    (item) => item.status === SESSION_INPUT_STATUS.queued
  );
  const queuedIds = new Set(queued.map((item) => item.inputId));
  const unique = new Set(inputIds);
  if (
    inputIds.length !== queued.length ||
    unique.size !== inputIds.length ||
    inputIds.some((id) => !queuedIds.has(id))
  ) {
    return { ok: false, reason: 'invalid_order' };
  }
  return {
    ok: true,
    items: queued,
    updates: inputIds.map((inputId, index) => ({ inputId, order: index })),
  };
}

export function planSessionInputStart(
  events: readonly LiriEvent[],
  inputId: string
):
  | { ok: true; item: QueuedSessionInput; queued: QueuedSessionInput[] }
  | { ok: false; reason: QueueOperationFailure } {
  const all = deriveSessionInputQueue(events);
  const item = all.find((i) => i.inputId === inputId);
  if (!item) return { ok: false, reason: 'not_found' };
  if (item.status !== SESSION_INPUT_STATUS.queued) {
    return { ok: false, reason: 'not_queued' };
  }
  return {
    ok: true,
    item,
    queued: all.filter(
      (i) => i.status === SESSION_INPUT_STATUS.queued && i.inputId !== inputId
    ),
  };
}
