/**
 * dreamIntegration.ts — Buddy 梦境集成模块
 *
 * 连接 AutoDream 后台事件与 Buddy 前端反馈。
 * 当 AutoDream 完成一次梦境（记忆整合）后，
 * Buddy 会生成一条通知消息，并可选地触发伙伴成长联动。
 *
 * 架构说明：
 *   AutoDream (onDreamEvent) → 桥接层 (EventBus publish) → Buddy (subscribe)
 */

import type { DreamEvent } from '@openliri/infra/chronos';
import { computeDreamXp } from '@openliri/infra/chronos';
import type { EventBus, EventSubscription } from '@openliri/kernel';
import { globalEventBus, SystemEvents } from '@openliri/kernel';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import {
  type GrowthState,
  loadGrowthState,
  saveGrowthState,
} from './growthPersistence';

const logger = getLogger('BuddyDream');
import { ensureCompanionHatched } from './hatch';
import { broadcastBuddyEvent, BUDDY_GROWTH_EVENT } from './events';
import { resolveBuddyLevel } from './level';
import { addDreamLogEntry } from './dreamLogStore';

// ==================== 梦境成长跟踪器 ====================

/**
 * 梦境成长追踪器
 * 记录梦境完成情况，检测里程碑并触发 Buddy 成长联动
 * 状态持久化到 ~/.pyapp/data/buddy-growth.json（重启不丢失）
 *
 * 梦境经验公式已收敛到 `@openliri/infra/chronos` 的 `computeDreamXp`
 * （会话×10 + 洞察×5，与 SSE `dream:cycle:completed` 同源）。
 */
/** 单次伙伴互动经验 */
const INTERACTION_XP = 1;

/** 事件计数收敛：非有限/负数按 0，正数向下取整（避免 NaN 污染累计状态） */
function sanitizeNonNegativeCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export class DreamGrowthTracker {
  private totalCompleted = 0;
  private totalSessions = 0;
  private totalInsights = 0;
  private lastCompletedDate = '';
  private consecutiveDays = 0;
  private unlockedAchievements = new Set<string>();
  /** 用户对话轮数（每轮用户对话递增，与 totalSessions 梦境整理会话数双计数并存） */
  private userSessions = 0;

  /** 任务完成次数计数器 */
  private taskCompletionCount = 0;
  /** 任务累计经验值 */
  private totalTaskExp = 0;

  /** 累计经验（梦境/任务/互动统一累加；等级由 `resolveBuddyLevel` 派生） */
  private experience = 0;
  /** 伙伴互动次数 */
  private interactionCount = 0;
  /** 已计入成长的梦境任务 ID（幂等键；最近 100 条） */
  private processedDreamTaskIds: string[] = [];
  /** 已计入成长的任务 ID（幂等键；最近 100 条） */
  private processedTaskIds: string[] = [];

  private initPromise: Promise<void> | null = null;
  /** 合并写盘：同一时间只跑一个写循环，循环内按最新状态落盘 */
  private persistDirty = false;
  private persistRunning: Promise<void> | null = null;

  /** 从持久层加载状态（幂等，启动时调用一次；并发调用共享同一 Promise） */
  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.load().catch((error) => {
        // 加载失败后允许下次重试（损坏文件已在 loadGrowthState 内备份）
        this.initPromise = null;
        throw error;
      });
    }
    return this.initPromise;
  }

  private async load(): Promise<void> {
    const state = await loadGrowthState();
    this.totalCompleted = state.totalCompleted;
    this.totalSessions = state.totalSessions;
    this.totalInsights = state.totalInsights;
    this.lastCompletedDate = state.lastCompletedDate;
    this.consecutiveDays = state.consecutiveDays;
    this.unlockedAchievements = new Set(state.unlockedAchievements);
    this.taskCompletionCount = state.taskCompletionCount;
    this.totalTaskExp = state.totalTaskExp;
    this.userSessions = state.userSessions;
    this.experience = state.experience;
    this.interactionCount = state.interactionCount;
    this.processedDreamTaskIds = [...(state.processedDreamTaskIds ?? [])];
    this.processedTaskIds = [...(state.processedTaskIds ?? [])];
    logger.info('成长状态已加载', {
      totalCompleted: this.totalCompleted,
      totalSessions: this.totalSessions,
      userSessions: this.userSessions,
      totalTaskExp: this.totalTaskExp,
      experience: this.experience,
      achievements: this.unlockedAchievements.size,
    });
  }

  /** 广播成长事件（经验/等级变化 ⇒ 前端实时刷新伙伴快照与统计） */
  private emitGrowth(
    source: 'dream' | 'task' | 'interaction' | 'session',
    unlockedAchievements: AchievementMilestone[] = []
  ): void {
    broadcastBuddyEvent(BUDDY_GROWTH_EVENT, {
      source,
      totalExperience: this.experience,
      ...resolveBuddyLevel(this.experience),
      achievements: unlockedAchievements.map(({ id, title, description }) => ({
        id,
        title,
        description,
      })),
    });
  }

  /** 当前内存状态快照（落盘按执行时最新状态写，避免队列中旧快照覆盖新状态） */
  private snapshotState(): GrowthState {
    return {
      totalCompleted: this.totalCompleted,
      totalSessions: this.totalSessions,
      totalInsights: this.totalInsights,
      lastCompletedDate: this.lastCompletedDate,
      consecutiveDays: this.consecutiveDays,
      unlockedAchievements: [...this.unlockedAchievements],
      taskCompletionCount: this.taskCompletionCount,
      totalTaskExp: this.totalTaskExp,
      userSessions: this.userSessions,
      experience: this.experience,
      interactionCount: this.interactionCount,
      processedDreamTaskIds: [...this.processedDreamTaskIds],
      processedTaskIds: [...this.processedTaskIds],
    };
  }

  /**
   * 将当前状态合并落盘；失败向上抛出，由调用方记录/处理
   *
   * 并发调用共享同一写循环：若写入期间状态又变化，循环会再写一次最新状态，
   * 所有等待者都在最新状态落盘后才 resolve。
   */
  private persist(): Promise<void> {
    this.persistDirty = true;
    if (!this.persistRunning) {
      const run = (async () => {
        try {
          while (this.persistDirty) {
            this.persistDirty = false;
            await saveGrowthState(this.snapshotState());
          }
        } finally {
          // 同一时间只有一个写循环；它结束时下一次 persist() 才能启动新循环
          this.persistRunning = null;
        }
      })();
      this.persistRunning = run;
    }
    return this.persistRunning;
  }

  /**
   * 记录一次梦境完成，更新统计数据并解锁里程碑
   *
   * 2026-11-25 第 3 批：
   * - 先 `await init()`：避免"状态尚未加载就落盘"把既有成长清零（init 幂等且并发共享）；
   * - 先 `await persist()` 再广播：原实现 `void this.persist()` 后立刻 emitGrowth，
   *   前端收到事件后回拉 `/stats` 可能读到**落盘前**的旧值。
   * 2026-12-25（P1-05）：成就与统计同一次落盘；返回本次新解锁的全部成就。
   */
  async recordCompletion(event: DreamEvent): Promise<AchievementMilestone[]> {
    await this.init();

    // 幂等：同一梦境任务完成事件重复投递只计一次（最近 100 个 taskId）
    if (event.taskId && this.processedDreamTaskIds.includes(event.taskId)) {
      logger.debug('重复的梦境完成事件已忽略', { taskId: event.taskId });
      return [];
    }
    if (event.taskId) {
      this.processedDreamTaskIds.push(event.taskId);
      if (this.processedDreamTaskIds.length > 100) {
        this.processedDreamTaskIds.splice(
          0,
          this.processedDreamTaskIds.length - 100
        );
      }
    }

    const sessions = sanitizeNonNegativeCount(event.sessionsCount);
    const insights = sanitizeNonNegativeCount(event.insightsGenerated);
    this.totalCompleted++;
    this.totalSessions += sessions;
    this.totalInsights += insights;
    // 经验 = 会话数 × 10 + 洞察数 × 5（唯一公式：与 SSE 同源）
    this.experience += computeDreamXp({
      sessions,
      insights,
    });

    const streak = advanceDreamStreak(
      this.lastCompletedDate,
      this.consecutiveDays
    );
    this.lastCompletedDate = streak.lastCompletedDate;
    this.consecutiveDays = streak.consecutiveDays;

    const unlocked = this.unlockAchievements();
    await this.persist();
    this.emitGrowth('dream', unlocked);
    return unlocked;
  }

  /**
   * 记录一轮用户对话（Buddy 成长"对话轮数"计数，双计数并存）
   * 与 totalSessions（梦境整理会话数）相互独立；sessions_100 里程碑基于此值
   */
  async recordUserSession(): Promise<void> {
    await this.init();
    this.userSessions++;
    const unlocked = this.unlockAchievements();
    await this.persist();
    // 对话里程碑（如 sessions_100）解锁时推给前端展示（无新成就则不广播，避免无谓刷新）
    if (unlocked.length > 0) {
      this.emitGrowth('session', unlocked);
    }
  }

  /**
   * 获取当前统计快照
   */
  getStats(): DreamGrowthStats {
    return {
      totalCompleted: this.totalCompleted,
      totalSessions: this.totalSessions,
      totalInsights: this.totalInsights,
      consecutiveDays: this.consecutiveDays,
      userSessions: this.userSessions,
    };
  }

  /**
   * 记录一次任务完成（非梦境），累计经验值
   *
   * @param source 任务来源模块（cron / daemon / local_bash 等）
   * @param exp    本次任务获得的经验值
   */
  async recordTaskCompletion(
    source: string,
    exp: number,
    taskId?: string
  ): Promise<boolean> {
    void source;
    await this.init();
    // 幂等：同一任务完成事件重复投递只计一次（最近 100 个 taskId）
    if (taskId && this.processedTaskIds.includes(taskId)) {
      logger.debug('重复的任务完成事件已忽略', { taskId });
      return false;
    }
    if (taskId) {
      this.processedTaskIds.push(taskId);
      if (this.processedTaskIds.length > 100) {
        this.processedTaskIds.splice(
          0,
          this.processedTaskIds.length - 100
        );
      }
    }
    this.taskCompletionCount++;
    this.totalTaskExp += exp;
    this.experience += exp;
    await this.persist();
    this.emitGrowth('task');
    return true;
  }

  /**
   * 记录一次伙伴互动（宠物/喂食/玩耍/对话/夸奖）
   * 互动次数与经验均由服务端记账，前端只读快照。
   *
   * ⚠️ 必须 `await` 落盘：`/v1/buddy/interact` 在同一次请求里随后读取快照，
   * fire-and-forget 会让返回的 `experience/level` 慢一次互动（2026-11-25 实测）。
   */
  async recordInteraction(): Promise<void> {
    await this.init();
    this.interactionCount++;
    this.experience += INTERACTION_XP;
    await this.persist();
    this.emitGrowth('interaction');
  }

  /**
   * 获取任务完成统计
   */
  getTaskStats(): { taskCompletionCount: number; totalTaskExp: number } {
    return {
      taskCompletionCount: this.taskCompletionCount,
      totalTaskExp: this.totalTaskExp,
    };
  }

  /**
   * 检查并一次性解锁所有已满足的里程碑（幂等）
   *
   * 使用 `>=` 阈值 + 已解锁集合，兼容历史数据跳变；返回本次新解锁项。
   */
  private unlockAchievements(): AchievementMilestone[] {
    const unlocked: AchievementMilestone[] = [];
    const unlock = (id: string, title: string, description: string): void => {
      if (this.unlockedAchievements.has(id)) return;
      this.unlockedAchievements.add(id);
      unlocked.push({ id, title, description });
    };

    if (this.totalCompleted >= 1) {
      unlock('first_dream', '🌙 初次入梦', 'Buddy 完成了第一次记忆整合');
    }
    if (this.totalCompleted >= 5) {
      unlock('dreamer_5', '🌙 梦境探索者', '累计完成 5 次梦境整合');
    }
    if (this.totalCompleted >= 10) {
      unlock('dreamer_10', '🌙 梦境大师', '累计完成 10 次梦境整合');
    }
    if (this.totalCompleted >= 25) {
      unlock('dreamer_25', '🌙 梦境传说', '累计完成 25 次梦境整合');
    }
    if (this.consecutiveDays >= 7) {
      unlock('week_dream', '📅 一周好梦', '连续 7 天都有梦境整合');
    }
    if (this.userSessions >= 100) {
      unlock('sessions_100', '📚 记忆宝库', '累计完成了 100 轮对话');
    }
    return unlocked;
  }
}

/** 本地日历日 key（YYYY-MM-DD，按运行环境本地时区） */
export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(
    2,
    '0'
  )}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseLocalDateKey(key: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utc;
}

/**
 * 按本地日历日推进连续梦境天数（2026-12-25，P1-05）
 *
 * 同日保持；相邻日 +1；断档/非法日期重置为 1。用 UTC 日期分量求差避免 DST 影响。
 */
export function advanceDreamStreak(
  lastCompletedDate: string,
  consecutiveDays: number,
  now: Date = new Date()
): { lastCompletedDate: string; consecutiveDays: number } {
  const today = localDateKey(now);
  const previous =
    Number.isFinite(consecutiveDays) && consecutiveDays > 0
      ? Math.floor(consecutiveDays)
      : 0;
  const lastMs = parseLocalDateKey(lastCompletedDate);
  if (lastMs === null) {
    return { lastCompletedDate: today, consecutiveDays: 1 };
  }
  const todayMs = parseLocalDateKey(today)!;
  const diffDays = Math.round((todayMs - lastMs) / 86_400_000);
  if (diffDays === 0) {
    return { lastCompletedDate: today, consecutiveDays: previous };
  }
  if (diffDays === 1) {
    return { lastCompletedDate: today, consecutiveDays: previous + 1 };
  }
  return { lastCompletedDate: today, consecutiveDays: 1 };
}

interface DreamGrowthStats {
  totalCompleted: number;
  totalSessions: number;
  totalInsights: number;
  consecutiveDays: number;
  userSessions: number;
}

interface AchievementMilestone {
  id: string;
  title: string;
  description: string;
}

const growthTracker = new DreamGrowthTracker();

/**
 * 记录一次伙伴互动（`/v1/buddy/interact` 成功路径调用）
 *
 * 先 `await init()`：避免"状态尚未加载就落盘"把既有成长清零（init 幂等且并发共享）。
 */
export async function recordBuddyInteraction(): Promise<void> {
  await growthTracker.init();
  await growthTracker.recordInteraction();
}

// ==================== 消息生成 ====================

/**
 * 根据梦境成果生成 Buddy 消息文本
 */
export function formatDreamMessage(event: DreamEvent): string {
  switch (event.type) {
    case 'dream:started':
      return `🌙 我开始做梦了……正在整理 ${event.sessionsCount} 条会话记忆，也许会发现一些有趣的东西~`;
    case 'dream:completed':
      if (event.sessionsCount >= 20) {
        return `🌙 我刚刚做了一个很长的梦！整理了 ${event.sessionsCount} 条会话，生成了 ${event.insightsGenerated} 条新洞察……感觉又成长了不少呢！`;
      }
      if (event.sessionsCount >= 5) {
        return `🌙 刚刚做完梦~整理了 ${event.sessionsCount} 条会话记忆，生成了 ${event.insightsGenerated} 条新洞察。`;
      }
      return `🌙 我做了一个小梦，整理了 ${event.sessionsCount} 条会话。${event.summary}`;
    case 'dream:failed':
      return `🌙 我做了个不太好的梦……梦境整合失败了：${event.summary}。下次再试试吧~`;
    case 'dream:skipped':
      return `🌙 这轮没有真的做梦（${event.summary}），等你休息时我再整理记忆~`;
  }
}

/**
 * 根据梦境规模和累计数据生成伙伴对话文本
 */
export function formatGrowthDialogue(
  event: DreamEvent,
  stats: DreamGrowthStats
): string {
  const parts: string[] = [];

  if (event.insightsGenerated >= 10) {
    parts.push(`这次收获了好多新知识！`);
  }

  if (stats.totalCompleted >= 5) {
    parts.push(`已经做了 ${stats.totalCompleted} 次梦了呢。`);
  }

  if (stats.consecutiveDays >= 3) {
    parts.push(
      `连续 ${stats.consecutiveDays} 天都在做梦，感觉和你越来越有默契了~`
    );
  }

  if (event.sessionsCount >= 20) {
    parts.push(`整理这么多会话让我觉得好充实！`);
  }

  return parts.length > 0 ? parts.join(' ') : '';
}

// ==================== 事件处理 ====================

/**
 * 处理梦境事件的 Buddy 通知反馈
 *
 * 2026-11-25 第 3 批：改为 async —— 完成路径需 `await recordCompletion()`
 * （内部先落盘再广播）。异常在此收口，避免事件总线回调产生未处理 rejection。
 */
async function handleDreamEvent(
  event: DreamEvent,
  tracker: DreamGrowthTracker
): Promise<void> {
  try {
    await handleDreamEventInner(event, tracker);
  } catch (e) {
    await handleError(e, {
      module: 'buddy:dreamIntegration',
      action: 'handleDreamEvent',
    });
  }
}

async function handleDreamEventInner(
  event: DreamEvent,
  tracker: DreamGrowthTracker
): Promise<void> {
  await addDreamLogEntry(event);
  const baseMessage = formatDreamMessage(event);

  if (event.type === 'dream:completed') {
    const achievements = await tracker.recordCompletion(event);
    const stats = tracker.getStats();
    const growthMessage = formatGrowthDialogue(event, stats);
    const fullMessage = growthMessage
      ? `${baseMessage}\n\n${growthMessage}`
      : baseMessage;

    logger.info('梦境事件', {
      type: event.type,
      message: fullMessage,
      unlockedAchievements: achievements.map((achievement) => achievement.id),
    });
    if (event.insightsGenerated >= 10) {
      logger.info('大型梦境', {
        insights: event.insightsGenerated,
        totalDreams: stats.totalCompleted,
      });
    }
  } else if (event.type === 'dream:skipped') {
    // 跳过 ≠ 完成：只进梦境日志（可追溯），不计完成次数/经验
    logger.info('梦境事件', { type: event.type, message: baseMessage });
  } else {
    logger.info('梦境事件', { type: event.type, message: baseMessage });
  }
}

// ==================== 集成入口 ====================

let dreamIntegrationDispose: (() => void) | null = null;
let taskGrowthDispose: (() => void) | null = null;

function subscribeWithDisposer(
  eventBus: EventBus,
  event: string,
  handler: (payload: unknown) => void,
  disposers: Array<() => void>
): void {
  const subscription: EventSubscription = eventBus.subscribe(event, handler);
  disposers.push(() => subscription.unsubscribe());
}

/**
 * 初始化 Buddy 梦境集成（幂等：重复调用会先释放旧订阅）
 *
 * 通过标准 EventBus 事件接收 AutoDream 的生命周期通知；
 * 返回 dispose 函数，调用后停止接收事件。
 *
 * @param bus 可选的 EventBus 实例，默认使用 globalEventBus
 * @param tracker 可选的成长追踪器（默认全局单例；测试可注入独立实例）
 */
export function initBuddyDreamIntegration(
  bus?: EventBus,
  tracker: DreamGrowthTracker = growthTracker
): () => void {
  dreamIntegrationDispose?.();
  const eventBus = bus || globalEventBus;
  void tracker.init();

  const disposers: Array<() => void> = [];
  const handle = (event: unknown): void => {
    void handleDreamEvent(event as DreamEvent, tracker);
  };
  subscribeWithDisposer(
    eventBus,
    SystemEvents.DREAM_STARTED,
    handle,
    disposers
  );
  subscribeWithDisposer(
    eventBus,
    SystemEvents.DREAM_COMPLETED,
    handle,
    disposers
  );
  subscribeWithDisposer(eventBus, SystemEvents.DREAM_FAILED, handle, disposers);
  // 2026-11-25 第 3 批：被门槛/节流/锁跳过的周期 —— 只进日志，不计完成次数/经验
  subscribeWithDisposer(
    eventBus,
    SystemEvents.DREAM_SKIPPED,
    handle,
    disposers
  );

  const dispose = (): void => {
    for (const unsubscribe of disposers) unsubscribe();
    disposers.length = 0;
    if (dreamIntegrationDispose === dispose) dreamIntegrationDispose = null;
  };
  dreamIntegrationDispose = dispose;
  logger.info('梦境集成已初始化');
  return dispose;
}

/** 任务来源 → 伙伴成长 XP（未登记的来源不计，不默认补贴） */
const TASK_XP: Record<string, number> = {
  cron: 5,
  daemon: 10,
  local_bash: 15,
  local_agent: 25,
  video_generation: 10,
};

/**
 * 从 TASK_COMPLETED payload 解析成长来源与经验（2026-12-25，P1-07）
 *
 * 现有发布方：ProcessManager `{taskId,name}`（视为 daemon）、
 * VideoGenerateTool `{taskId,taskType:'video_generation'}`。
 */
function resolveTaskGrowth(
  payload: Record<string, unknown>
): { source: string; exp: number } | null {
  const explicitType =
    typeof payload.type === 'string' ? payload.type.trim() : '';
  if (explicitType === 'dream') return null;
  const taskType =
    typeof payload.taskType === 'string' ? payload.taskType.trim() : '';
  const source =
    explicitType ||
    taskType ||
    (typeof payload.name === 'string' && payload.name.trim() ? 'daemon' : '');
  if (!source) return null;
  const exp = TASK_XP[source];
  return exp === undefined ? null : { source, exp };
}

/**
 * 初始化 Buddy 与 Tasks 的成长联动（幂等：重复调用会先释放旧订阅）
 * 返回 dispose 函数；未知来源任务不计成长。
 */
export function initBuddyTaskGrowthIntegration(
  bus?: EventBus,
  tracker: DreamGrowthTracker = growthTracker
): () => void {
  taskGrowthDispose?.();
  const eventBus = bus || globalEventBus;
  const disposers: Array<() => void> = [];
  subscribeWithDisposer(
    eventBus,
    SystemEvents.TASK_COMPLETED,
    (event: unknown) => {
      const payload = event as Record<string, unknown>;
      const resolved = resolveTaskGrowth(payload);
      if (!resolved) {
        logger.debug('任务完成未计入伙伴成长（未知来源或梦境任务）', {
          taskId: payload.taskId,
          type: payload.type,
          taskType: payload.taskType,
        });
        return;
      }

      const taskId =
        typeof payload.taskId === 'string' && payload.taskId.length > 0
          ? payload.taskId
          : undefined;
      void tracker
        .recordTaskCompletion(resolved.source, resolved.exp, taskId)
        .catch((error) => {
          logger.error('记录任务成长失败', {
            error: String(error),
            source: resolved.source,
          });
        });

      logger.info('任务完成', {
        taskId: payload.taskId,
        exp: resolved.exp,
        source: resolved.source,
      });
    },
    disposers
  );

  const dispose = (): void => {
    for (const unsubscribe of disposers) unsubscribe();
    disposers.length = 0;
    if (taskGrowthDispose === dispose) taskGrowthDispose = null;
  };
  taskGrowthDispose = dispose;
  logger.info('成长联动已初始化');
  return dispose;
}

/**
 * 启动 Buddy 梦境集成（使用全局 EventBus）
 */
export function startDreamIntegration(): void {
  initBuddyDreamIntegration(globalEventBus);
}

/**
 * 停止 Buddy 梦境集成（释放 initBuddyDreamIntegration 注册的全部订阅）
 */
export function stopDreamIntegration(): void {
  dreamIntegrationDispose?.();
  dreamIntegrationDispose = null;
}

/**
 * 记录一轮用户对话（Buddy 成长"对话轮数"，供 ChatManager 用户消息入口埋点调用）
 * 双计数并存：不修改梦境整理会话数 totalSessions
 */
export function recordUserSession(): void {
  void growthTracker.recordUserSession().catch((error) => {
    logger.error('记录用户对话轮次失败', { error: String(error) });
  });
  // 2026-11-25（用户拍板）：首条用户消息即自动孵化（与 UI 文案「对话即孵化」一致）；
  // 已孵化时 `ensureCompanionHatched()` 直接返回既有伙伴（幂等、零写入）。
  ensureCompanionHatched();
}
