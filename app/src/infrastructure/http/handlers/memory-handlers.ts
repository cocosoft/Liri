/**
 * memory-handlers.ts — 记忆系统 HTTP 处理器（从 LocalHTTPService 提取）
 */

import type http from 'http';
import fs from 'fs';
import path from 'path';
import {
  sendApiError,
  sendError,
  readRequestBody,
  checkFilePathPermission,
} from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  buildTeamMemoryNetworkStatus,
  computeTeamMemoryConfigured,
  resolveTeamSyncTriggerError,
} from './teamMemoryNetworkStatus';
// 2026-10-01 D-186（子批 C）：`SandboxPermission` 是 core 叶子 ⇒ 相对直连，消除 `infrastructure -> app`。
import { SandboxPermission } from '@openliri/kernel/sandboxPermission.js';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';

/** v1.3: 后端 MemoryType → 前端类型名映射 */
const MEMORY_TYPE_TO_FRONTEND: Record<string, string> = {
  user_fact: 'user_identity',
  user_preference: 'user_preference',
  project_knowledge: 'project_context',
  code_pattern: 'system_instruction',
  decision: 'knowledge',
};

// ---- Memory Manager（T-①07 T1-5：统一走 `@openliri/infra/memory` 进程内共享工厂，不再自建单例）----

async function getMemoryManager(): Promise<
  import('@openliri/infra/memory').MemoryManagerImpl
> {
  const { getMemoryManager: getSharedMemoryManager } =
    await import('@openliri/infra/memory');
  return getSharedMemoryManager();
}

export async function handleListMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const memories = await mm.getAllMemories();

    // v1.2: priority 缺省值归一化（存量数据可能缺失此字段）
    for (const m of memories) {
      if (m.metadata.priority === undefined) {
        m.metadata.priority = 0;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memories }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleSearchMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const query = parsedUrl.searchParams.get('query') || '';
    if (!query) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'query is required' } }));
      return;
    }

    const mm = await getMemoryManager();
    const memories = await mm.getRelevantMemories(query);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memories }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleGetMemory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  memoryId: string
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const memory = await mm.getMemory(memoryId);

    if (!memory) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Memory not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memory }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleCreateMemory(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const params = JSON.parse(body);

    if (!params.content) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'content is required' } }));
      return;
    }

    const mm = await getMemoryManager();
    const memory = await mm.createMemory({
      content: params.content,
      metadata: {
        name: params.name || '',
        description: params.description || '',
        type: params.type || 'note',
        tags: params.tags || [],
        ...(params.metadata || {}),
      },
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memory }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 处理从文件创建记忆请求
 * POST /v1/memory/create-from-file
 * 读取文件内容，将其存入记忆系统
 */
export async function handleCreateMemoryFromFile(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { filePath, name, tags } = JSON.parse(body);

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'filePath is required' } }));
      return;
    }

    // 沙箱权限检查
    if (!checkFilePathPermission(filePath, SandboxPermission.READ_FILE)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Access denied: file path not in whitelist' },
        })
      );
      return;
    }

    const { readFile } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const { basename } = await import('path');

    if (!existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'File not found' } }));
      return;
    }

    const content = await readFile(filePath, 'utf-8');
    const fileName = basename(filePath);

    const mm = await getMemoryManager();
    const now = new Date();
    const memory = await mm.createMemory({
      content,
      metadata: {
        name: name || fileName,
        description: `从文件 ${fileName} 导入`,
        type: 'knowledge',
        createdAt: now,
        updatedAt: now,
        tags: tags || ['file-import'],
        source: filePath,
      },
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memory, fileName }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleUpdateMemory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  memoryId: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const updates = JSON.parse(body);

    const mm = await getMemoryManager();
    const memory = await mm.updateMemory(memoryId, updates);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memory }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleDeleteMemory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  memoryId: string
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    await mm.deleteMemory(memoryId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleDeleteAllMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const count = await mm.deleteAllMemories();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, deletedCount: count }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleGetMemorySummary(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  memoryId: string
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const memory = await mm.getMemory(memoryId);

    if (!memory) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Memory not found' } }));
      return;
    }

    const summary = {
      id: memory.id,
      contentPreview:
        memory.content.length > 200
          ? memory.content.slice(0, 200) + '...'
          : memory.content,
      type: memory.metadata.type || 'unknown',
      tags: memory.metadata.tags || [],
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt,
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, summary }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleGetMemoryWeights(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const allMemories = await mm.getAllMemories();

    // v1.2: 单次遍历，按后端类型分组累加
    const countMap: Record<string, number> = {};
    const weightMap: Record<string, number> = {};
    for (const m of allMemories) {
      const type = m.metadata?.type || 'unknown';
      countMap[type] = (countMap[type] || 0) + 1;
      weightMap[type] =
        (weightMap[type] || 0) + Math.max(1, m.metadata?.priority || 0);
    }

    // 映射为前端类型名，构建 weights 数组
    const weights = Object.keys(countMap).map((backendType) => {
      const frontendType = MEMORY_TYPE_TO_FRONTEND[backendType] || backendType;
      const count = countMap[backendType];
      const totalWeight = weightMap[backendType] || 0;
      return {
        type: frontendType,
        count,
        totalWeight,
        averageWeight: count > 0 ? totalWeight / count : 0,
      };
    });

    weights.sort((a, b) => b.count - a.count);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        weights,
        totalMemories: allMemories.length,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleGetSyncStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  // v1.2: 旧端点已废弃，返回 410 Gone
  res.writeHead(410, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: {
        message:
          'This endpoint has been removed. Use GET /v1/memory/stats instead.',
      },
    })
  );
}

export async function handleGetStats(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const allMemories = await mm.getAllMemories();
    const now = Date.now();

    // stats: 统计信息
    const withVectors = allMemories.filter(
      (m) => !!(m.metadata as unknown as Record<string, unknown>).vectorId
    ).length;
    const byType: Record<string, number> = {};
    for (const m of allMemories) {
      const backendType = m.metadata?.type || 'unknown';
      const frontendType = MEMORY_TYPE_TO_FRONTEND[backendType] || backendType;
      byType[frontendType] = (byType[frontendType] || 0) + 1;
    }
    const recentCount = allMemories.filter(
      (m) => now - m.createdAt.getTime() < 7 * 24 * 60 * 60 * 1000
    ).length;

    // aging: 陈化信息
    const expiring = await mm.getExpiringMemories();
    const oldestMemoryMs =
      allMemories.length > 0
        ? Math.min(...allMemories.map((m) => m.createdAt.getTime()))
        : now;
    const oldestMemoryAge = Math.floor(
      (now - oldestMemoryMs) / (24 * 60 * 60 * 1000)
    );

    // index: 索引信息
    const indexedCount = mm.getRetriever().getIndexSize();
    const vectorCacheSize = allMemories.filter(
      (m) => !!(m.metadata as unknown as Record<string, unknown>).vectorId
    ).length;

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        stats: {
          totalMemories: allMemories.length,
          withVectors,
          byType,
          recentCount,
          aging: {
            expiringCount: expiring.length,
            oldestMemoryAge,
            lastCleanupAt: mm.getLastCleanupAt(),
          },
          index: {
            indexedCount,
            vectorCacheSize,
          },
        },
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleSyncMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const cleanedCount = await mm.cleanupExpiredMemories();
    await mm.buildMemoryIndex();
    const remainingCount = (await mm.getAllMemories()).length;

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        result: {
          cleanedCount,
          remainingCount,
          reindexed: true,
        },
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleConsolidateMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const allMemories = await mm.getAllMemories();

    const { MemoryConsolidator } =
      await import('@openliri/infra/memory/consolidation/MemoryConsolidator');
    const consolidator = new MemoryConsolidator({ similarityThreshold: 0.85 });
    // 用分片让出版本：`findDuplicates` 是 O(n²) 成对比较（实测 n=576 同步块 ~1.1s，库更大时增长），
    // 不能在 HTTP 请求线程上整段同步跑 —— 同 `.trae/specs/memory-dedup-blocking-rootfix.md` §2 D2
    // 的原则「即使要跑，也不许冻结」。返回结构与判据逐字不变，仅改为逐块 `setImmediate` 让出。
    const dedupResult = await consolidator.findDuplicatesChunked(
      allMemories.map((m) => ({
        id: m.id,
        content: m.content,
        createdAt: m.createdAt.getTime(),
      }))
    );

    // 对每组重复：保留第一条，删除其余
    const removedIds: string[] = [];
    try {
      for (const group of dedupResult.duplicates) {
        for (let i = 1; i < group.length; i++) {
          await mm.deleteMemory(group[i]);
          removedIds.push(group[i]);
        }
      }
    } finally {
      // 确保索引重建即使删除失败也执行
      await mm.buildMemoryIndex();
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        result: {
          duplicateGroups: dedupResult.duplicates.length,
          totalRemoved: dedupResult.totalRemoved,
          spaceSaved: dedupResult.spaceSaved,
          removedIds,
        },
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * POST /v1/memory/dream — 手动触发一轮梦境
 *
 * 2026-11-25：改经 `DreamEngine.triggerDream()`（与 cron / 空闲触发同一管线），
 * 确保写 `dream_cycles` + 广播 `dream:cycle:completed`（伙伴经验随之增长）。
 * 引擎未启动 / 已有周期在运行 ⇒ 明确报错，不静默回退到只精炼记忆。
 */
export async function handleDreamMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { triggerManualDream } =
      await import('@openliri/infra/chronos/maintenance/ChronosBackgroundHousekeeping');
    const outcome = await triggerManualDream();

    if (outcome === 'not_running') {
      sendApiError(res, {
        status: 503,
        code: 'dream_not_running',
        message: '梦境引擎未启动（后台维护未运行），本次未执行梦境',
      });
      return;
    }
    if (outcome === 'busy') {
      sendApiError(res, {
        status: 409,
        code: 'dream_busy',
        message: '梦境周期正在进行中，请稍后再试',
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        result: { triggered: true, source: 'manual' },
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * GET /v1/memory/dream/cycles — 梦境周期列表
 */
export async function handleDreamCyclesList(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    // 2026-09-30（台账 D-87，C1「口径 C」）：改经 CoreAPI 门面，消除 service → app 跨层引用
    const result = await getCoreAPI().listDreamCycles({
      page: parseInt(parsedUrl.searchParams.get('page') || '1'),
      pageSize: parseInt(parsedUrl.searchParams.get('pageSize') || '20'),
      triggerSource: parsedUrl.searchParams.get('triggerSource') || undefined,
      status: parsedUrl.searchParams.get('status') || undefined,
      startTime: parsedUrl.searchParams.get('startTime')
        ? parseInt(parsedUrl.searchParams.get('startTime')!)
        : undefined,
      endTime: parsedUrl.searchParams.get('endTime')
        ? parseInt(parsedUrl.searchParams.get('endTime')!)
        : undefined,
      sortOrder:
        (parsedUrl.searchParams.get('sortOrder') as 'asc' | 'desc') || 'desc',
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, ...result }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * GET /v1/memory/dream/cycles/analytics — 梦境周期分析视图（DB 镜像：列表 + 全量统计）
 * 参数：from/to（completed_at，ms，非有限数忽略）/ triggerSource（大小写敏感）/
 *       status（非 completed|partial|failed|skipped 忽略）/ limit（缺省 50，上限 500，非法回默认）
 */
export async function handleDreamCycleAnalytics(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const p = parsedUrl.searchParams;
    const finite = (v: string | null): number | undefined => {
      if (v === null) return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const rawStatus = p.get('status');
    const status =
      rawStatus !== null &&
      (rawStatus === 'completed' ||
        rawStatus === 'partial' ||
        rawStatus === 'failed' ||
        rawStatus === 'skipped')
        ? rawStatus
        : undefined;
    const rawLimit = p.get('limit');
    // 非法值（NaN/<1）由 DreamCycleDb.resolveLimit 回默认 50；>500 截 500
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    const filter = {
      from: finite(p.get('from')),
      to: finite(p.get('to')),
      triggerSource: p.get('triggerSource') || undefined,
      status,
      limit,
    };
    const { cycles, stats } = await getCoreAPI().queryDreamCycles(filter);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, cycles, stats }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * GET /v1/memory/dream/cycles/:cycleId — 梦境周期详情
 */
export async function handleDreamCycleDetail(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cycleId: string
): Promise<void> {
  try {
    const cycle = await getCoreAPI().getDreamCycle(cycleId);

    if (!cycle) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'Dream cycle not found', cycleId } })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, cycle }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * GET /v1/memory/team/status — 团队记忆同步状态（Phase 3 审阅入口，2026-11-25）
 *
 * 数据源：`MemoryManager` 的团队同步状态 + `memory.teamSync.*` 配置（与 CLI 同源）；
 * `network` 为网络版同步器状态（2N-4 设置页状态，只读；DTO 见 `teamMemoryNetworkStatus.ts`）。
 */
export async function handleGetTeamMemoryStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const { configManager } = await import('@openliri/infra/config');
    const sharedDir = (
      configManager.getValue<string>('memory.teamSync.sharedDir', '') ?? ''
    ).trim();
    const enabled =
      configManager.getValue<boolean>('memory.teamSync.enabled', false) ===
      true;
    const lastSync = mm.getTeamMemoryLastSyncTime();
    // 网络版同步器：按需导入（默认关；未启用时 configured=false，不发请求）
    const { defaultTeamMemorySyncService } =
      await import('@openliri/infra/memory/services/TeamMemorySyncService');
    const network = buildTeamMemoryNetworkStatus(defaultTeamMemorySyncService);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        // 2N-11：共享目录或网络任一可用即为已配置（原判定只看 sharedDir，
        // 网络-only 配置时设置页会整体显示"未启用"）
        configured: computeTeamMemoryConfigured({
          enabled,
          sharedDir,
          networkConfigured: network.configured,
        }),
        sharedConfigured: enabled && Boolean(sharedDir),
        sharedDir,
        status: mm.getTeamMemorySyncStatus(),
        lastSyncAt: lastSync ? lastSync.getTime() : null,
        records: mm.getTeamMemorySyncRecords(10),
        network,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * GET /v1/memory/team/audit — 团队记忆同步审计报表（Phase 2N-7，2026-11-25）
 *
 * 只读聚合 `<team-memory>/sync-history.jsonl`（共享目录版与网络版每轮各一行）；
 * 文件缺失 ⇒ 空报表（`cycles=0`），**不伪造**"从未出错"的结论。
 */
export async function handleGetTeamSyncAudit(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { defaultTeamMemorySyncService } =
      await import('@openliri/infra/memory/services/TeamMemorySyncService');
    const { readTeamSyncHistory, buildTeamSyncAuditReport } =
      await import('@openliri/infra/memory/services/TeamSyncAuditReport');
    const records = await readTeamSyncHistory(
      defaultTeamMemorySyncService.getConfig().localDir
    );
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        report: buildTeamSyncAuditReport(records),
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 团队记忆同步的机器码 → 人读文案（唯一映射）。
 *
 * 2026-12-12（P2 剩余批次）：错误载荷统一为 `{ error: { code, message } }`，
 * 原先只回机器码（`error: 'NOT_CONFIGURED'`）⇒ 前端 `extractApiErrorMessage`
 * 取不到 `error.message`，只能显示 axios 的 "Request failed with status code 400"。
 */
const TEAM_SYNC_ERROR_MESSAGES: Record<string, string> = {
  NOT_ENABLED: '团队记忆同步总开关未开启（memory.teamSync.enabled）',
  NOT_CONFIGURED:
    '未配置团队记忆同步（memory.teamSync.serverUrl 或 sharedDir）',
  SYNC_IN_PROGRESS: '已有同步在进行中，请稍后再试',
  INVALID_REQUEST: '请求体不是合法 JSON',
  RESOLVE_FAILED: '冲突采纳失败（某一侧缺失，或源内容含密钥被拒）',
};

/** 机器码 → `sendApiError` 的 `code`（小写）与 `message`（缺文案时回退机器码） */
function teamSyncApiError(code: string): { code: string; message: string } {
  return {
    code: code.toLowerCase(),
    message: TEAM_SYNC_ERROR_MESSAGES[code] ?? code,
  };
}

/**
 * POST /v1/memory/team/sync — 手动触发一轮网络同步（Phase 2N-8，2026-11-25）
 *
 * body（可选）`{ full?: boolean }`：`full=true` ⇒ 清空基线做全量重同步
 * （与自动周期共用同一状态机，因此同样受"单飞"约束）。
 *
 * 状态码（载荷统一 `{ error: { code, message } }`）：
 * - 400 `not_enabled`：总开关 `memory.teamSync.enabled` 未开启（2N-16：开关关 ⇒ 零请求）
 * - 400 `not_configured`：未配置 `memory.teamSync.serverUrl`（**不伪造成功**）
 * - 400 `invalid_request`：body 不是合法 JSON
 * - 409 `sync_in_progress`：已有同步在跑（不排队、不并发覆盖基线）
 * - 200 `{ success, result }`：已执行完一轮，`result.errors` 如实返回本轮错误
 */
export async function handleTriggerTeamSync(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  let full = false;
  try {
    const body = await readRequestBody(req);
    if (body.trim()) {
      const parsed = JSON.parse(body) as { full?: unknown };
      full = parsed.full === true;
    }
  } catch {
    sendApiError(res, {
      status: 400,
      ...teamSyncApiError('INVALID_REQUEST'),
    });
    return;
  }

  try {
    const {
      defaultTeamMemorySyncService,
      isTeamMemorySyncEnabled,
      SyncStatus,
    } = await import('@openliri/infra/memory/services/TeamMemorySyncService');
    const triggerError = resolveTeamSyncTriggerError({
      enabled: isTeamMemorySyncEnabled(),
      serverUrl: defaultTeamMemorySyncService.getConfig().serverUrl,
      syncing: defaultTeamMemorySyncService.getStatus() === SyncStatus.SYNCING,
    });
    if (triggerError) {
      sendApiError(res, {
        status: triggerError === 'SYNC_IN_PROGRESS' ? 409 : 400,
        ...teamSyncApiError(triggerError),
      });
      return;
    }

    const result = full
      ? await defaultTeamMemorySyncService.fullSync()
      : await defaultTeamMemorySyncService.sync();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: result.success, result }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * GET /v1/memory/team/conflicts — 冲突候选列表（只读，不自动改写任何一侧）
 *
 * Phase 2N-8（2026-11-25）：候选有**两个写入源** —— 共享目录版写
 * `resolveTeamMemoryDir()`，网络版写同步器 `config.localDir`（2N-5）。
 * 自定义 `localDir` 时二者不同源，原实现只读前者 ⇒ 网络候选在设置页不可见、
 * 无法人工采纳。现合并两处并去重（同 id 优先网络候选，与
 * `handleResolveTeamConflict` 先判 `source:'network'` 的入口顺序一致）。
 */
export async function handleGetTeamConflicts(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { resolveTeamMemoryDir } =
      await import('@openliri/infra/environment');
    const { readMergedTeamConflicts } =
      await import('@openliri/infra/memory/services/TeamMemorySharedDirSync');
    const { defaultTeamMemorySyncService } =
      await import('@openliri/infra/memory/services/TeamMemorySyncService');
    const { configManager } = await import('@openliri/infra/config');
    const sharedDir = (
      configManager.getValue<string>('memory.teamSync.sharedDir', '') ?? ''
    ).trim();
    const networkConfig = defaultTeamMemorySyncService.getConfig();
    const payload = await readMergedTeamConflicts([
      networkConfig.localDir,
      resolveTeamMemoryDir(),
    ]);
    const candidates = payload.candidates ?? [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        // 共享目录或网络任一已配置 ⇒ 都可以产生候选（2N-8 合并读取）
        configured: Boolean(sharedDir) || Boolean(networkConfig.serverUrl),
        sharedDir,
        generatedAt: payload.generatedAt ?? null,
        total: payload.total ?? candidates.length,
        candidates,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * POST /v1/memory/team/conflicts/resolve — 人工采纳冲突的一侧
 *
 * body `{ id, resolution: 'keep_local' | 'keep_shared' }`；
 * 源内容命中密钥时由基础设施层 fail-closed 拒绝（返回 409）。
 */
export async function handleResolveTeamConflict(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { id, resolution } = JSON.parse(body) as {
      id?: string;
      resolution?: string;
    };
    if (!id || (resolution !== 'keep_local' && resolution !== 'keep_shared')) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message:
          '请求体缺少合法的 id 或 resolution（keep_local / keep_shared）',
      });
      return;
    }

    const { configManager } = await import('@openliri/infra/config');
    const sharedDir = (
      configManager.getValue<string>('memory.teamSync.sharedDir', '') ?? ''
    ).trim();

    const sharedDirSync =
      await import('@openliri/infra/memory/services/TeamMemorySharedDirSync');
    const { defaultTeamMemorySyncService } =
      await import('@openliri/infra/memory/services/TeamMemorySyncService');

    // 网络候选（2N-5；2N-10 起与 CLI 共用 `resolveConflictCandidate` 判定）：
    // 没有本地/远端文件路径，走同步器的人工采纳入口（网络版不需要 sharedDir 配置）。
    const networkOutcome =
      await defaultTeamMemorySyncService.resolveConflictCandidate(
        id,
        resolution
      );
    if (networkOutcome === 'not_configured') {
      sendApiError(res, {
        status: 400,
        ...teamSyncApiError('NOT_CONFIGURED'),
      });
      return;
    }
    if (networkOutcome === 'not_resolved') {
      sendApiError(res, {
        status: 409,
        ...teamSyncApiError('RESOLVE_FAILED'),
      });
      return;
    }
    if (networkOutcome === 'resolved') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ success: true, id, resolution, source: 'network' })
      );
      return;
    }

    if (!sharedDir) {
      sendApiError(res, {
        status: 400,
        ...teamSyncApiError('NOT_CONFIGURED'),
      });
      return;
    }

    const { resolveTeamMemoryDir } =
      await import('@openliri/infra/environment');
    const ok = await sharedDirSync.resolveTeamConflict({
      id,
      teamDir: resolveTeamMemoryDir(),
      sharedDir,
      resolution,
    });
    if (!ok) {
      sendApiError(res, {
        status: 409,
        ...teamSyncApiError('RESOLVE_FAILED'),
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, id, resolution }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 处理文件打开请求
 * GET /api/file/open?path=<encoded_path>
 * 在 Tauri WebView 中点击文件链接时调用，通过 child_process 在系统默认程序中打开文件
 */
export async function handleFileOpen(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = parsedUrl.searchParams.get('path');

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path parameter' } }));
      return;
    }

    const { spawn } = await import('child_process');

    // 安全校验：路径必须在 pyappHome 范围内
    const { isPathWithin, resolvePyappHome } =
      await import('@openliri/infra/environment');
    const home = resolvePyappHome();
    if (!isPathWithin(home, filePath)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Access denied: path outside allowed directory' },
        })
      );
      return;
    }

    // 安全校验：禁止文件名含双引号，防止命令注入
    if (filePath.includes('"')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Invalid path: contains illegal characters' },
        })
      );
      return;
    }

    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '""', filePath], {
        shell: false,
        stdio: 'ignore',
        detached: true,
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [filePath], {
        shell: false,
        stdio: 'ignore',
        detached: true,
      });
      child.unref();
    } else {
      const child = spawn('xdg-open', [filePath], {
        shell: false,
        stdio: 'ignore',
        detached: true,
      });
      child.unref();
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'file_open',
      context: { path: req.url },
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `Failed to open file: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/**
 * 处理文件读取请求
 * GET /api/file/read?path=<encoded_path>
 * 读取文件内容并返回，支持代码/Markdown/JSON/图片等类型
 */
export async function handleFileRead(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = parsedUrl.searchParams.get('path');

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path parameter' } }));
      return;
    }

    // 安全校验：路径必须在 pyappHome 范围内
    const { isPathWithin, resolvePyappHome } =
      await import('@openliri/infra/environment');
    const home = resolvePyappHome();
    if (!isPathWithin(home, filePath)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Access denied' } }));
      return;
    }

    // 检查文件是否存在
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `File not found: ${filePath}` } })
      );
      return;
    }

    const stats = fs.statSync(filePath);
    const size = stats.size;

    // 判断文件 MIME 类型
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '.bmp': 'image/bmp',
    };

    // 图片文件：返回 base64
    if (mimeTypes[ext]) {
      const imageBuffer = fs.readFileSync(filePath);
      const base64 = imageBuffer.toString('base64');
      const dataUri = `data:${mimeTypes[ext]};base64,${base64}`;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: dataUri,
          type: 'image',
          size,
          language: undefined,
        })
      );
      return;
    }

    // 不支持预览的二进制文件
    const binaryExts = [
      '.exe',
      '.zip',
      '.rar',
      '.7z',
      '.gz',
      '.tar',
      '.dll',
      '.so',
      '.dylib',
      '.bin',
      '.dat',
      '.wasm',
      '.pdf',
    ];
    if (binaryExts.includes(ext)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: `不支持预览该文件类型 (${ext})`,
          type: 'text',
          size,
          language: undefined,
        })
      );
      return;
    }

    // 文本文件：读取内容
    const maxPreviewSize = 1 * 1024 * 1024; // 1MB
    let content: string;
    if (size > maxPreviewSize) {
      const fd = fs.openSync(filePath, 'r');
      const buffer = Buffer.alloc(maxPreviewSize);
      fs.readSync(fd, buffer, 0, maxPreviewSize, 0);
      fs.closeSync(fd);
      content =
        buffer.toString('utf-8') + '\n\n... 文件过大，仅显示前 1MB 内容';
    } else {
      content = fs.readFileSync(filePath, 'utf-8');
    }

    // 根据扩展名判断类型和语言
    const typeMap: Record<string, { type: string; language?: string }> = {
      '.ts': { type: 'code', language: 'typescript' },
      '.tsx': { type: 'code', language: 'tsx' },
      '.js': { type: 'code', language: 'javascript' },
      '.jsx': { type: 'code', language: 'jsx' },
      '.py': { type: 'code', language: 'python' },
      '.rs': { type: 'code', language: 'rust' },
      '.go': { type: 'code', language: 'go' },
      '.java': { type: 'code', language: 'java' },
      '.c': { type: 'code', language: 'c' },
      '.cpp': { type: 'code', language: 'cpp' },
      '.h': { type: 'code', language: 'c' },
      '.hpp': { type: 'code', language: 'cpp' },
      '.css': { type: 'code', language: 'css' },
      '.scss': { type: 'code', language: 'scss' },
      '.html': { type: 'html' },
      '.htm': { type: 'html' },
      '.xml': { type: 'code', language: 'xml' },
      '.yaml': { type: 'yaml', language: 'yaml' },
      '.yml': { type: 'yaml', language: 'yaml' },
      '.toml': { type: 'yaml', language: 'toml' },
      '.json': { type: 'json', language: 'json' },
      '.md': { type: 'markdown', language: 'markdown' },
      '.mdx': { type: 'markdown', language: 'mdx' },
      '.txt': { type: 'text', language: undefined },
      '.log': { type: 'text', language: undefined },
      '.csv': { type: 'text', language: undefined },
      '.env': { type: 'text', language: undefined },
      '.sql': { type: 'code', language: 'sql' },
      '.sh': { type: 'code', language: 'bash' },
      '.bash': { type: 'code', language: 'bash' },
      '.zsh': { type: 'code', language: 'bash' },
      '.ps1': { type: 'code', language: 'powershell' },
      '.bat': { type: 'code', language: 'batch' },
      '.cmd': { type: 'code', language: 'batch' },
      '.rb': { type: 'code', language: 'ruby' },
      '.php': { type: 'code', language: 'php' },
      '.swift': { type: 'code', language: 'swift' },
      '.kt': { type: 'code', language: 'kotlin' },
      '.scala': { type: 'code', language: 'scala' },
      '.r': { type: 'code', language: 'r' },
      '.lua': { type: 'code', language: 'lua' },
      '.dart': { type: 'code', language: 'dart' },
      '.vue': { type: 'code', language: 'vue' },
      '.svelte': { type: 'code', language: 'svelte' },
      '.astro': { type: 'code', language: 'astro' },
      '.graphql': { type: 'code', language: 'graphql' },
      '.prisma': { type: 'code', language: 'prisma' },
      '.tf': { type: 'code', language: 'hcl' },
      '.dockerfile': { type: 'code', language: 'dockerfile' },
      '.makefile': { type: 'code', language: 'makefile' },
    };

    const fileInfo = typeMap[ext] || { type: 'text', language: undefined };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        content,
        type: fileInfo.type,
        size,
        language: fileInfo.language,
      })
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await handleError(err, {
      module: 'infra:handler:memory',
      action: 'file_read',
      context: { path: req.url },
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `Failed to read file: ${message}`,
    });
  }
}

/**
 * 处理获取基础路径请求
 * GET /api/file/paths
 * 返回所有已知的基础目录路径，供前端解析不完整的文件路径使用
 */
export async function handleFilePaths(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const {
    resolveProjectRoot,
    resolvePyappHome,
    resolveOutputDir,
    resolveDownloadsDir,
    resolveDataDir,
    resolveDocsDir,
  } = await import('@openliri/infra/environment');
  const projectRoot = resolveProjectRoot();
  const basePaths = {
    projectRoot,
    pyappHome: resolvePyappHome(),
    outputDir: resolveOutputDir(),
    downloadsDir: resolveDownloadsDir(),
    dataDir: resolveDataDir(),
    docsDir: resolveDocsDir(),
    appDir: path.join(projectRoot, 'app'),
    clientDir: path.join(projectRoot, 'client'),
  };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(basePaths));
}

/**
 * 处理文件预览转换请求
 * GET /api/file/preview?path=<encoded_path>
 * 对 Office 文件（pdf/docx/pptx）自动转换为 Markdown 后返回，
 * 非 Office 文件降级为纯文本预览（用于前端在转换失败时的兜底展示）
 */
export async function handleFilePreview(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = parsedUrl.searchParams.get('path');

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path parameter' } }));
      return;
    }

    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `File not found: ${filePath}` } })
      );
      return;
    }

    const stats = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();

    // Office 文件扩展名：使用 ConverterEngine 转为 Markdown
    const officeExts = ['.pdf', '.docx', '.pptx', '.xlsx'];

    if (officeExts.includes(ext)) {
      const coreAPI = getCoreAPI();
      const result = await coreAPI.convertFile({ filePath });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: result.markdown,
          type: 'markdown',
          size: stats.size,
          language: 'markdown',
          title: result.title,
        })
      );
      return;
    }

    // 非 Office 文件：读取纯文本内容降级预览
    const content = fs.readFileSync(filePath, 'utf-8');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        content,
        type: 'text',
        size: stats.size,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'file_preview',
      context: { path: req.url },
    });
    const message = err instanceof Error ? err.message : String(err);
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `Failed to preview file: ${message}`,
    });
  }
}

/**
 * 处理文件流播放请求（音视频）
 * GET /api/file/stream?path=<encoded_path>
 * 返回文件二进制流，支持 Range 请求用于视频拖动/音频 seek
 */
export async function handleFileStream(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = parsedUrl.searchParams.get('path');

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path parameter' } }));
      return;
    }

    // 安全校验：与 read/preview/html 共用同一白名单。
    // 2026-12-07 修复：此前只允许 `~/.pyapp` ⇒ 项目 sandbox 内的
    // docx/xlsx/pptx（OfficePreview 走本接口）与音视频一律 403、无法预览。
    const { isPathAllowed } = await import('./file-access-handlers');
    if (!(await isPathAllowed(filePath))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Access denied' } }));
      return;
    }

    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'File not found' } }));
      return;
    }

    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    const ext = path.extname(filePath).toLowerCase();

    // 音视频 MIME 类型映射
    const mimeTypes: Record<string, string> = {
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.aac': 'audio/aac',
      '.m4a': 'audio/mp4',
      '.flac': 'audio/flac',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.avi': 'video/x-msvideo',
      '.mkv': 'video/x-matroska',
    };
    const contentType = mimeTypes[ext] || 'application/octet-stream';

    // Range 请求支持（视频拖动/音频 seek）
    const range = req.headers.range;
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const chunkSize = end - start + 1;

      const fileStream = fs.createReadStream(filePath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType,
      });
      fileStream.pipe(res);
      return;
    }

    // 无 Range 请求：完整返回
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await handleError(err, {
      module: 'infra:handler:memory',
      action: 'file_stream',
      context: { path: req.url },
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: `Stream failed: ${message}`,
      });
    }
  }
}
