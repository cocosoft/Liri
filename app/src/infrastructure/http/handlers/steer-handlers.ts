/**
 * Steering HTTP 端点 — POST /v1/sessions/:id/steer
 *
 * Phase 3: 在 Agent 运行中注入新消息，不中断当前工具执行。
 */
import type http from 'http';
import {
  sendApiError,
  sendError,
  readRequestBody,
  type HandlerCtx,
} from './handler-utils';
import { tryParseJson } from './session-handlers-utils';
import { getLogger } from '@openliri/infra/monitoring';
import {
  findQueuedInputByIdempotencyKey,
  planSessionInputEnqueue,
  readSessionQueueEvents,
} from '@modules/session/kernel/SessionInputQueue';

const logger = getLogger('http:steer');

/** Steering 安全过滤器 */
const STEERING_FILTER = {
  maxLength: 2000,
  blockedPatterns: [/system:\s*/i, /<\|im_start\|>/i],
  maxPerSecond: 1,
  maxPerMinute: 5,
};

const rateLog: Map<string, number[]> = new Map();
let lastRateSweep = 0;

/**
 * 检查频率限制（只统计有效请求；调用时机在入参校验之后）
 */
function checkRateLimit(sessionId: string): boolean {
  const now = Date.now();
  // 回收长期不活跃的会话条目，避免 rateLog 无限增长
  if (now - lastRateSweep > 60_000) {
    lastRateSweep = now;
    for (const [key, stamps] of rateLog) {
      const last = stamps[stamps.length - 1] ?? 0;
      if (now - last >= 60_000) rateLog.delete(key);
    }
  }
  const timestamps = rateLog.get(sessionId) ?? [];
  const recent = timestamps.filter((t) => now - t < 60_000);
  if (recent.length >= STEERING_FILTER.maxPerMinute) return false;

  const lastSecond = recent.filter((t) => now - t < 1000);
  if (lastSecond.length >= STEERING_FILTER.maxPerSecond) return false;

  recent.push(now);
  rateLog.set(sessionId, recent);
  return true;
}

/** POST /v1/sessions/:id/steer */
const injectedSteeringKeys = new WeakMap<object, Set<string>>();
function getInjectedSteeringKeys(loop: object): Set<string> {
  let set = injectedSteeringKeys.get(loop);
  if (!set) {
    set = new Set<string>();
    injectedSteeringKeys.set(loop, set);
  }
  return set;
}

// #2875：同一会话的 durable steer 临界区串行化（幂等判重 + 容量检查 + 写事件原子化）
const steerSessionChains = new Map<string, Promise<void>>();
async function withSteerSessionLock<T>(
  sessionId: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = steerSessionChains.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  steerSessionChains.set(sessionId, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (steerSessionChains.get(sessionId) === tail) {
      steerSessionChains.delete(sessionId);
    }
  }
}

export async function handleSteerSession(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _ctx: HandlerCtx,
  sessionId: string
): Promise<void> {
  try {
    const bodyStr = await readRequestBody(req);
    const body = bodyStr ? tryParseJson(bodyStr) : {};
    if (!body) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'Invalid JSON body',
      });
      return;
    }
    const rawMessage = typeof body.message === 'string' ? body.message : '';

    if (!rawMessage || rawMessage.trim().length === 0) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'Missing message',
      });
      return;
    }

    if (rawMessage.length > STEERING_FILTER.maxLength) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: `Message too long (max ${STEERING_FILTER.maxLength} chars)`,
      });
      return;
    }

    // 安全过滤
    for (const pattern of STEERING_FILTER.blockedPatterns) {
      if (pattern.test(rawMessage)) {
        sendApiError(res, {
          status: 400,
          code: 'bad_request',
          message: 'Message contains blocked content',
          details: { pattern: pattern.source },
        });
        return;
      }
    }

    // 注入 steering 消息到 TAORLoop
    // 2026-09-01 修复（T3.3 遗留）：createChatManager() 创建的是新实例（无运行中
    // TAORLoop），必须通过 getCoreAPI().getChatManager() 获取运行中的单例；
    // TAORLoop 按 sessionId 存于 _taorLoops Map（P0 修复 2026-08-14 按会话隔离）。
    try {
      const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
      const chatManager = getCoreAPI().getChatManager();
      // P1-23：多租户归属校验——当前身份 scoped store 查不到该会话 ⇒ 404（与读/删/停同口径）
      const gateway = (
        chatManager as unknown as {
          getSessionGateway?: () => {
            getSession?: (id: string) => Promise<unknown>;
          };
        }
      ).getSessionGateway?.();
      if (typeof gateway?.getSession === 'function') {
        const persisted = await gateway.getSession(sessionId);
        if (!persisted) {
          sendApiError(res, {
            status: 404,
            code: 'session_not_found',
            message: 'Session not found',
          });
          return;
        }
      }
      const cm = chatManager as unknown as Record<string, unknown>;
      const taorLoops = cm['_taorLoops'] as
        | Map<string, { injectSteering(msg: string, source?: string): void }>
        | undefined;
      // 2026-10-19（源码排查 D2）：扩容续跑实例的缓存键带 `::turnsXn` 后缀 ⇒ 基础键
      // 未命中时按前缀取该会话的变体实例（同会话 steering 语义一致），否则扩容会话恒 503。
      const taorLoop =
        taorLoops?.get(sessionId) ??
        (taorLoops
          ? [...taorLoops.entries()].find(([key]) =>
              key.startsWith(`${sessionId}::turnsX`)
            )?.[1]
          : undefined);
      const idempotencyKey =
        typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
          ? body.idempotencyKey.trim()
          : undefined;
      const respondRateLimited = (): void => {
        sendApiError(res, {
          status: 429,
          code: 'rate_limited',
          message: 'Rate limit exceeded',
          details: {
            maxPerSecond: STEERING_FILTER.maxPerSecond,
            maxPerMinute: STEERING_FILTER.maxPerMinute,
          },
        });
      };
      if (taorLoop?.injectSteering) {
        // #2416/#2841：幂等去重必须早于限流，同 key 重试不消耗配额
        if (idempotencyKey) {
          const injected = getInjectedSteeringKeys(taorLoop);
          if (injected.has(idempotencyKey)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({ queued: true, sessionId, duplicate: true })
            );
            return;
          }
          if (!checkRateLimit(sessionId)) {
            respondRateLimited();
            return;
          }
          injected.add(idempotencyKey);
        } else if (!checkRateLimit(sessionId)) {
          respondRateLimited();
          return;
        }
        // 2026-10-08（§1.6）：标注来源 ⇒ 注入时落 `context/steering` 事件（模型可见输入可重建）
        taorLoop.injectSteering(rawMessage, 'user');
        logger.info('Steering message injected', {
          sessionId,
          length: rawMessage.length,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ queued: true, sessionId }));
      } else {
        // #2875：幂等判重→容量检查→写 queued 事件放入同一会话串行临界区
        await withSteerSessionLock(sessionId, async () => {
          // 2026-12-25：无活跃 loop 时不再 503；落持久化 queued 事件（重启可恢复）
          const append = (
            chatManager as unknown as {
              appendStreamEvent?: (
                sid: string,
                event: Record<string, unknown>
              ) => Promise<{ ok?: boolean; reason?: string } | undefined>;
              ensureDurabilityBarrier?: (
                sid: string,
                boundary: string
              ) => Promise<void>;
            }
          ).appendStreamEvent;
          if (typeof append !== 'function') {
            sendApiError(res, {
              status: 503,
              code: 'service_unavailable',
              message: '会话事件写入不可用',
            });
            return;
          }
          // #2841：同一次 steer 的幂等检查与容量检查共享一次 readSessionQueueEvents
          let cachedQueueEvents: Awaited<
            ReturnType<typeof readSessionQueueEvents>
          > | null = null;
          const loadQueueEvents = async (): Promise<
            Awaited<ReturnType<typeof readSessionQueueEvents>>
          > => {
            if (cachedQueueEvents === null) {
              const core = await import('@modules/runtime/api/CoreAPIImpl');
              cachedQueueEvents = await readSessionQueueEvents(
                core.getCoreAPI(),
                sessionId
              );
            }
            return cachedQueueEvents;
          };
          if (idempotencyKey) {
            try {
              const events = await loadQueueEvents();
              const existing = findQueuedInputByIdempotencyKey(
                events,
                idempotencyKey
              );
              if (existing) {
                res.writeHead(202, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    queued: existing.status === 'queued',
                    sessionId,
                    inputId: existing.inputId,
                  })
                );
                return;
              }
            } catch (err) {
              logger.warn('Steer 幂等键检查失败，继续按新输入入队', {
                sessionId,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          // 2026-12-26（Codex MAX_QUEUE_ITEMS=100）：待消费输入达到上限时拒绝入队
          // #2841：容量/入队失败同样不应消耗限流配额，故限流放到校验之后
          try {
            const queueEvents = await loadQueueEvents();
            const cap = planSessionInputEnqueue(queueEvents);
            if (!cap.ok) {
              sendApiError(res, {
                status: 429,
                code: 'queue_full',
                message: `输入队列已满（上限 ${cap.limit} 条）`,
              });
              return;
            }
          } catch (capErr) {
            logger.warn('输入队列容量检查失败，继续按新输入入队', {
              sessionId,
              error: capErr instanceof Error ? capErr.message : String(capErr),
            });
          }
          if (!checkRateLimit(sessionId)) {
            respondRateLimited();
            return;
          }
          const now = Date.now();
          const inputId = `in_${now.toString(36)}_${Math.random()
            .toString(36)
            .slice(2, 8)}`;
          const appended = await append.call(chatManager, sessionId, {
            type: 'context/steering',
            schemaVersion: 1,
            seq: 0,
            time: now,
            sessionId,
            data: {
              message: rawMessage,
              text: rawMessage,
              source: 'user',
              inputId,
              status: 'queued',
              createdAt: now,
              ...(idempotencyKey ? { idempotencyKey } : {}),
            },
          });
          if (!appended?.ok) {
            sendApiError(res, {
              status: 500,
              code: 'session_persist_failed',
              message: '排队输入落盘失败',
            });
            return;
          }
          const barrier = (
            chatManager as unknown as {
              ensureDurabilityBarrier?: (
                sid: string,
                boundary: string
              ) => Promise<void>;
            }
          ).ensureDurabilityBarrier;
          if (typeof barrier === 'function') {
            await barrier.call(chatManager, sessionId, 'before_next_step');
          }
          logger.info('Steering message queued durably', {
            sessionId,
            inputId,
            length: rawMessage.length,
          });
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              queued: true,
              sessionId,
              inputId,
            })
          );
        });
      }
    } catch (loopErr) {
      logger.warn('Failed to inject steering message', {
        sessionId,
        error: String(loopErr),
      });
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'TAORLoop not available',
        details: { detail: String(loopErr) },
      });
    }
  } catch (e) {
    sendError(
      res,
      `Steer failed: ${e instanceof Error ? e.message : String(e)}`,
      500
    );
  }
}
