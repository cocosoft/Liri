/**
 * ProjectHistoryStore — 项目讨论记录追加式落盘
 *
 * 存储格式：~/.pyapp/data/history/<projectId>/YYYY-MM-DD.jsonl
 * 每行一条 HistoryEntry JSON，追加写入（append-only）。
 *
 * 两级展示：
 *   L1: 按 sessionId + 日期折叠 → 摘要（消息数、关键话题）
 *   L2: 展开后显示逐条记录（消息/决策/工具调用/PDCA阶段）
 *
 * 写入者：ChatManager._finalizeStreamMessage、ImplicitEngineHook.persist
 */

import { join } from 'path';
import {
  existsSync,
  mkdirSync,
  appendFileSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from 'fs';
import {
  isSafePathSegment,
  resolveDataSubDir,
} from '@openliri/infra/environment';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';

const logger = getLogger('project:HistoryStore');

/** 本地日期文件名 YYYY-MM-DD（与历史文件按本地日期归档口径一致） */
function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export type HistoryEntryType =
  | 'message'
  | 'decision'
  | 'tool_call'
  | 'pdca_phase'
  | 'context_change';

const VALID_HISTORY_TYPES: readonly HistoryEntryType[] = [
  'message',
  'decision',
  'tool_call',
  'pdca_phase',
  'context_change',
];

export interface HistoryEntry {
  /** 时间戳 */
  ts: string;
  /** 所属会话 */
  sessionId: string;
  /** 条目类型 */
  type: HistoryEntryType;
  /** 一级摘要（折叠时显示） */
  summary: string;
  /** 二级详情（展开时显示，可选） */
  detail?: string;
  /** 消息 ID（关联回聊天消息） */
  messageId?: string;
  /** PDCA 阶段（仅 pdca_phase 类型） */
  pdcaPhase?: string;
  /** 是否内部轨迹（PDCA 引擎内部步骤，默认隐藏） */
  internal?: boolean;
}

/** #1046：历史保留策略（默认保留 90 天 / 最多 366 个日文件，可用 env 覆盖） */
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_PROJECT_HISTORY_MAX_FILES = 366;
const HISTORY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

function resolveRetentionDays(): number {
  const raw = readUtilEnv('LIRI_PROJECT_HISTORY_RETENTION_DAYS');
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_RETENTION_DAYS;
}

function resolveMaxHistoryFiles(): number {
  const raw = readUtilEnv('LIRI_PROJECT_HISTORY_MAX_FILES');
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0
    ? Math.floor(n)
    : DEFAULT_PROJECT_HISTORY_MAX_FILES;
}

function resolveLimit(
  limitOrOptions?: number | { limit?: number }
): number | undefined {
  const raw =
    typeof limitOrOptions === 'number' ? limitOrOptions : limitOrOptions?.limit;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.floor(raw);
}

export class ProjectHistoryStore {
  private projectId: string;

  constructor(projectId: string) {
    // P0（issue #2596）：projectId 直接参与 `join(historyRoot, projectId, …)` ⇒ 必须是单一安全路径段
    if (!isSafePathSegment(projectId)) {
      throw new AppError(
        `projectId 非法（必须是单一安全路径段）：${projectId}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'PROJECT_HISTORY_INVALID_PROJECT_ID'
      );
    }
    this.projectId = projectId;
  }

  private get historyRoot(): string {
    return join(resolveDataSubDir('history'));
  }

  private get todayFile(): string {
    const now = new Date();
    return join(
      this.historyRoot,
      this.projectId,
      `${formatLocalDate(now)}.jsonl`
    );
  }

  private ensureDir(): void {
    const dir = join(this.historyRoot, this.projectId);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  /** 清理超过保留天数/文件数上限的历史日文件（#1046） */
  private pruneOldFiles(now: Date = new Date()): void {
    const dir = join(this.historyRoot, this.projectId);
    if (!existsSync(dir)) return;
    let files: string[];
    try {
      files = readdirSync(dir)
        .filter((f) => HISTORY_FILE_RE.test(f))
        .sort();
    } catch (err) {
      // @ignore-catch 清理扫描失败不影响追加写入
      logger.warn('历史保留清理扫描失败', { error: String(err) });
      return;
    }
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - resolveRetentionDays());
    const cutoffDate = formatLocalDate(cutoff);
    const maxFiles = resolveMaxHistoryFiles();
    const toRemove = new Set<string>();
    for (const file of files) {
      if (file.slice(0, 10) < cutoffDate) toRemove.add(file);
    }
    const remaining = files.filter((f) => !toRemove.has(f));
    const overflow = remaining.length - maxFiles;
    for (let i = 0; i < overflow; i++) {
      toRemove.add(remaining[i]!);
    }
    for (const file of toRemove) {
      try {
        unlinkSync(join(dir, file));
        logger.info('历史文件已按保留策略清理', {
          projectId: this.projectId,
          file,
        });
      } catch (err) {
        // @ignore-catch 单文件清理失败不阻断其他文件/追加写入
        logger.warn('历史文件清理失败', {
          projectId: this.projectId,
          file,
          error: String(err),
        });
      }
    }
  }

  /** 追加一条历史记录 */
  append(entry: Omit<HistoryEntry, 'ts'>): void {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectHistoryStore.append');
    try {
      this.ensureDir();
      const record: HistoryEntry = { ...entry, ts: new Date().toISOString() };
      appendFileSync(this.todayFile, JSON.stringify(record) + '\n', 'utf-8');
      this.pruneOldFiles();
      span?.setStatus({ code: SpanStatusCode.OK });
    } catch (e) {
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      void handleError(e, { module: 'project:HistoryStore', action: 'append' });
    } finally {
      getOTelTracing().endSpanSafe(span);
    }
  }

  /** 读取指定日期范围内的历史记录（可选 limit 仅返回最近 N 条） */
  read(
    since?: string,
    limitOrOptions?: number | { limit?: number }
  ): HistoryEntry[] {
    const dir = join(this.historyRoot, this.projectId);
    if (!existsSync(dir)) return [];

    const sinceMs = since ? Date.parse(since) : Number.NaN;
    const hasSinceMs = since !== undefined && !Number.isNaN(sinceMs);
    const sinceFileDate = hasSinceMs
      ? formatLocalDate(new Date(sinceMs))
      : since?.slice(0, 10);

    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort(); // 按日期排序

    const entries: HistoryEntry[] = [];
    for (const file of files) {
      // 日期过滤（本地日期文件名口径）
      if (sinceFileDate) {
        const fileDate = file.replace('.jsonl', '');
        if (fileDate < sinceFileDate) continue;
      }

      try {
        const content = readFileSync(join(dir, file), 'utf-8');
        const lines = content.split('\n').filter(Boolean);
        for (const line of lines) {
          try {
            const raw = JSON.parse(line) as unknown;
            if (!raw || typeof raw !== 'object') {
              logger.warn('跳过结构非法的历史记录', { file });
              continue;
            }
            const record = raw as Record<string, unknown>;
            if (
              typeof record.ts !== 'string' ||
              typeof record.sessionId !== 'string' ||
              typeof record.type !== 'string' ||
              !(VALID_HISTORY_TYPES as readonly string[]).includes(
                record.type
              ) ||
              typeof record.summary !== 'string'
            ) {
              logger.warn('跳过结构非法的历史记录', { file });
              continue;
            }
            const entry: HistoryEntry = {
              ts: record.ts,
              sessionId: record.sessionId,
              type: record.type as HistoryEntryType,
              summary: record.summary,
              ...(typeof record.detail === 'string'
                ? { detail: record.detail }
                : {}),
              ...(typeof record.messageId === 'string'
                ? { messageId: record.messageId }
                : {}),
              ...(typeof record.pdcaPhase === 'string'
                ? { pdcaPhase: record.pdcaPhase }
                : {}),
              ...(typeof record.internal === 'boolean'
                ? { internal: record.internal }
                : {}),
            };
            if (since) {
              const entryMs = Date.parse(entry.ts);
              if (hasSinceMs && !Number.isNaN(entryMs)) {
                if (entryMs < sinceMs) continue;
              } else if (entry.ts < since) {
                continue;
              }
            }
            entries.push(entry);
          } catch {
            /* skip malformed line */
          }
        }
      } catch {
        /* skip unreadable file */
        logger.warn('读取历史文件失败', { file });
        void handleError(new Error(`读取历史文件失败: ${file}`), {
          module: 'project:HistoryStore',
          action: 'read',
        });
      }
    }

    const limit = resolveLimit(limitOrOptions);
    return limit === undefined ? entries : entries.slice(-limit);
  }

  /**
   * 按 sessionId 分组，生成 L1 摘要
   * 供前端两级展开使用
   */
  getGrouped(
    since?: string,
    limitOrOptions?: number | { limit?: number }
  ): HistoryGroup[] {
    const entries = this.read(since, limitOrOptions);
    const groups = new Map<string, HistoryEntry[]>();

    for (const e of entries) {
      const key = `${e.sessionId}`;
      const group = groups.get(key) || [];
      group.push(e);
      groups.set(key, group);
    }

    return Array.from(groups.entries())
      .map(([sessionId, items]) => {
        const dates = [
          ...new Set(
            items.map((i) => {
              const parsed = new Date(i.ts);
              return Number.isNaN(parsed.getTime())
                ? i.ts.slice(0, 10)
                : formatLocalDate(parsed);
            })
          ),
        ]
          .sort()
          .reverse();
        return {
          sessionId,
          dates,
          itemCount: items.length,
          // L1 摘要：取最近3条非内部记录的 summary
          summary: items
            .filter((i) => !i.internal)
            .slice(-3)
            .map((i) => i.summary)
            .join(' | '),
          // L2 详情：全部记录（内部轨迹标记 internal=true，默认隐藏）
          items: items.reverse(),
        };
      })
      .sort((a, b) => b.dates[0]?.localeCompare(a.dates[0] || '') || 0);
  }
}

export interface HistoryGroup {
  sessionId: string;
  dates: string[];
  itemCount: number;
  summary: string;
  items: HistoryEntry[];
}

/** 便捷工厂 */
export function createProjectHistoryStore(
  projectId: string
): ProjectHistoryStore {
  return new ProjectHistoryStore(projectId);
}
