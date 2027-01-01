/**
 * sidechat 生命周期策略（2026-12-27 Phase 38，对标 DSH client-ui-sidechat）
 *
 * - 禁止 sidechat 作为来源再次创建 sidechat（拒绝嵌套）；
 * - 默认标题按父会话下未归档 sidechat 数量递增：`侧边对话` / `侧边对话 (1)` / …；
 * - fork 时取消继承自父会话的 queued 输入（避免侧会话首轮消费父输入）。
 */
import type { LiriEvent } from '../types/events';
import {
  deriveSessionInputQueue,
  SESSION_INPUT_STATUS,
} from '../kernel/SessionInputQueue';

export interface SideChatQueueCleanupEvent {
  type: 'context/steering';
  data: Record<string, unknown>;
}

export interface SideChatTodoCleanupEvent {
  type: 'assistant/todo';
  data: Record<string, unknown>;
}

/** 2026-12-27 Issue #388：sidechat 分支后表示“已被使用”的事件类型（清理/标题事件不计） */
const SIDE_CHAT_USAGE_EVENT_TYPES: ReadonlySet<LiriEvent['type']> = new Set([
  'turn/start',
  'user/message',
  'context/compaction',
  'assistant/text',
  'assistant/text-batch',
  'assistant/tool_call',
  'assistant/thinking',
  'tool/result',
]);

/** 2026-12-27 Issue #1234：分支后 usage 事件判定（含排队中的用户 steering，排除清理/workspace 通知） */
function isSideChatUsageEvent(event: LiriEvent): boolean {
  if (SIDE_CHAT_USAGE_EVENT_TYPES.has(event.type)) return true;
  if (event.type !== 'context/steering') return false;
  const data = (event.data ?? {}) as {
    status?: unknown;
    source?: unknown;
    inputId?: unknown;
  };
  if (data.status === 'canceled') return false;
  if (data.source === 'workspace') return false;
  if (
    typeof data.inputId === 'string' &&
    data.inputId.startsWith('workspace_notice_')
  ) {
    return false;
  }
  return true;
}

/** 分支后（seq > seedLength）没有任何 usage 事件 ⇒ 未使用，可静默归档（DSH archiveUnused） */
export function isSideChatUnused(
  events: readonly LiriEvent[],
  seedLength: number
): boolean {
  const seed = Number.isFinite(seedLength) && seedLength > 0 ? seedLength : 0;
  return !events.some(
    (event) => event.seq > seed && isSideChatUsageEvent(event)
  );
}

const SIDE_CHAT_USAGE_QUERY_TYPES: string[] = [
  ...SIDE_CHAT_USAGE_EVENT_TYPES,
  'context/steering',
];

/**
 * #2882：按需小页查询 seed 之后是否存在 usage 事件，发现命中即停止；
 * 只读取 usage 相关类型，避免为每个 sibling 全量读取事件日志。
 */
export async function hasSideChatUsageAfterSeed(
  reader: {
    getSessionEvents(
      sessionId: string,
      query?: { fromSeq?: number; limit?: number; types?: string[] }
    ): Promise<{ events: LiriEvent[] }>;
  },
  sessionId: string,
  seedLength: number
): Promise<boolean> {
  const seed = Number.isFinite(seedLength) && seedLength > 0 ? seedLength : 0;
  const pageSize = 100;
  let fromSeq = seed + 1;
  for (let page = 0; page < 1000; page += 1) {
    const { events } = await reader.getSessionEvents(sessionId, {
      fromSeq,
      types: SIDE_CHAT_USAGE_QUERY_TYPES,
      limit: pageSize,
    });
    if (!events || events.length === 0) return false;
    if (
      events.some((event) => event.seq > seed && isSideChatUsageEvent(event))
    ) {
      return true;
    }
    const lastSeq = events[events.length - 1]?.seq;
    if (typeof lastSeq !== 'number' || lastSeq < fromSeq) return false;
    fromSeq = lastSeq + 1;
    if (events.length < pageSize) return false;
  }
  return false;
}

/** 2026-12-27 Issue #63：为 sidechat 子会话生成“取消继承 queued 输入”事件 */
export function buildSideChatQueueCleanupEvents(
  prefixEvents: readonly LiriEvent[]
): SideChatQueueCleanupEvent[] {
  const queued = deriveSessionInputQueue(prefixEvents).filter(
    (item) => item.status === SESSION_INPUT_STATUS.queued
  );
  return queued.map((item) => ({
    type: 'context/steering',
    data: {
      text: item.text,
      message: item.text,
      source: item.source,
      inputId: item.inputId,
      status: SESSION_INPUT_STATUS.canceled,
      createdAt: item.createdAt,
      ...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}),
      ...(item.order !== undefined ? { order: item.order } : {}),
    },
  }));
}

/**
 * 2026-12-27 Issue #74（对标 DSH sidechat fork.ts dropInheritedState）：
 * 若父前缀存在任务卡，生成同 title/planId 的空任务卡事件清除侧会话继承状态。
 */
export function buildSideChatTodoCleanupEvents(
  prefixEvents: readonly LiriEvent[]
): SideChatTodoCleanupEvent[] {
  let latestTodo: LiriEvent | undefined;
  for (let i = prefixEvents.length - 1; i >= 0; i--) {
    const event = prefixEvents[i]!;
    if (event.type === 'assistant/todo') {
      latestTodo = event;
      break;
    }
  }
  if (!latestTodo) return [];
  const data = latestTodo.data as {
    action?: unknown;
    taskCard?: {
      title?: unknown;
      planId?: unknown;
      tasks?: unknown;
    };
  };
  const tasks = Array.isArray(data.taskCard?.tasks) ? data.taskCard.tasks : [];
  if (tasks.length === 0) return [];
  const title =
    typeof data.taskCard?.title === 'string' &&
    data.taskCard.title.trim() !== ''
      ? data.taskCard.title
      : '任务';
  const planId =
    typeof data.taskCard?.planId === 'string' && data.taskCard.planId !== ''
      ? data.taskCard.planId
      : undefined;
  return [
    {
      type: 'assistant/todo',
      data: {
        action: 'write',
        taskCard: {
          title,
          status: 'done',
          tasks: [],
          ...(planId ? { planId } : {}),
        },
      },
    },
  ];
}

export function canUseSessionAsSideChatSource(
  source: { metadata?: unknown } | null | undefined
): boolean {
  if (!source) return false;
  const metadata = source.metadata as Record<string, unknown> | undefined;
  return metadata?.['sideChat'] !== true;
}

export interface SideChatTitleCandidate {
  id?: string;
  title?: string;
  /** 2026-12-28 Issue #1686：空白未使用侧会话不占标题序号（未提供视为已使用） */
  used?: boolean;
  metadata?: unknown;
}

export function nextSideChatTitle(params: {
  sourceId: string;
  sessions: ReadonlyArray<SideChatTitleCandidate>;
  titlePrefix?: string;
}): string {
  const prefix =
    typeof params.titlePrefix === 'string' && params.titlePrefix.trim() !== ''
      ? params.titlePrefix.trim()
      : '侧边对话';
  const count = params.sessions.filter((session) => {
    const meta = session.metadata as Record<string, unknown> | undefined;
    if (!meta) return false;
    return (
      meta['parentSessionId'] === params.sourceId &&
      meta['sideChat'] === true &&
      !meta['archivedAt'] &&
      session.used !== false
    );
  }).length;
  return count === 0 ? prefix : `${prefix} (${count})`;
}
