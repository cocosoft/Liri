// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 启动期清扫陈旧临时会话（A1 临时对话的生命周期收口，2026-12-12）
 *
 * **问题（真机核对）**：`temporary` 只是**可见性标记** —— `LiteSessionLister` / FTS /
 * 记忆提炼都会把它过滤掉，但会话本身照常落盘
 * （`sessions/<分区>/<id>/{session.json, events.jsonl, messages.jsonl}`）。
 * 历史列表（`?lite=true`）看不到它们 ⇒ UI 没有删除入口；运行期也**没有**定时剪枝
 * （`SessionPruner` 只挂在 `POST /v1/sessions/prune` / `bun run prune:sessions` 等手动路径）
 * ⇒ 被放弃的临时会话（切一次临时开关各建一个新会话）会永久留在磁盘，其 Inbox 审批项
 * 与检查点一并滞留。
 *
 * **口径（2026-12-12 用户裁定）**：
 *  ① 前端「退出临时模式即删旧临时会话」（`TemporarySessionToggle`）；
 *  ② 启动期扫一遍：`temporary === true` 且**非当前会话**、最后活动早于 TTL 的会话
 *     ⇒ 走完整级联删除（Inbox 审批项 / 检查点 / 工具作用域 / 事件日志缓存）。
 *
 * **为什么是「非当前 + TTL」**：临时会话跨刷新/崩溃由后端 `current` 指回
 * （前端 `loadChatSessions` 据 `GET current` 恢复），删掉当前会话会让「刷新保留临时状态」
 * 失效；TTL 保证仍在使用的临时会话至少留住一个重启周期。
 *
 * 本模块只做判定 + 注入式删除（不直连存储）：便于单测，且不新增 chat → storage 的边。
 */
import { getLogger } from '@openliri/infra/monitoring';
import {
  MS_PER_HOUR,
  TEMPORARY_SESSION_TTL_MS,
} from '@openliri/infra/constants';

const logger = getLogger('chat:manager:temporarySessionSweep');

/**
 * 陈旧阈值：临时会话最后活动早于此值**且**非当前会话才回收。
 *
 * 数值定义在常量唯一家 `packages/infra/src/constants/common.ts`（A 类，非环境可调），
 * 这里只做转出，避免调用方为了拿阈值而多一条 import 边。
 */
export { TEMPORARY_SESSION_TTL_MS };

/** 判定所需的最小会话投影（`UnifiedSession` / `SessionInfo` 结构兼容） */
export interface TemporarySessionCandidate {
  id: string;
  updatedAt?: Date | string | number;
  /** 只声明判据字段：`SessionMetadata` 无索引签名，不能写成 `Record<string, unknown>` */
  metadata?: { temporary?: unknown };
}

export interface TemporarySessionSweepDeps {
  /**
   * 全量会话清单（**必须含临时会话**）。
   *
   * 生产 = `SessionGateway.listSessions({ includeTemporary: true })`（**持久层**）——
   * 不能用 `CoreAPI.listSessions()`：那是内存投影，重启后临时会话已不在内存里，
   * 恰好会漏掉本函数要清的那些。
   */
  listSessions: () => Promise<TemporarySessionCandidate[]>;
  /** 后端「当前会话」id（前端刷新/重连据此恢复）—— 永不回收 */
  getCurrentSessionId: () => string | undefined;
  /** 级联删除（生产 = `CoreAPI.deleteSession()` ⇒ `ChatManager` 级联回收） */
  deleteSession: (sessionId: string) => Promise<void>;
  /** 判定用时钟（单测注入） */
  now?: () => number;
  /** 陈旧阈值（单测注入） */
  ttlMs?: number;
}

export interface TemporarySessionSweepStats {
  /** 命中的临时会话数（已排除非临时会话） */
  scanned: number;
  deletedIds: string[];
  kept: number;
  failed: number;
}

/** `updatedAt` 可来自持久层（ISO 字符串）或内存投影（Date / 毫秒数） */
function toTimestamp(
  value: TemporarySessionCandidate['updatedAt']
): number | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.getTime() : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * 扫一遍临时会话，回收「非当前 + 超 TTL」的那些。
 *
 * 幂等：判定只依赖持久化标记与时间戳；删过的会话不会再出现在清单里。
 * 失败隔离：单个删除失败只记 `failed`，不中断其余会话。
 */
export async function sweepStaleTemporarySessions(
  deps: TemporarySessionSweepDeps
): Promise<TemporarySessionSweepStats> {
  const now = deps.now?.() ?? Date.now();
  const ttlMs = deps.ttlMs ?? TEMPORARY_SESSION_TTL_MS;
  const currentId = deps.getCurrentSessionId();
  const sessions = await deps.listSessions();

  const stats: TemporarySessionSweepStats = {
    scanned: 0,
    deletedIds: [],
    kept: 0,
    failed: 0,
  };

  for (const session of sessions) {
    // 只处理临时会话（CS02：基于持久化标记，不看标题/文本）
    if (session.metadata?.temporary !== true) continue;
    stats.scanned += 1;

    if (session.id === currentId) {
      stats.kept += 1;
      continue;
    }

    const updatedAt = toTimestamp(session.updatedAt);
    // 时间不可解析 ⇒ 无法证明陈旧，宁可保留（不猜）；恰好等于 TTL 也算仍在保留期
    if (updatedAt === null || now - updatedAt <= ttlMs) {
      stats.kept += 1;
      continue;
    }

    try {
      await deps.deleteSession(session.id);
      stats.deletedIds.push(session.id);
    } catch (err) {
      stats.failed += 1;
      logger.warn('清扫陈旧临时会话失败，跳过', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (stats.deletedIds.length > 0 || stats.failed > 0) {
    logger.info('启动清扫：陈旧临时会话已回收', {
      scanned: stats.scanned,
      deleted: stats.deletedIds.length,
      kept: stats.kept,
      failed: stats.failed,
      ttlHours: Math.round(ttlMs / MS_PER_HOUR),
    });
  }

  return stats;
}
