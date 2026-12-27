/**
 * 事件系统
 * 基于发布-订阅模式的事件驱动通信机制
 */

import {
  getLogger as resolveCoreLogger,
  type ILogger,
} from '../loggerFacade.js';
import { AsyncLocalStorage } from 'node:async_hooks';

let _logger: ILogger | null = null;
function getLogger(): ILogger {
  if (!_logger) {
    _logger = resolveCoreLogger('core:events');
  }
  return _logger;
}

/**
 * 事件监听器接口
 */
export interface EventListener<T = any> {
  (event: T): void | Promise<void>;
}

/**
 * 事件订阅接口
 */
export interface EventSubscription {
  unsubscribe(): void;
}

/**
 * `publishAndWait` 的投递结果（C2，2026-10-09）
 */
interface PublishResult {
  /** 成功（未抛错）的监听器数 */
  delivered: number;
  /** 抛错的监听器数（错误已各自记日志，不向发布方抛） */
  failed: number;
}

const WATERFALL_REENTRANT_CODE = 'EVENTBUS_WATERFALL_REENTRANT';
/** Node/Bun setTimeout 最大可表示延时（32 位有符号整数）；超出会被钳制为 1ms */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function createWaterfallReentrantError(event: string): Error {
  const error = new Error(
    `[EventBus] Reentrant waterfall is not allowed for event "${event}"`
  ) as Error & { code?: string };
  error.code = WATERFALL_REENTRANT_CODE;
  return error;
}

function isWaterfallReentrantError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === WATERFALL_REENTRANT_CODE
  );
}

/**
 * 可改写链（waterfall，A3）处理器
 * 调用 `next(nextValue?)` 继续后续处理器；不调用 `next` ⇒ 短路（返回值作为最终值）。
 */
export type WaterfallHandler<T = unknown> = (
  value: T,
  next: (nextValue?: T) => Promise<T>
) => Promise<T> | T;

/** `waterfall()` 调用选项 */
export interface WaterfallOptions {
  /** 出错时是否 fail-closed（准入/策略类必须为 true）；默认 false（降级为原值 + 记日志） */
  failClosed?: boolean;
  /** 单链超时（毫秒）；超时按 failClosed 处置 */
  timeoutMs?: number;
}

/** `onWaterfall()` 订阅选项 */
export interface WaterfallSubscribeOptions {
  /** 优先级升序执行（默认 0；数值越小越先执行） */
  priority?: number;
}

/**
 * 事件系统接口
 *
 * ## 语义契约（C2，2026-10-09；详见 `.trae/specs/eventbus-semantics.md`）
 * - `publish` = **fire-and-forget**：同步遍历并**启动**监听器，**不 await**；监听器异常各自捕获。
 * - `publishAndWait` = **await-directed**：**按序 await** 全部监听器后返回投递结果。
 * - **durable 不由本总线提供**：需持久化的投递请走会话事件日志（`ChatSession.appendStreamEvent`）
 *   或 `SettlementOutbox` —— 本总线是**进程内内存**广播。
 * - **顺序契约**：任一发布路径均为**先精确匹配、后 `'*'` 通配**（数组序 = 订阅序）。
 */
export interface EventBus {
  subscribe<T = any>(
    event: string,
    listener: EventListener<T>
  ): EventSubscription;
  publish<T = any>(event: string, data?: T): void;
  /**
   * **await-directed** 发布（C2，2026-10-09）：按序 await 全部监听器，返回投递计数。
   *
   * 单监听器失败**不中断**其余（与 `publish` 同口径：各自捕获 + 记日志），**不抛错**。
   */
  publishAndWait<T = any>(event: string, data?: T): Promise<PublishResult>;
  /**
   * 注册可改写链处理器（A3）：按优先级升序执行，与 `subscribe/publish` 监听器互不混用。
   */
  onWaterfall<T = unknown>(
    event: string,
    handler: WaterfallHandler<T>,
    options?: WaterfallSubscribeOptions
  ): EventSubscription;
  /**
   * 可改写链（A3）：处理器逐个接收 `value` 与 `next`，可改写值/短路。
   * 无监听器 ⇒ 直通返回原值；禁止同 event 重入。
   */
  waterfall<T = unknown>(
    event: string,
    value: T,
    options?: WaterfallOptions
  ): Promise<T>;
  once<T = any>(event: string, listener: EventListener<T>): EventSubscription;
  unsubscribe(event: string, listener: EventListener): void;
  unsubscribeAll(event?: string): void;
  hasListeners(event: string): boolean;
  listenerCount(event: string): number;
}

/**
 * 事件历史条目
 */
export interface HistoryEntry {
  event: string;
  data: unknown;
  timestamp: number;
}

/**
 * 历史载荷快照（C2/O4，2026-10-09）
 *
 * 顶层浅拷贝：数组 `slice`、普通对象展开、其余（含基本类型/函数/类实例）原样返回。
 * 目的：让历史记录**不持有**发布方/消费方传入的引用，防止后续改写污染历史。
 * （深拷贝在载荷可能含函数/循环引用时不安全；此处按 spec「深拷贝**或**快照」取快照口径。）
 */
function snapshotData(data: unknown): unknown {
  if (data === null || typeof data !== 'object') return data;
  if (Array.isArray(data)) return data.slice();
  return { ...(data as Record<string, unknown>) };
}

/**
 * 事件系统类
 */
export class EventBusImpl implements EventBus {
  private listeners: Map<string, Set<EventListener>> = new Map();
  /** A3：可改写链处理器表（与普通监听器隔离） */
  private waterfallHandlers = new Map<
    string,
    Array<{ handler: WaterfallHandler<any>; priority: number; seq: number }>
  >();
  private waterfallSeq = 0;
  /** A3：按异步调用链记录活动 waterfall（并发独立调用互不阻塞，仅同链重入被拒） */
  private waterfallContext = new AsyncLocalStorage<
    Map<string, { active: boolean }>
  >();
  private eventLogger?: (message: string) => void;
  #historyEnabled: boolean;
  #maxHistorySize: number;
  #historyStore: HistoryEntry[] = [];

  constructor(
    eventLogger?: (message: string) => void,
    options?: {
      /** 是否启用事件历史记录 */
      historyEnabled?: boolean;
      /** 最大历史记录条数 */
      maxHistorySize?: number;
    }
  ) {
    this.eventLogger = eventLogger;
    this.#historyEnabled = options?.historyEnabled ?? false;
    const rawMaxHistorySize = options?.maxHistorySize ?? 1000;
    this.#maxHistorySize = Number.isFinite(rawMaxHistorySize)
      ? Math.max(0, Math.floor(rawMaxHistorySize))
      : 0;
  }

  /**
   * 订阅事件
   * @param event 事件名称
   * @param listener 事件监听器
   * @returns 订阅对象
   */
  subscribe<T = any>(
    event: string,
    listener: EventListener<T>
  ): EventSubscription {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }

    this.listeners.get(event)!.add(listener);

    this.eventLogger?.(`[EventBus] Subscribed to event: ${event}`);

    return {
      unsubscribe: () => {
        this.unsubscribe(event, listener);
      },
    };
  }

  /**
   * 订阅事件（subscribe 的别名，兼容 InternalEventBus 调用方）
   * @param event 事件名称
   * @param listener 事件监听器
   * @returns 订阅对象
   */
  on<T = any>(event: string, listener: EventListener<T>): EventSubscription {
    return this.subscribe(event, listener);
  }

  /**
   * 记录事件到历史
   */
  private recordHistory(event: string, data: unknown): void {
    if (!this.#historyEnabled) return;

    // C2/O4（2026-10-09）：存**快照**而非发布方传入的引用 ——
    // 防发布方随后改写同一对象而污染历史记录。
    this.#historyStore.push({
      event,
      data: snapshotData(data),
      timestamp: Date.now(),
    });

    if (this.#historyStore.length > this.#maxHistorySize) {
      this.#historyStore.splice(
        0,
        this.#historyStore.length - this.#maxHistorySize
      );
    }
  }

  /**
   * 执行单个监听器并处理错误。
   *
   * @returns `true` = 成功（未抛错）；`false` = 抛错（已记日志）
   */
  private async executeListener(
    listener: EventListener,
    event: string,
    data: unknown
  ): Promise<boolean> {
    try {
      const result = listener(data);

      if (result instanceof Promise) {
        await result;
      }
      return true;
    } catch (error) {
      getLogger().error(`[EventBus] Error in event listener for "${event}":`, {
        error: String(error),
      });
      return false;
    }
  }

  /**
   * 发布事件（**fire-and-forget**，C2）
   *
   * 同步遍历并**启动**监听器（不 await）；监听器异常各自捕获并记日志（不向发布方抛）。
   * 需要"等全部监听器完成"时用 `publishAndWait`。
   *
   * 顺序契约：**先精确匹配、后 `'*'` 通配**。
   */
  publish<T = any>(event: string, data?: T): void {
    this.recordHistory(event, data);

    this.eventLogger?.(`[EventBus] Publishing event: ${event}`);

    // 获取精确匹配的监听器和通配符(*)监听器
    const eventListeners = this.listeners.get(event);
    const wildcardListeners = this.listeners.get('*');

    if (
      (!eventListeners || eventListeners.size === 0) &&
      (!wildcardListeners || wildcardListeners.size === 0)
    ) {
      return;
    }

    // 先执行精确匹配的监听器
    if (eventListeners && eventListeners.size > 0) {
      for (const listener of eventListeners) {
        this.executeListener(listener, event, data);
      }
    }

    // 再执行通配符监听器
    if (wildcardListeners && wildcardListeners.size > 0) {
      for (const listener of wildcardListeners) {
        this.executeListener(listener, event, data);
      }
    }
  }

  /**
   * 发布事件并**等待**全部监听器完成（**await-directed**，C2，2026-10-09）。
   *
   * 与 `publish` 的差异仅在**是否 await**：本方法按序 `await` 每个精确监听器、再 `await`
   * 每个 `'*'` 监听器；任一监听器抛错 ⇒ `failed+1`，但**其余仍继续**（不中断、不整体抛错）。
   */
  async publishAndWait<T = any>(
    event: string,
    data?: T
  ): Promise<PublishResult> {
    this.recordHistory(event, data);
    this.eventLogger?.(`[EventBus] Publishing (await) event: ${event}`);

    const eventListeners = this.listeners.get(event);
    const wildcardListeners = this.listeners.get('*');
    let delivered = 0;
    let failed = 0;

    const runAll = async (target: Set<EventListener> | undefined) => {
      if (!target || target.size === 0) return;
      // 遍历快照（Array.from）⇒ 监听器在 await 期间新增/退订不影响本轮投递集合
      for (const listener of Array.from(target)) {
        const ok = await this.executeListener(listener, event, data);
        if (ok) delivered++;
        else failed++;
      }
    };

    // 顺序契约：先精确、后通配
    await runAll(eventListeners);
    await runAll(wildcardListeners);

    return { delivered, failed };
  }

  /**
   * 注册可改写链处理器（A3）
   */
  onWaterfall<T = unknown>(
    event: string,
    handler: WaterfallHandler<T>,
    options?: WaterfallSubscribeOptions
  ): EventSubscription {
    const list = this.waterfallHandlers.get(event) ?? [];
    const entry = {
      handler: handler as WaterfallHandler<any>,
      priority: options?.priority ?? 0,
      seq: this.waterfallSeq++,
    };
    list.push(entry);
    this.waterfallHandlers.set(event, list);

    return {
      unsubscribe: () => {
        const current = this.waterfallHandlers.get(event);
        if (!current) return;
        const next = current.filter((item) => item !== entry);
        if (next.length === 0) this.waterfallHandlers.delete(event);
        else this.waterfallHandlers.set(event, next);
      },
    };
  }

  /**
   * 可改写链（A3）
   *
   * 语义：按优先级升序执行；handler 调 `next(nextValue?)` 继续（应 `return await next(...)`），
   * 不调用 `next` ⇒ 短路，返回值即最终值；异常/超时按 `failClosed` 处置；无监听器直通；
   * 禁止同 event 重入（抛错，不依赖 failClosed）。
   */
  async waterfall<T = unknown>(
    event: string,
    value: T,
    options?: WaterfallOptions
  ): Promise<T> {
    const failClosed = options?.failClosed ?? false;
    const rawTimeoutMs = options?.timeoutMs;
    const effectiveTimeoutMs =
      typeof rawTimeoutMs === 'number' &&
      Number.isFinite(rawTimeoutMs) &&
      rawTimeoutMs > 0
        ? Math.min(rawTimeoutMs, MAX_TIMER_DELAY_MS)
        : undefined;
    const handlers = this.waterfallHandlers.get(event);
    if (!handlers || handlers.length === 0) return value;

    const store = this.waterfallContext.getStore();
    if (store?.get(event)?.active) {
      throw createWaterfallReentrantError(event);
    }
    const nextStore = new Map(store ?? []);
    const marker = { active: true };
    nextStore.set(event, marker);

    return this.waterfallContext.run(nextStore, async () => {
      try {
        const sorted = [...handlers].sort(
          (a, b) => a.priority - b.priority || a.seq - b.seq
        );
        let timedOut = false;

        const run = async (index: number, current: T): Promise<T> => {
          if (timedOut) return current;
          if (index >= sorted.length) return current;
          const entry = sorted[index]!;
          let nextCalled = false;

          const next = (nextValue?: T): Promise<T> => {
            if (timedOut) return Promise.resolve(current);
            if (nextCalled) {
              return Promise.reject(
                new Error(
                  `[EventBus] next() called multiple times in waterfall "${event}"`
                )
              );
            }
            nextCalled = true;
            return run(
              index + 1,
              nextValue === undefined ? current : nextValue
            );
          };

          try {
            const returned = await entry.handler(current, next);
            // 未调用 next ⇒ 短路；调用 next 时由 handler 返回 next 的结果
            return returned as T;
          } catch (error) {
            if (failClosed || isWaterfallReentrantError(error)) throw error;
            getLogger().warning(
              `[EventBus] waterfall handler failed (fail-open) for "${event}"`,
              { error: String(error) }
            );
            if (timedOut || nextCalled) {
              // 已推进过后续链/已超时后失败 ⇒ 无法安全重放，降级为当前输入值
              return current;
            }
            return run(index + 1, current);
          }
        };

        const execute = (): Promise<T> => run(0, value);

        if (effectiveTimeoutMs !== undefined) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const timeoutPromise = new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                reject(
                  new Error(
                    `[EventBus] waterfall timed out after ${effectiveTimeoutMs}ms for event "${event}"`
                  )
                );
              }, effectiveTimeoutMs);
            });
            return await Promise.race([execute(), timeoutPromise]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }

        return await execute();
      } catch (error) {
        if (failClosed || isWaterfallReentrantError(error)) throw error;
        getLogger().warning(
          `[EventBus] waterfall failed (fail-open), fallback to original value for "${event}"`,
          { error: String(error) }
        );
        return value;
      } finally {
        marker.active = false;
      }
    });
  }

  /**
   * 订阅一次事件
   * @param event 事件名称
   * @param listener 事件监听器
   * @returns 订阅对象
   */
  once<T = any>(event: string, listener: EventListener<T>): EventSubscription {
    // C2（2026-10-09）O3：`fired` 幂等守卫 —— 任何时序（重入/并发）下**至多触发一次**；
    // 守卫**先于** unsubscribe，避免"退订失败/重入"导致的重复触发。
    let fired = false;
    const wrappedListener: EventListener<T> = (data) => {
      if (fired) return;
      fired = true;
      this.unsubscribe(event, wrappedListener);
      return listener(data);
    };

    return this.subscribe(event, wrappedListener);
  }

  /**
   * 取消订阅
   * @param event 事件名称
   * @param listener 事件监听器
   */
  unsubscribe(event: string, listener: EventListener): void {
    const eventListeners = this.listeners.get(event);

    if (eventListeners) {
      eventListeners.delete(listener);

      if (eventListeners.size === 0) {
        this.listeners.delete(event);
      }

      this.eventLogger?.(`[EventBus] Unsubscribed from event: ${event}`);
    }
  }

  /**
   * 取消所有订阅
   * @param event 可选的事件名称
   */
  unsubscribeAll(event?: string): void {
    if (event) {
      const eventListeners = this.listeners.get(event);
      if (eventListeners) {
        eventListeners.clear();
        this.listeners.delete(event);
        this.eventLogger?.(
          `[EventBus] Unsubscribed all listeners from event: ${event}`
        );
      }
      this.waterfallHandlers.delete(event);
    } else {
      this.listeners.clear();
      this.waterfallHandlers.clear();
      this.eventLogger?.(
        '[EventBus] Unsubscribed all listeners from all events'
      );
    }
  }

  /**
   * 检查是否有监听器
   * @param event 事件名称
   * @returns 是否有监听器
   */
  hasListeners(event: string): boolean {
    const eventListeners = this.listeners.get(event);
    return eventListeners !== undefined && eventListeners.size > 0;
  }

  /**
   * 获取监听器数量
   * @param event 事件名称
   * @returns 监听器数量
   */
  listenerCount(event: string): number {
    const eventListeners = this.listeners.get(event);
    return eventListeners ? eventListeners.size : 0;
  }

  /**
   * 获取所有事件名称
   * @returns 事件名称数组
   */
  getEventNames(): string[] {
    return Array.from(this.listeners.keys());
  }

  /**
   * 获取事件历史记录
   * @param filter 可选的过滤条件
   * @returns 历史记录数组
   */
  getHistory(filter?: { event?: string; limit?: number }): HistoryEntry[] {
    // C2/O4（2026-10-09）：返回**快照**（新条目 + 数据快照）——
    // 防消费方经返回引用反改历史存储。
    let result = this.#historyEnabled
      ? this.#historyStore.map((e) => ({
          event: e.event,
          data: snapshotData(e.data),
          timestamp: e.timestamp,
        }))
      : [];

    if (filter?.event) {
      result = result.filter((e) => e.event === filter.event);
    }

    result.reverse();

    if (filter?.limit !== undefined) {
      const limit = Math.max(0, Math.floor(filter.limit));
      result = result.slice(0, limit);
    }

    return result;
  }

  /**
   * 清空事件历史记录
   */
  clearHistory(): void {
    this.#historyStore = [];
  }
}

/**
 * 全局事件总线
 */
export const globalEventBus = new EventBusImpl();

/**
 * 创建事件总线实例
 */
export function createEventBus(logger?: (message: string) => void): EventBus {
  return new EventBusImpl(logger);
}

/**
 * 成本记录事件
 */
export interface CostRecordedEvent {
  /** 模型名称 */
  model: string;
  /** 输入令牌数 */
  inputTokens: number;
  /** 输出令牌数 */
  outputTokens: number;
  /** 缓存读取令牌数 */
  cacheReadInputTokens: number;
  /** 缓存创建令牌数 */
  cacheCreationInputTokens: number;
  /** 成本（美元） */
  costUSD: number;
  /** 时间戳 */
  timestamp: number;
  /** 会话ID */
  sessionId?: string;
  /** [v1.2] 请求唯一标识，用于与 model_usage_logs 表对账 */
  requestId?: string;
  /**
   * 归属键（多租户 P5）：`<tenantId>:<userId>`；本地 / 后台 ⇒ **缺省**（不写字段）。
   *
   * 事件穿过异步边界后 `AsyncLocalStorage` 作用域可能已失效 ⇒ 订阅者必须靠本字段
   * 重建作用域，才能把行落到**归属者**的库（而不是发布者/宿主库）。
   */
  ownerKey?: string;
}

/** 预定义的系统事件名称 */
export const SystemEvents = {
  APP_INITIALIZED: 'app:initialized',
  APP_SHUTDOWN: 'app:shutdown',
  APP_ERROR: 'app:error',

  PLUGIN_LOADED: 'plugin:loaded',
  PLUGIN_UNLOADED: 'plugin:unloaded',
  PLUGIN_ENABLED: 'plugin:enabled',
  PLUGIN_DISABLED: 'plugin:disabled',
  PLUGIN_ERROR: 'plugin:error',

  MODULE_INITIALIZED: 'module:initialized',
  MODULE_ERROR: 'module:error',

  STATE_CHANGED: 'state:changed',
  STATE_RESET: 'state:reset',
  /**
   * 四原语**只读投影**广播（状态机规范管理方案 阶段 4，2026-10-12）。
   *
   * 载荷 = `StateProjectionBroadcast`（**只带原语**，不带原生细粒度状态）；发布方 =
   * `state/engine/projectionBroker`，受 `FEATURE_STATE_PROJECTION_BROADCAST`（默认关）门控。
   */
  STATE_PROJECTED: 'state:projected',

  MCP_CLIENT_CONNECTED: 'mcp:client:connected',
  MCP_CLIENT_DISCONNECTED: 'mcp:client:disconnected',
  MCP_CLIENT_ERROR: 'mcp:client:error',

  TASK_CREATED: 'task:created',
  TASK_STARTED: 'task:started',
  TASK_COMPLETED: 'task:completed',
  TASK_FAILED: 'task:failed',
  TASK_CANCELLED: 'task:cancelled',
  TASK_PROGRESS: 'task:progress',

  COST_RECORDED: 'cost:recorded',

  DREAM_STARTED: 'dream:started',
  DREAM_COMPLETED: 'dream:completed',
  DREAM_FAILED: 'dream:failed',
  /** 阈值/节流/锁跳过：只进日志，不计完成与成长 */
  DREAM_SKIPPED: 'dream:skipped',

  BUDDY_GROWTH: 'buddy:growth',
  BUDDY_ACHIEVEMENT: 'buddy:achievement',

  NOTIFICATION_SHOWN: 'notification:shown',
  NOTIFICATION_DISMISSED: 'notification:dismissed',

  USER_INTERACTION: 'user:interaction',

  CONFIG_CHANGED: 'config:changed',
  CONFIG_RESET: 'config:reset',

  PERMISSION_GRANTED: 'permission:granted',
  PERMISSION_DENIED: 'permission:denied',

  // 通道事件（从 ChannelEventBus 桥接，仅 3 个跨域事件）
  CHANNEL_CRITICAL_ERROR: 'channel:critical_error',
  CHANNEL_MESSAGE_RECEIVED: 'channel:message_received',
  CHANNEL_CONNECTED_COUNT_CHANGED: 'channel:connected_count_changed',
} as const;

/**
 * 类型安全的发布-订阅帮助类
 */
export class TypedEventBus<T extends Record<string, unknown>> {
  private bus: EventBus;

  constructor(bus?: EventBus) {
    this.bus = bus || new EventBusImpl();
  }

  /**
   * 订阅事件
   */
  on<K extends keyof T>(
    event: K,
    listener: EventListener<T[K]>
  ): EventSubscription {
    return this.bus.subscribe(event as string, listener);
  }

  /**
   * 订阅一次事件
   */
  once<K extends keyof T>(
    event: K,
    listener: EventListener<T[K]>
  ): EventSubscription {
    return this.bus.once(event as string, listener);
  }

  /**
   * 发布事件
   */
  emit<K extends keyof T>(event: K, data: T[K]): void {
    this.bus.publish(event as string, data);
  }

  /**
   * 取消订阅
   */
  off<K extends keyof T>(event: K, listener: EventListener<T[K]>): void {
    this.bus.unsubscribe(event as string, listener);
  }
}
