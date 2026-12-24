/**
 * 阶段 W5：会话内核只读健康/soak 观测快照。
 *
 * 逐会话只读打开内核事件日志，校验格式可读、seq 连续与事件派生的消息数量，
 * 汇总代际分布与策略状态，供放量前/soak 期间诊断使用；不写任何内核文件。
 */
import { getLogger } from "@openliri/infra/monitoring";
import type { SessionPersistencePort } from "../contracts/sessionPersistenceContract";
import { JsonlSessionPersistence } from "./JsonlSessionPersistence";
import { deriveSessionSurface } from "./SessionSurfaceProjection";
import type { LiriEvent } from "../types/events";
import type { SessionCanaryPolicy } from "./SessionCanaryPolicy";
import {
  kernelMetrics,
  type KernelMetricsSnapshot,
} from "./SessionKernelMetrics";

const logger = getLogger("session:kernel:health");

export interface SessionKernelHealthSession {
  sessionId: string;
  generation: number;
  eventCount: number;
  messageCount: number;
  lastSeq: number;
  seqContiguous: boolean;
  readable: boolean;
  error?: string;
}

export interface SessionKernelHealthReport {
  totalSessions: number;
  readableSessions: number;
  unreadableSessions: number;
  emptySessions: number;
  totalEvents: number;
  totalMessages: number;
  /** generation（字符串键）→ 会话数 */
  generations: Record<string, number>;
  /** 策略 switched 但内核目录缺失的会话（策略与内核数据漂移告警） */
  missingSwitchedSessions: string[];
  /** 策略 disableList 但内核仍存在数据的会话（回退后残留，供清理/诊断） */
  disabledKernelSessions: string[];
  policy?: SessionCanaryPolicy;
  metrics: KernelMetricsSnapshot;
  sessions: SessionKernelHealthSession[];
}

async function inspectSession(
  port: SessionPersistencePort,
  sessionId: string,
): Promise<SessionKernelHealthSession> {
  const base: SessionKernelHealthSession = {
    sessionId,
    generation: 0,
    eventCount: 0,
    messageCount: 0,
    lastSeq: 0,
    seqContiguous: true,
    readable: false,
  };
  try {
    const reader = await port.openReadOnly(sessionId);
    const events: LiriEvent[] = [];
    try {
      for await (const event of reader.readAll()) events.push(event);
    } finally {
      await reader.close();
    }
    let seqContiguous = true;
    let lastSeq = 0;
    for (let i = 0; i < events.length; i++) {
      const expected = i + 1;
      if (events[i].seq !== expected) seqContiguous = false;
      if (events[i].seq > lastSeq) lastSeq = events[i].seq;
    }
    const messages = deriveSessionSurface(events).messages;
    return {
      ...base,
      generation: reader.generation,
      eventCount: events.length,
      messageCount: messages.length,
      lastSeq,
      seqContiguous,
      readable: true,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("内核健康检查：会话不可读", {
      sessionId,
      error: message,
    });
    return { ...base, error: message };
  }
}

export async function buildSessionKernelHealthReport(options: {
  kernelSessionsDir: string;
  /** 可选：允许注入已构造端口（测试/复用） */
  port?: SessionPersistencePort;
  policy?: SessionCanaryPolicy;
}): Promise<SessionKernelHealthReport> {
  const port =
    options.port ?? new JsonlSessionPersistence(options.kernelSessionsDir);
  const listed = await port.list();
  const sessions: SessionKernelHealthSession[] = [];
  for (const item of listed) {
    sessions.push(await inspectSession(port, item.sessionId));
  }
  sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));

  const generations: Record<string, number> = {};
  let totalEvents = 0;
  let totalMessages = 0;
  let readableSessions = 0;
  let emptySessions = 0;
  for (const session of sessions) {
    if (session.readable) readableSessions += 1;
    if (session.eventCount === 0) emptySessions += 1;
    totalEvents += session.eventCount;
    totalMessages += session.messageCount;
    const key = String(session.generation);
    generations[key] = (generations[key] ?? 0) + 1;
  }
  const listedIds = new Set(sessions.map((session) => session.sessionId));
  const missingSwitchedSessions = options.policy
    ? options.policy.switched.filter((id) => !listedIds.has(id))
    : [];
  const disabledKernelSessions = options.policy
    ? options.policy.disableList.filter((id) => listedIds.has(id))
    : [];
  return {
    totalSessions: sessions.length,
    readableSessions,
    unreadableSessions: sessions.length - readableSessions,
    emptySessions,
    totalEvents,
    totalMessages,
    generations,
    missingSwitchedSessions,
    disabledKernelSessions,
    ...(options.policy ? { policy: options.policy } : {}),
    metrics: kernelMetrics.snapshot(),
    sessions,
  };
}
