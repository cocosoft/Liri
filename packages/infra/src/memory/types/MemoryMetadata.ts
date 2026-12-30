/**
 * 记忆访问级别
 */
export type MemoryAccessLevel =
  | 'public'
  | 'team'
  | 'project'
  | 'private'
  | 'protected'
  | 'admin';

/** 梦境来源类型 */
export type DreamSourceType =
  | 'conversation'
  | 'knowledge_file'
  | 'user_profile'
  | 'soul'
  | 'manual';

/** 梦境来源追踪：产生此记忆的原始数据源 */
export interface DreamSource {
  /** 来源类型 */
  type: DreamSourceType;
  /** 来源 ID 列表（sessionId / 知识文件路径 / 等） */
  ids: string[];
  /** 梦境周期 ID */
  dreamCycleId: string;
}

/** 当前 schema 版本号 */
export const CURRENT_SCHEMA_VERSION = 2;

/**
 * 规则笔记（P2-2，2026-11-25）：把「失败 → 理论 → 验证 → 规则」落成结构化记录。
 *
 * - `rule` 必填 = 可执行的规则本身；
 * - `whyTrue` = 理论依据（为什么成立）；
 * - `evidenceSeqs` = 支持该规则的会话事件 seq；
 * - `traps` = 已知陷阱 / 反例；
 * - `testedAt` 由维护期 Validate 在原始会话记录中命中同文时写入（验证步骤）。
 */
export interface RuleNote {
  rule: string;
  whyTrue?: string;
  evidenceSeqs?: number[];
  traps?: string[];
  testedAt?: Date;
}

/**
 * 记忆元数据
 */
export interface MemoryMetadata {
  /**
   * 记忆名称
   */
  name: string;

  /**
   * 记忆描述
   */
  description: string;

  /**
   * 记忆类型
   */
  type: string;

  /**
   * 记忆创建时间
   */
  createdAt: Date;

  /**
   * 记忆更新时间
   */
  updatedAt: Date;

  /**
   * 记忆标签
   */
  tags?: string[];

  /**
   * 记忆优先级
   */
  priority?: number;

  /**
   * 记忆过期时间
   */
  expiresAt?: Date;

  /**
   * 记忆作者
   */
  author?: string;

  /**
   * 记忆来源
   */
  source?: string;

  /**
   * 记忆重要度（0-1），用于 TTL 差异化
   * 高（>=0.7）：TTL × 2，低（<0.3）：TTL × 0.5，默认 0.5
   */
  importance?: number;

  /**
   * 是否固定
   */
  isPinned?: boolean;

  /**
   * 访问级别
   */
  accessLevel?: MemoryAccessLevel;

  /**
   * 是否加密
   */
  encrypted?: boolean;

  /**
   * 所属会话 ID（任务 4：按 session 分目录）
   * 有值时记忆文件存储在 sessions/{sessionId}/ 目录下
   * 无值时存储在 global/ 目录下
   */
  sessionId?: string;

  /**
   * Schema 版本号，用于未来 schema 演进时的兼容性判断
   * 默认值 1（旧记忆），新记忆使用 CURRENT_SCHEMA_VERSION
   */
  schemaVersion?: number;

  /**
   * 上次梦境处理时间戳（毫秒），null 表示未被梦境处理过
   */
  dreamProcessedAt?: number | null;

  /**
   * 梦境来源追踪：产生此记忆的原始数据源
   */
  dreamSource?: DreamSource;

  /**
   * 是否已被梦境精炼过（与 dreamProcessedAt 配合使用）
   */
  dreamRefined?: boolean;

  /**
   * 软删除标记：被哪条记忆取代（精炼合并时设置）
   */
  deprecatedBy?: string;

  /**
   * 软删除时间戳
   */
  deprecatedAt?: number;

  /**
   * 取代的旧记忆 ID（新记忆设置）
   */
  supersedes?: string;

  /**
   * 最后一次"被证据确认"的时间（P2-1 Validate，2026-11-25）。
   *
   * 缺省 = 从未验证（向前兼容）；由空闲期 Validate 阶段在原始会话记录中找到同文时写入。
   * **不**用于自动改写正文（只作为新鲜度信号，供索引排序/后续 Promote 使用）。
   */
  verifiedAt?: Date;

  /**
   * 被召回次数（P0-2-4，2026-11-25）。
   *
   * 缺省 = 0（向前兼容）；由 `getRelevantMemories` 命中后自增落盘。
   * 只作排序信号（索引 Promote 排序消费），**不**改写正文，也**不**刷新 `updatedAt`。
   */
  accessCount?: number;

  /**
   * 规则笔记（P2-2，2026-11-25）。缺省 = 普通记忆。
   * 写入方：MCP `memory_write`（显式规则参数）；读取方：维护期完整性报告 + Validate 写 `testedAt`。
   */
  ruleNote?: RuleNote;
}

/**
 * 创建记忆元数据
 * @param data 元数据数据
 * @returns 记忆元数据
 */
/** #2094：frontmatter ruleNote 安全归一，非对象/非法形状返回 undefined */
export function normalizeRuleNote(
  value: unknown,
  testedAt?: Date
): RuleNote | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.rule !== 'string' || rec.rule.trim() === '') return undefined;
  const resolvedTestedAt =
    testedAt ??
    (rec.testedAt instanceof Date && Number.isFinite(rec.testedAt.getTime())
      ? rec.testedAt
      : undefined);
  const evidenceSeqs =
    Array.isArray(rec.evidenceSeqs) &&
    rec.evidenceSeqs.every((n) => typeof n === 'number')
      ? [...(rec.evidenceSeqs as number[])]
      : undefined;
  const traps =
    Array.isArray(rec.traps) &&
    rec.traps.every((s) => typeof s === 'string')
      ? [...(rec.traps as string[])]
      : undefined;
  return {
    rule: rec.rule,
    ...(typeof rec.whyTrue === 'string' ? { whyTrue: rec.whyTrue } : {}),
    ...(evidenceSeqs !== undefined ? { evidenceSeqs } : {}),
    ...(traps !== undefined ? { traps } : {}),
    ...(resolvedTestedAt !== undefined ? { testedAt: resolvedTestedAt } : {}),
  } as RuleNote;
}

export function createMemoryMetadata(
  data: Partial<MemoryMetadata>
): MemoryMetadata {
  const now = new Date();
  return {
    name: data.name || 'Untitled Memory',
    description: data.description || '',
    type: data.type || 'user',
    createdAt: data.createdAt || now,
    updatedAt: data.updatedAt || now,
    tags: data.tags || [],
    priority: data.priority || 0,
    importance: data.importance ?? 0.5,
    expiresAt: data.expiresAt,
    author: data.author,
    source: data.source,
    accessLevel: data.accessLevel,
    encrypted: data.encrypted || false,
    isPinned: data.isPinned || false,
    sessionId: data.sessionId,
    schemaVersion: data.schemaVersion ?? CURRENT_SCHEMA_VERSION,
    dreamProcessedAt: data.dreamProcessedAt ?? null,
    dreamSource: data.dreamSource,
    dreamRefined: data.dreamRefined ?? false,
    deprecatedBy: data.deprecatedBy,
    deprecatedAt: data.deprecatedAt,
    supersedes: data.supersedes,
    verifiedAt: data.verifiedAt,
    accessCount: data.accessCount ?? 0,
    ruleNote: data.ruleNote,
  };
}
