// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import type http from 'http';
import type { HandlerCtx } from './handler-utils';
// C1（2026-09-30 D-111，零散单点收尾）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('http:buddy');

/** `/v1/buddy/dreams` 支持的日志类型过滤值 */
const DREAM_LOG_TYPES = new Set([
  'dream:started',
  'dream:completed',
  'dream:failed',
  'dream:skipped',
]);
const MAX_DREAM_LOG_LIMIT = 500;

function clampQueryInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

// ========== Buddy Handlers ==========

/**
 * 处理获取 Buddy 伙伴信息请求
 */
export async function handleGetBuddy(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const companion = await (
      await getCoreAPI().getBuddyOpsPort()
    ).getBuddyCompanion();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(companion || null));
  } catch (err) {
    logger.error('读取伙伴快照失败', { error: String(err) });
    ctx.sendError(res, err);
  }
}

/**
 * 处理 Buddy 交互请求
 */
export async function handleBuddyInteract(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      ctx.sendError(res, new Error('INVALID_JSON'), 400);
      return;
    }
    const payload =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const action = payload.action;
    if (typeof action !== 'string' || action.trim().length === 0) {
      ctx.sendError(res, new Error('INVALID_ACTION'), 400);
      return;
    }
    const locale =
      typeof payload.locale === 'string' ? payload.locale : undefined;
    const buddyOps = await getCoreAPI().getBuddyOpsPort();
    const companion = await buddyOps.getBuddyCompanion();
    if (!companion) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // 契约形状保持一致（companion 为 null = 暂无伙伴）
      const noCompanionMessage =
        typeof locale === 'string' && locale.toLowerCase().startsWith('en')
          ? 'No companion hatched yet'
          : '暂无 Buddy';
      res.end(
        JSON.stringify({
          companion: null,
          message: noCompanionMessage,
        })
      );
      return;
    }
    const result = await buddyOps.executeBuddyInteraction(
      companion,
      action,
      locale
    );
    // 2026-11-25 契约收口 A：HTTP 契约 = { companion, message }
    // （此前原样回传 InteractionResult ⇒ 前端 result.companion 为 undefined，交互后伙伴"消失"）
    const updated = await buddyOps.getBuddyCompanion();
    const message = typeof result.response === 'string' ? result.response : '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        companion: updated,
        message,
      })
    );
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 处理更新伙伴资料请求（PATCH /v1/buddy/companion）
 *
 * 2026-11-25：伙伴**类型（物种）/ 名字 / 性格**由用户维护（写 config 真源）；
 * 稀有度/属性仍由 userId 派生，不接受用户改。
 */
export async function handleUpdateBuddyCompanion(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'INVALID_JSON' }));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'INVALID_PATCH' }));
      return;
    }
    const patch = parsed as Record<string, unknown>;
    const result = (await (
      await getCoreAPI().getBuddyOpsPort()
    ).updateBuddyCompanion(patch)) as {
      ok?: boolean;
      error?: string;
      companion?: unknown;
    };

    if (!result?.ok) {
      const status = result?.error === 'NOT_HATCHED' ? 404 : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: false,
          error: result?.error ?? 'INVALID_PATCH',
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, companion: result.companion }));
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 处理获取 Buddy 统计数据请求
 *
 * 2026-11-25 契约收口 A：改读成长状态（`buddy-growth.json`，与伙伴等级/经验同一真源）；
 * 原实现 `interactions`/`totalXp` 硬编码 0，且与 /companion 的口径分叉。
 */
export async function handleGetBuddyStats(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : 0;
  try {
    const growth = await (
      await getCoreAPI().getBuddyOpsPort()
    ).loadBuddyGrowthState();
    // 梦境完成数统一取 DB dream_cycles 聚合（与 /dreams、/background/status 同源）
    const dreamData = (await getCoreAPI().queryDreamCycles({
      limit: 1,
    })) as { stats?: { completed?: number } };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        interactions: num(growth.interactionCount),
        dreamsCompleted: Number(dreamData.stats?.completed) || 0,
        totalXp: num(growth.experience),
      })
    );
  } catch (err) {
    logger.error('读取伙伴统计失败', { error: String(err) });
    ctx.sendError(res, err);
  }
}

/**
 * 处理获取梦境日志请求
 */
function dreamTypeForCycleStatus(
  status: string
): 'dream:started' | 'dream:completed' | 'dream:failed' | 'dream:skipped' {
  if (status === 'failed') return 'dream:failed';
  if (status === 'skipped') return 'dream:skipped';
  if (status === 'completed' || status === 'partial') return 'dream:completed';
  return 'dream:started';
}

function summarizeDreamCycle(cycle: DreamCycleRow): string {
  if (cycle.insights?.length) return cycle.insights.join('；');
  if (cycle.errors?.length) return cycle.errors.join('；');
  return `记忆整理：处理 ${cycle.sessionsProcessed ?? 0} 条会话`;
}

export async function handleGetDreamLogs(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const urlObj = new URL(
      req.url || '',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const limit = clampQueryInt(
      urlObj.searchParams.get('limit'),
      50,
      1,
      MAX_DREAM_LOG_LIMIT
    );
    const offset = clampQueryInt(
      urlObj.searchParams.get('offset'),
      0,
      0,
      Number.MAX_SAFE_INTEGER
    );
    const typeFilter = urlObj.searchParams.get('type') || '';
    if (typeFilter && !DREAM_LOG_TYPES.has(typeFilter)) {
      ctx.sendError(res, new Error('INVALID_DREAM_TYPE'), 400);
      return;
    }

    // 2026-12-25（P1-04）：梦境事实唯一真相源 = DB dream_cycles（与 /background/status 同源）
    // 2026-12-25：分页/类型过滤下推到 DB（不再固定截断最近 500 条）；stats 走全量聚合。
    const typeStatuses: Record<string, string[] | undefined> = {
      'dream:completed': ['completed', 'partial'],
      'dream:failed': ['failed'],
      'dream:skipped': ['skipped'],
      'dream:started': [],
    };
    const statusIn = typeFilter ? typeStatuses[typeFilter] : undefined;
    const globalData = (await getCoreAPI().queryDreamCycles({
      limit: 1,
    })) as {
      cycles?: DreamCycleRow[];
      stats?: {
        total?: number;
        completed?: number;
        partial?: number;
        failed?: number;
        skipped?: number;
        totalSessions?: number;
        totalInsights?: number;
      };
    };
    const globalCycles = Array.isArray(globalData.cycles)
      ? globalData.cycles
      : [];
    const globalStats = globalData.stats ?? {};
    const completed = Number(globalStats.completed) || 0;
    const partial = Number(globalStats.partial) || 0;
    const failed = Number(globalStats.failed) || 0;
    const skipped = Number(globalStats.skipped) || 0;
    const allTotal = Number(globalStats.total) || 0;
    const total = typeFilter
      ? typeFilter === 'dream:completed'
        ? completed + partial
        : typeFilter === 'dream:failed'
          ? failed
          : typeFilter === 'dream:skipped'
            ? skipped
            : Math.max(0, allTotal - completed - partial - failed - skipped)
      : allTotal;

    let logs: Array<{
      id: string;
      type: ReturnType<typeof dreamTypeForCycleStatus>;
      taskId: string;
      summary: string;
      sessionsCount: number;
      insightsGenerated: number;
      timestamp: number;
    }> = [];
    if (typeFilter !== 'dream:started') {
      const pageData = (await getCoreAPI().queryDreamCycles({
        limit,
        offset,
        ...(statusIn ? { statusIn } : {}),
      })) as { cycles?: DreamCycleRow[] };
      const pageCycles = Array.isArray(pageData.cycles)
        ? pageData.cycles
        : [];
      logs = pageCycles
        .map((cycle) => ({
          id: cycle.cycleId,
          type: dreamTypeForCycleStatus(cycle.status ?? ''),
          taskId: cycle.cycleId,
          summary: summarizeDreamCycle(cycle),
          sessionsCount: cycle.sessionsProcessed ?? 0,
          insightsGenerated: cycle.insights?.length ?? 0,
          timestamp: cycle.completedAt ?? cycle.startedAt,
        }))
        .filter((entry) => !typeFilter || entry.type === typeFilter);
    }

    const statNumber = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    const totalSessions =
      statNumber(globalStats.totalSessions) ??
      globalCycles.reduce(
        (sum, cycle) => sum + (cycle.sessionsProcessed ?? 0),
        0
      );
    const totalInsights =
      statNumber(globalStats.totalInsights) ??
      globalCycles.reduce(
        (sum, cycle) => sum + (cycle.insights?.length ?? 0),
        0
      );
    const lastDreamAt =
      globalCycles.length > 0
        ? Math.max(
            ...globalCycles.map((cycle) => cycle.completedAt ?? cycle.startedAt)
          )
        : null;

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        logs,
        total,
        stats: {
          totalCompleted: completed,
          totalFailed: failed,
          totalSessions,
          totalInsights,
          lastDreamAt,
        },
      })
    );
  } catch (err) {
    logger.error('读取梦境日志失败', { error: String(err) });
    ctx.sendError(res, err);
  }
}

/**
 * 梦境周期行（DB 真相源 `/v1/memory/dream/cycles` 的同源字段，仅取本端展示所需）
 */
interface DreamCycleRow {
  cycleId: string;
  startedAt: number;
  completedAt?: number;
  status?: string;
  sessionsProcessed?: number;
  knowledgeFilesUpdated?: number;
  insights?: string[];
  errors?: string[];
}

/**
 * 处理获取后台任务运行状况请求
 * 聚合：Dream（记忆整理）+ Buddy 成长统计 + 最近执行日志。
 * 供前端"运行状况"面板展示，回答"功能承诺 vs 实际执行"。
 */
export async function handleGetBackgroundStatus(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const buddyOps = await getCoreAPI().getBuddyOpsPort();
    const { getBackgroundTaskLog, detectTaskAlerts } =
      await import('@openliri/infra/monitoring');

    // F-07（2026-10-29）：Dream 卡片原先读 **Buddy 梦境日志**
    // （buddyOps.getBuddyDreamStats/getBuddyDreamLogs，伙伴互动的独立存储，恒空），
    // 而真正在跑的是 MemoryDreamService 的梦境周期（DB 已 100+ 条 completed）⇒
    // 卡片「完成次数 0 / 最近执行 从未执行」与状态机 background:dream completed 自相矛盾。
    // 改为读梦境周期（数据库真相源，与 /v1/memory/dream/cycles 同源）。
    const dreamData = (await getCoreAPI().queryDreamCycles({ limit: 500 })) as {
      cycles?: DreamCycleRow[];
      stats?: {
        completed?: number;
        failed?: number;
        totalSessions?: number;
        totalInsights?: number;
      };
    };
    const cycles = dreamData.cycles ?? [];
    const lastDreamAt = cycles.reduce<number | null>((max, c) => {
      const t = c.completedAt ?? c.startedAt;
      return max === null || t > max ? t : max;
    }, null);
    const statNumber = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    const dreamStats = {
      totalCompleted: dreamData.stats?.completed ?? 0,
      totalFailed: dreamData.stats?.failed ?? 0,
      totalSessions:
        statNumber(dreamData.stats?.totalSessions) ??
        cycles.reduce((n, c) => n + (c.sessionsProcessed ?? 0), 0),
      totalInsights:
        statNumber(dreamData.stats?.totalInsights) ??
        cycles.reduce((n, c) => n + (c.insights?.length ?? 0), 0),
      lastDreamAt,
    };
    // 最近执行（UI 只消费 id / summary / timestamp）
    // 摘要只用「本周期做了什么」的描述，不复述状态字面量（状态词唯一事实源见 stateMachineCatalog）
    const recentDreamLogs = cycles.slice(0, 10).map((c) => ({
      id: c.cycleId,
      summary: c.insights?.length
        ? c.insights.join('；')
        : `记忆整理：知识文件 ${c.knowledgeFilesUpdated ?? 0} · 错误 ${c.errors?.length ?? 0}`,
      timestamp: c.completedAt ?? c.startedAt,
    }));

    // 成长统计从持久化层读取（与 DreamGrowthTracker 共享同一文件）
    const growth = await buddyOps.loadBuddyGrowthState();
    // §9.3 统一后台任务事件日志（R08-002 配套，各后台模块四态事件）
    const recentTasks = await getBackgroundTaskLog(20);
    // §9.3 阶段 2：连续失败/持续跳过提醒（阈值 3 次）
    const alerts = detectTaskAlerts();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        dream: {
          stats: dreamStats,
          recentLogs: recentDreamLogs,
        },
        buddyGrowth: {
          totalCompleted: growth.totalCompleted,
          totalSessions: growth.totalSessions,
          userSessions: growth.userSessions,
          totalInsights: growth.totalInsights,
          consecutiveDays: growth.consecutiveDays,
          taskCompletionCount: growth.taskCompletionCount,
          totalTaskExp: growth.totalTaskExp,
          unlockedAchievements: growth.unlockedAchievements,
        },
        tasks: recentTasks,
        alerts,
        generatedAt: Date.now(),
      })
    );
  } catch (err) {
    ctx.sendError(res, err);
  }
}
