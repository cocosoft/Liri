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
}

const VALID_STATUSES: ReadonlySet<string> = new Set(
  Object.values(SESSION_INPUT_STATUS)
);

export function validateQueueTransition(
  previous: SessionInputStatus | undefined,
  next: SessionInputStatus
): boolean {
  if (next === SESSION_INPUT_STATUS.queued) {
    return previous === undefined;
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
    const status = statusRaw as SessionInputStatus;
    const existing = byId.get(inputId);
    if (!validateQueueTransition(existing?.status, status)) continue;
    const text =
      typeof data.message === 'string'
        ? data.message
        : (existing?.text ?? '');
    const source =
      typeof data.source === 'string'
        ? data.source
        : (existing?.source ?? 'user');
    const createdAt =
      typeof data.createdAt === 'number'
        ? data.createdAt
        : (existing?.createdAt ?? ev.time);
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
    });
  }
  return [...byId.values()];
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
  return (
    deriveSessionInputQueue(events).find(
      (item) => item.idempotencyKey === idempotencyKey
    ) ?? null
  );
}
