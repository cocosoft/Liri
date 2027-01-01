/**
 * Phase 1：Host-wide `session/control` 控制流（baseline + 增量帧）。
 *
 * 目标：侧栏/任务中心/全局状态条不再依赖「本页是否恰好持有本地流控制器」，
 * 而是消费 daemon 权威运行态（streaming / attachable / runId / status / 待审批）。
 *
 * 单一事实源：
 * - streaming：`ChatManager.isSessionStreaming(sessionId)`
 * - attachable / run 摘要：`streamAttachHub.getAttachRunStatus(sessionId)`
 * - 持久化状态/标题/更新时间：会话网关（baseline 优先读轻量投影）
 */
import { randomUUID } from 'crypto';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { getLogger } from '@openliri/infra/monitoring';
import {
  broadcastEvent,
  onSseBroadcast,
  setSessionControlBaselineProvider,
} from '../LocalHTTPServiceSSE';
import {
  getAttachRunStatus,
  hasAttachableRun,
  listAttachRunSessionIds,
  onRunLifecycle,
} from './streamAttachHub';

const logger = getLogger('http:chat:session-control');

export interface SessionControlEntry {
  sessionId: string;
  status: string | null;
  title?: string;
  updatedAt?: string | number;
  streaming: boolean;
  attachable: boolean;
  pendingApproval: boolean;
  runId?: string;
  lastSeq?: number;
  ended?: boolean;
  terminalStatus?: string;
  terminationReason?: string;
  revision: number;
}

interface SessionControlLiteInfo {
  id: string;
  title?: string;
  status?: string;
  updatedAt?: string | number;
}

/** 控制态数据源（生产默认走 CoreAPI；单测可注入） */
export interface SessionControlSource {
  listLiteSessions: () => Promise<SessionControlLiteInfo[]>;
  getSession: (sessionId: string) => Promise<{
    status?: string;
    title?: string;
    updatedAt?: string | number;
  } | null>;
  isSessionStreaming: (sessionId: string) => boolean;
  getActiveStreamSessionIds: () => string[];
}

function defaultSource(): SessionControlSource {
  const coreAPI = getCoreAPI();
  const chatManager = coreAPI.chatManager;
  return {
    listLiteSessions: () => coreAPI.listLiteSessions(),
    getSession: async (sessionId) => {
      const stored = await chatManager
        ?.getSessionGateway()
        .getSession(sessionId);
      return stored
        ? {
            ...(stored.status !== undefined ? { status: stored.status } : {}),
            ...(stored.title !== undefined ? { title: stored.title } : {}),
            ...(stored.updatedAt !== undefined
              ? { updatedAt: stored.updatedAt }
              : {}),
          }
        : null;
    },
    isSessionStreaming: (sessionId) =>
      chatManager?.isSessionStreaming(sessionId) ?? false,
    getActiveStreamSessionIds: () =>
      chatManager?.getActiveStreamSessionIds?.() ?? [],
  };
}

/** daemon 本次启动的控制流纪元：客户端据此在重启后丢弃旧 revision 状态 */
const controlEpoch = randomUUID();
let revision = 0;
let initialized = false;
const chains = new Map<string, Promise<void>>();

function runtimeFields(
  sessionId: string,
  source: SessionControlSource
): Pick<
  SessionControlEntry,
  | 'streaming'
  | 'attachable'
  | 'pendingApproval'
  | 'runId'
  | 'lastSeq'
  | 'ended'
  | 'terminalStatus'
  | 'terminationReason'
> {
  const attach = getAttachRunStatus(sessionId);
  const attachable = hasAttachableRun(sessionId);
  return {
    // HTTP 流在 beginRun 时即已运行，但 abortController 稍后才登记：
    // 活跃 attach run 同样代表执行中，避免控制流短暂误报 streaming=false。
    streaming: source.isSessionStreaming(sessionId) || attachable,
    attachable,
    pendingApproval: false,
    ...(attach
      ? {
          runId: attach.runId,
          lastSeq: attach.lastSeq,
          ended: attach.ended,
          ...(attach.terminalStatus
            ? { terminalStatus: attach.terminalStatus }
            : {}),
          ...(attach.terminationReason
            ? { terminationReason: attach.terminationReason }
            : {}),
        }
      : {}),
  };
}

async function buildEntry(
  sessionId: string,
  source: SessionControlSource,
  known?: SessionControlLiteInfo,
  entryRevision = revision
): Promise<SessionControlEntry> {
  let status: string | null = known?.status ?? null;
  let title = known?.title;
  let updatedAt = known?.updatedAt;
  if (!known) {
    try {
      const stored = await source.getSession(sessionId);
      if (stored) {
        status = stored.status ?? null;
        title = stored.title;
        updatedAt = stored.updatedAt;
      }
    } catch (err) {
      logger.warn('session/control 读取会话元数据失败', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const runtime = runtimeFields(sessionId, source);
  return {
    sessionId,
    status,
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...runtime,
    pendingApproval: status === 'requires_action',
    revision: entryRevision,
  };
}

/** 构建全量 baseline（所有轻量会话摘要 + 活跃 run/stream 会话合并） */
export async function buildSessionControlBaseline(
  source: SessionControlSource = defaultSource()
): Promise<Record<string, unknown>> {
  const baselineRevision = ++revision;
  let lite: SessionControlLiteInfo[] = [];
  try {
    lite = await source.listLiteSessions();
  } catch (err) {
    logger.warn('session/control baseline 读取轻量会话列表失败', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const liteIds = new Set(lite.map((item) => item.id));
  const entries = new Map<string, SessionControlLiteInfo>();
  for (const item of lite) {
    entries.set(item.id, item);
  }
  for (const sid of [
    ...source.getActiveStreamSessionIds(),
    ...listAttachRunSessionIds(),
  ]) {
    if (!entries.has(sid)) entries.set(sid, { id: sid });
  }
  const sessions = await Promise.all(
    [...entries.values()].map((info) =>
      buildEntry(
        info.id,
        source,
        liteIds.has(info.id) ? info : undefined,
        baselineRevision
      )
    )
  );
  return {
    frame: 'baseline',
    epoch: controlEpoch,
    revision: baselineRevision,
    sessions,
    ts: Date.now(),
  };
}

async function broadcastUpdate(
  sessionId: string,
  source: SessionControlSource
): Promise<void> {
  const entryRevision = ++revision;
  const entry = await buildEntry(sessionId, source, undefined, entryRevision);
  broadcastEvent('session:control', {
    frame: 'update',
    epoch: controlEpoch,
    session: entry,
  });
}

function broadcastRemove(sessionId: string): void {
  const entryRevision = ++revision;
  broadcastEvent('session:control', {
    frame: 'remove',
    epoch: controlEpoch,
    sessionId,
    revision: entryRevision,
  });
}

/**
 * 通知某个会话控制态已变化。
 * 按 sessionId 串行执行，避免快速 start/end 的异步构建乱序覆盖。
 */
const pendingNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingNotifyOptions = new Map<
  string,
  { remove?: boolean; source?: SessionControlSource }
>();

function enqueueSessionControlNotify(
  sessionId: string,
  options?: { remove?: boolean; source?: SessionControlSource }
): void {
  const remove = options?.remove === true;
  const source = options?.source;
  const prev = chains.get(sessionId) ?? Promise.resolve();
  const next = prev
    .catch(() => {
      /* 上一次通知失败不阻断后续通知 */
    })
    .then(async () => {
      if (remove) {
        broadcastRemove(sessionId);
      } else {
        await broadcastUpdate(sessionId, source ?? defaultSource());
      }
    });
  chains.set(sessionId, next);
  void next.finally(() => {
    if (chains.get(sessionId) === next) chains.delete(sessionId);
  });
}

export function notifySessionControl(
  sessionId: string,
  options?: { remove?: boolean; source?: SessionControlSource }
): void {
  if (!sessionId) return;
  // #2851：同一会话短窗口内的刷新事件合并为一个控制帧，避免 inbox/meta 高频事件放大磁盘读/SSE
  const previous = pendingNotifyOptions.get(sessionId);
  pendingNotifyOptions.set(sessionId, {
    remove: previous?.remove === true || options?.remove === true,
    source: options?.source ?? previous?.source,
  });
  const existingTimer = pendingNotifyTimers.get(sessionId);
  if (existingTimer) clearTimeout(existingTimer);
  const timer = setTimeout(() => {
    pendingNotifyTimers.delete(sessionId);
    const merged = pendingNotifyOptions.get(sessionId);
    pendingNotifyOptions.delete(sessionId);
    enqueueSessionControlNotify(sessionId, merged);
  }, 120);
  (timer as unknown as { unref?: () => void }).unref?.();
  pendingNotifyTimers.set(sessionId, timer);
}

/** 测试/关闭前等待全部控制态增量广播完成 */
export async function flushSessionControlPending(): Promise<void> {
  for (const [sessionId, timer] of [...pendingNotifyTimers]) {
    clearTimeout(timer);
    pendingNotifyTimers.delete(sessionId);
    const merged = pendingNotifyOptions.get(sessionId);
    pendingNotifyOptions.delete(sessionId);
    enqueueSessionControlNotify(sessionId, merged);
  }
  await Promise.allSettled([...chains.values()]);
}

const REFRESH_EVENTS = new Set([
  'session:resumed',
  'session:continued',
  'session:approval_expired',
  'session:meta_updated',
  'session:created',
  'inbox:new',
  'inbox:update',
]);

const REMOVE_EVENTS = new Set(['session:deleted']);

/** 幂等初始化：注册 baseline 提供者、run 生命周期监听与会话事件广播监听 */
export function ensureSessionControlInitialized(): void {
  if (initialized) return;
  initialized = true;
  setSessionControlBaselineProvider(() => buildSessionControlBaseline());
  onRunLifecycle((sessionId, phase) => {
    if (phase === 'start' || phase === 'end') {
      notifySessionControl(sessionId);
    }
  });
  onSseBroadcast((event, data) => {
    if (event === 'session:control') return;
    if (event === 'session:cleared') {
      // #2848：清空广播携带被清空 sessionIds ⇒ 逐条发送 remove 帧，避免控制态条目残留
      const ids = Array.isArray(data.sessionIds)
        ? data.sessionIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0
          )
        : typeof data.sessionId === 'string' && data.sessionId
          ? [data.sessionId]
          : [];
      for (const id of ids) {
        notifySessionControl(id, { remove: true });
      }
      return;
    }
    const rawId =
      typeof data.sessionId === 'string'
        ? data.sessionId
        : typeof data.id === 'string'
          ? data.id
          : '';
    if (!rawId) return;
    if (REMOVE_EVENTS.has(event)) {
      notifySessionControl(rawId, { remove: true });
    } else if (REFRESH_EVENTS.has(event)) {
      notifySessionControl(rawId);
    }
  });
}

/** 测试用：重置执行器内部状态（不重置 LocalHTTPServiceSSE 的已注册 provider） */
export function __resetSessionControlForTest(): void {
  for (const timer of pendingNotifyTimers.values()) clearTimeout(timer);
  pendingNotifyTimers.clear();
  pendingNotifyOptions.clear();
  chains.clear();
  revision = 0;
}
