// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Session Memory Manager
 *
 * 自动维护会话的 Markdown 记忆文件（memory.md），对标 BA_REF sessionMemory.ts。
 * 核心功能：
 * 1. 阈值检测 — 达到 Token 或工具调用阈值后触发提炼
 * 2. LLM 提炼 — 调用轻量模型从对话中提取关键信息
 * 3. 文件持久化 — 写入 Markdown 文件，会话重启时自动加载
 * 4. 上下文注入 — 将记忆内容注入系统提示词
 *
 * 设计原则：
 * - 纯函数式文件 I/O，不依赖数据库
 * - 异步 fire-and-forget 提炼，不阻塞主对话
 * - 可配合 Step 4 的 Session Hooks 注册到生命周期
 */

import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from 'fs';
import { randomBytes } from 'crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'path';
// 2026-10-01 D-222（子批 F `ai` 组）：原静态导入 app 层 `@modules/ai` 的 `EmbeddingManager`
// 与 `ChatMessage` 类型 ⇒ `session -> ai`(app) 倒挂。改为：① 嵌入能力经**取用面投影**
// `EmbeddingRefPort`（`@modules/runtime/api/embeddingPorts`，service→service 合法）；
// ② `extractPerTurn` 的轮次消息改**本服务自持的最小结构契约**（该方法全仓**零外部调用方**，
// 实测仅定义处，故改本地契约零破坏面）。
import type { EmbeddingRefPort } from '@openliri/service/runtime/api/embeddingPorts';
import type { MemorySearchDiagnostics } from '@openliri/infra/memory';
import { getLogger } from '@openliri/infra/monitoring';
// T-①07（A5 记忆分层收敛）T1-4 · 方案①：声明实现会话域端口（`session/memory/SessionMemoryPort.ts`）。
// 端口只覆盖本类**真实具备**的会话记忆对外能力；`shouldExtract`/`extractPerTurn`/`getMemoryPath`
// 及全部私有方法不属端口（判据见端口文件注释）。见 .trae/specs/memory-port-unification.md。
import type { SessionMemoryPort } from './SessionMemoryPort';
// T-①07 T1-7 后续 · 类型下沉：三方共享类型（`MemoryItem`/`SessionMemory`/`ExtractionInput`）
// 移至 `./types` ⇒ 端口与实现共同依赖之，端口不再回指本实现模块。
import type {
  AppendMemoryOptions,
  ExtractionInput,
  MemoryItem,
  SessionMemory,
} from './types';

const logger = getLogger('session:memory');

/**
 * 轮次消息**最小结构契约**（D-222 自持）—— 仅覆盖 `extractPerTurn` 实际读取的字段
 * （`role` / `content` / `tool_calls[].function.{name,arguments}`）。
 */
interface TurnMessageLike {
  role?: string | undefined;
  content?: unknown;
  tool_calls?:
    | Array<{ function: { name: string; arguments: string } }>
    | undefined;
}

/**
 * 向量索引条目
 */
interface VectorEntry {
  item: MemoryItem;
  vector: number[];
}

// ============================================================================
// 类型定义
// ============================================================================

/** 记忆提炼触发配置 */
export interface MemoryThresholdConfig {
  /** Token 累计阈值（默认 20_000） */
  tokenThreshold: number;
  /** 工具调用次数阈值（默认 10） */
  toolCallThreshold: number;
}

// `MemoryItem` / `SessionMemory` / `ExtractionInput` 已下沉至 `./types`（T-①07 T1-7 后续）。

// ============================================================================
// 默认配置
// ============================================================================

const DEFAULT_CONFIG: MemoryThresholdConfig = {
  /**
   * 降低 token 阈值从 20K→5K，确保在首次 compact 之前就完成第一次记忆提取。
   * 避免在"压缩过的信息"上做二次摘要。
   */
  tokenThreshold: 5_000,
  /** 降低工具调用阈值从 10→5，更早捕获关键操作 */
  toolCallThreshold: 5,
};

const SESSION_MEMORY_FILE = 'memory.md';

/** memory.md 大小上限（bytes），约 2.5K token，超出后触发结构化压缩 */
const MAX_MEMORY_FILE_SIZE = 10_000;

/** 结构化压缩：非规则类每类保留的最近条数（P0-2，2026-11-25） */
const COMPACT_RECENT_PER_TYPE = 15;

/** 结构化压缩：条目总量预算（规则类优先保留，可能略超） */
const COMPACT_MAX_ITEMS = 60;

// ============================================================================
// Markdown 模板
// ============================================================================

const SESSION_MEMORY_TEMPLATE = `# Session Memory

> 自动维护的会话记忆，记录关键讨论、决策、文件变更和代码引用。

## 关键讨论

_暂无记录_

## 决策记录

_暂无记录_

## 文件变更

_暂无记录_

## 代码引用

_暂无记录_

## 待办事项

_暂无记录_
`;

function createEmptyMemory(sessionId: string): SessionMemory {
  return {
    sessionId,
    updatedAt: new Date().toISOString(),
    processedTokens: 0,
    processedToolCalls: 0,
    lastPromptTokens: 0,
    items: [],
  };
}

// ============================================================================
// SessionMemoryManager
// ============================================================================

export class SessionMemoryManager implements SessionMemoryPort {
  private config: MemoryThresholdConfig;
  private memoryDir: string;
  private embeddingManager?: EmbeddingRefPort;
  private vectorIndex: Map<string, VectorEntry[]> = new Map();
  /** 2026-12-26（Phase 35）：向量索引按会话数有界（删除会话/超过上限时释放） */
  private static readonly MAX_VECTOR_INDEX_SESSIONS = 64;
  /** 2026-12-26（Phase 35）：embedding 熔断期间只告警一次，避免每轮重复 warn */
  private embeddingUnavailableWarned = false;

  /** #2803：最近一次 searchMemory 的降级诊断 */
  private lastSearchDiagnostics: MemorySearchDiagnostics = {
    degraded: false,
    mode: 'standard',
    reasons: [],
  };

  getLastSearchDiagnostics(): MemorySearchDiagnostics {
    return {
      ...this.lastSearchDiagnostics,
      reasons: [...this.lastSearchDiagnostics.reasons],
    };
  }

  private markKeywordFallback(): void {
    this.lastSearchDiagnostics = {
      degraded: true,
      mode: 'keyword-only',
      reasons: ['semantic-search-unavailable'],
    };
  }

  /** 诊断/测试：向量索引会话数与条目数 */
  getVectorIndexStats(): { sessions: number; entries: number } {
    let entries = 0;
    for (const list of this.vectorIndex.values()) entries += list.length;
    return { sessions: this.vectorIndex.size, entries };
  }

  /** 会话删除时释放对应内存向量索引 */
  clearSessionMemoryIndex(sessionId: string): void {
    this.vectorIndex.delete(sessionId);
  }

  private isCircuitOpenError(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === 'EMBEDDING_CIRCUIT_OPEN'
    );
  }

  /**
   * @param sessionsBaseDir 会话存储根目录（如 ~/.pyapp/data/sessions）
   * @param config 阈值配置
   * @param embeddingManager 嵌入管理器（可选，用于向量搜索）
   */
  constructor(
    sessionsBaseDir: string,
    config?: Partial<MemoryThresholdConfig>,
    embeddingManager?: EmbeddingRefPort
  ) {
    this.memoryDir = sessionsBaseDir;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.embeddingManager = embeddingManager;

    if (!existsSync(this.memoryDir)) {
      mkdirSync(this.memoryDir, { recursive: true });
    }
  }

  // ── 公共 API ──

  /**
   * 获取会话记忆文件路径
   */
  getMemoryPath(sessionId: string): string {
    // 路径格式: <memoryBaseDir>/<sessionId>/memory.md
    // 安全加固（GitHub #92）：sessionId 多来源于用户输入/通道 ID，可能包含 ../ 或
    // 绝对路径。用 path.resolve 归一化后，再用 path.relative 做严格包含判断：
    // 仅 startsWith 前缀会把兄弟目录（<memoryDir>-evil）误判为位于 memoryDir 内。
    const baseDir = resolve(this.memoryDir);
    const normalized = resolve(baseDir, sessionId, SESSION_MEMORY_FILE);
    const rel = relative(baseDir, normalized);
    if (
      rel === '' ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel)
    ) {
      throw new Error(`非法 sessionId，拒绝穿越路径: ${sessionId}`);
    }
    return normalized;
  }

  /**
   * 加载会话记忆（向后兼容的宽容读取）。
   * 若文件不存在，返回空记忆对象；读取/解析失败也降级为空记忆，不向只读调用方抛错。
   * 需要写入的调用方必须先使用 {@link tryLoadMemory} 确认 ok，避免覆盖损坏文件。
   */
  loadMemory(sessionId: string): SessionMemory {
    return this.tryLoadMemory(sessionId).memory;
  }

  /**
   * 加载会话记忆并暴露失败状态（GitHub #96）。
   * - ENOENT：文件不存在 ⇒ 安全空记忆，ok=true；
   * - 其他读取错误 / 内容损坏 ⇒ ok=false，memory 为空记忆。
   * 调用方在 ok=false 时必须跳过写入，避免空记忆覆盖现有 memory.md。
   */
  tryLoadMemory(sessionId: string): { memory: SessionMemory; ok: boolean } {
    try {
      return { memory: this._readMemoryOrThrow(sessionId), ok: true };
    } catch (err) {
      logger.warn('加载记忆文件失败，跳过覆盖以保留现有内容', {
        sessionId,
        error: String(err),
      });
      return { memory: createEmptyMemory(sessionId), ok: false };
    }
  }

  /**
   * 检查是否达到提炼阈值
   * @returns true 表示应触发提炼
   */
  shouldExtract(memory: SessionMemory): boolean {
    const { tokenThreshold, toolCallThreshold } = this.config;
    return (
      memory.processedTokens >= tokenThreshold ||
      memory.processedToolCalls >= toolCallThreshold
    );
  }

  /**
   * 初始化记忆文件（首次创建会话时调用）
   * 写入模板并返回空记忆对象。
   */
  initMemory(sessionId: string): SessionMemory {
    const path = this.getMemoryPath(sessionId);
    const sessionDir = dirname(path);

    if (!existsSync(sessionDir)) {
      mkdirSync(sessionDir, { recursive: true });
    }

    if (!existsSync(path)) {
      writeFileSync(path, SESSION_MEMORY_TEMPLATE, 'utf-8');
    }

    return {
      sessionId,
      updatedAt: new Date().toISOString(),
      processedTokens: 0,
      processedToolCalls: 0,
      lastPromptTokens: 0,
      items: [],
    };
  }

  /**
   * 累计本轮数据并判断是否需要触发提炼
   * @returns { memory, shouldTrigger } 更新后的记忆 + 是否触发
   */
  accumulateTurn(
    memory: SessionMemory,
    input: ExtractionInput
  ): { memory: SessionMemory; shouldTrigger: boolean } {
    // 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：`input.tokens` 是**整段上下文**的
    // `prompt_tokens`，直接累加会把历史每轮重复计数 ⇒ 上下文一旦超过阈值就**每轮**触发
    // 提炼（连续两轮各提炼一次，额外一次模型调用）。改为只累计与上次相比的**新增量**。
    if (input.tokens > 0) {
      const delta = Math.max(0, input.tokens - memory.lastPromptTokens);
      memory.processedTokens += delta;
      memory.lastPromptTokens = input.tokens;
    }
    memory.processedToolCalls += input.toolCalls;
    return {
      memory,
      shouldTrigger: this.shouldExtract(memory),
    };
  }

  /**
   * 持久化**累计进度**（未达提炼阈值时也要落盘）。
   *
   * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：`accumulateTurn` 只改内存对象，
   * 未触发提炼时从不写盘 ⇒ 下一轮 `loadMemory` 从模板重新读到 0，阈值实际退化成
   * 「**单轮**达标」——该会话 7 轮 / 170+ 次请求后 `memory.md` 仍只有空模板。
   *
   * 只更新计数器与时间戳，不改动已解析出的记忆项（超出条目/大小预算时除外，
   * 由 `_applyMemoryLimits` 压缩，GitHub #96）。写盘改为唯一临时文件 + rename 的
   * 原子替换，避免进程崩溃留下半写文件。
   */
  saveProgress(memory: SessionMemory): void {
    const path = this.getMemoryPath(memory.sessionId);
    memory.updatedAt = new Date().toISOString();
    this._applyMemoryLimits(memory);
    this._writeMemoryFileAtomic(path, this.buildMemoryMarkdown(memory));
  }

  /**
   * 将提炼结果追加到 Markdown 文件并重置计数器
   */
  appendToMemory(
    memory: SessionMemory,
    newItems: MemoryItem[],
    options?: AppendMemoryOptions
  ): SessionMemory {
    const path = this.getMemoryPath(memory.sessionId);

    // B2 修复：全量重写前先合并磁盘已有记忆（含 extractPerTurn 行级追加的
    // [timestamp] 条目），避免 buildMemoryMarkdown 把逐轮提取的行悄悄清掉。
    // 读取失败（非 ENOENT）/内容损坏时抛出，调用方跳过写入，不覆盖损坏文件。
    const existing = this._readMemoryOrThrow(memory.sessionId);
    const seen = new Set(memory.items.map((i) => `${i.type}:${i.content}`));
    for (const item of existing.items) {
      const key = `${item.type}:${item.content}`;
      if (!seen.has(key)) {
        memory.items.push(item);
        seen.add(key);
      }
    }

    // 追加新记忆项
    for (const item of newItems) {
      const key = `${item.type}:${item.content}`;
      if (!seen.has(key)) {
        memory.items.push(item);
        seen.add(key);
      }
    }

    // B19/P2-6：真正的提炼完成默认重置计数；摘要上卷/普通追加（resetProgress=false）
    // 保留累计进度并与磁盘取 max，保证计数头单调不减（此前 rollupSummary 每次把 0 写回）。
    if (options?.resetProgress === false) {
      memory.processedTokens = Math.max(
        memory.processedTokens,
        existing.processedTokens
      );
      memory.processedToolCalls = Math.max(
        memory.processedToolCalls,
        existing.processedToolCalls
      );
      memory.lastPromptTokens = Math.max(
        memory.lastPromptTokens,
        existing.lastPromptTokens
      );
    } else {
      memory.processedTokens = 0;
      memory.processedToolCalls = 0;
    }
    memory.updatedAt = new Date().toISOString();

    // 生成 Markdown 并写入文件（先应用数量/大小预算，再原子替换）
    this._applyMemoryLimits(memory);
    this._writeMemoryFileAtomic(path, this.buildMemoryMarkdown(memory));

    // 异步触发向量化索引（不阻塞主流程）
    // @ignore-catch — 异步向量化索引fire-and-forget，不阻塞主流程
    this.indexMemoryItems(memory.sessionId, newItems).catch(() => {});

    logger.info('记忆提炼完成', {
      sessionId: memory.sessionId,
      newItems: newItems.length,
      totalItems: memory.items.length,
    });

    return memory;
  }

  /**
   * 获取记忆内容的 Markdown 文本（用于注入系统提示词）
   */
  getMemoryContext(sessionId: string): string {
    const memory = this.loadMemory(sessionId);
    if (memory.items.length === 0) return '';
    return this.buildMemoryContextText(memory);
  }

  /**
   * 语义搜索会话记忆（向量召回）
   * 若未配置 EmbeddingManager，回退到关键词匹配。
   *
   * @param sessionId 会话 ID
   * @param query 搜索查询
   * @param topK 返回结果数量
   */
  async searchMemory(
    sessionId: string,
    query: string,
    topK: number = 5
  ): Promise<MemoryItem[]> {
    this.lastSearchDiagnostics = {
      degraded: false,
      mode: 'standard',
      reasons: [],
    };
    const memory = this.loadMemory(sessionId);
    if (memory.items.length === 0) return [];

    // 若无 EmbeddingManager，回退到关键词匹配
    if (!this.embeddingManager) {
      this.markKeywordFallback();
      return this.keywordSearch(memory.items, query, topK);
    }

    try {
      // 确保记忆项已索引
      await this.ensureIndexed(sessionId, memory.items);

      const queryVec = await this.embeddingManager.embedOne(query);
      // GitHub #196：只使用当前 memory.md 仍存在的条目，过滤压缩/删除后的幽灵向量
      const currentKeys = new Set(
        memory.items.map((item) => `${item.type}:${item.content}`)
      );
      const entries = (this.vectorIndex.get(sessionId) || []).filter((entry) =>
        currentKeys.has(`${entry.item.type}:${entry.item.content}`)
      );

      // 余弦相似度排序
      const scored = entries.map((entry) => ({
        item: entry.item,
        score: this.cosineSimilarity(queryVec, entry.vector),
      }));
      scored.sort((a, b) => b.score - a.score);

      return scored.slice(0, topK).map((s) => s.item);
    } catch (err) {
      this.markKeywordFallback();
      const circuitOpen = this.isCircuitOpenError(err);
      if (circuitOpen && this.embeddingUnavailableWarned) {
        logger.debug('向量搜索跳过（embedding 熔断中），使用关键词搜索', {
          sessionId,
        });
      } else {
        if (circuitOpen) this.embeddingUnavailableWarned = true;
        logger.warn('向量搜索失败，回退到关键词搜索', {
          sessionId,
          error: String(err),
        });
      }
      return this.keywordSearch(memory.items, query, topK);
    }
  }

  /**
   * 批量索引记忆项（在提炼后调用）
   */
  async indexMemoryItems(
    sessionId: string,
    items: MemoryItem[]
  ): Promise<void> {
    if (!this.embeddingManager || items.length === 0) return;

    try {
      const texts = items.map((i) => `[${i.type}] ${i.content}`);
      const result = await this.embeddingManager.embed(texts);

      const entries: VectorEntry[] = items.map((item, idx) => ({
        item,
        vector: result.embeddings[idx],
      }));
      // B3 修复：追加而非覆盖——原实现每次新提炼后 set 覆盖整个 session 的索引，
      // 旧条目从索引消失，语义搜索丢失历史
      const existing = this.vectorIndex.get(sessionId) || [];
      const seen = new Set(
        existing.map((e) => `${e.item.type}:${e.item.content}`)
      );
      const merged = [...existing];
      for (const entry of entries) {
        const key = `${entry.item.type}:${entry.item.content}`;
        if (!seen.has(key)) {
          merged.push(entry);
          seen.add(key);
        }
      }
      const applyVectorIndex = (next: typeof merged): void => {
        if (!this.vectorIndex.has(sessionId)) {
          while (
            this.vectorIndex.size >=
            SessionMemoryManager.MAX_VECTOR_INDEX_SESSIONS
          ) {
            const oldest = this.vectorIndex.keys().next().value;
            if (typeof oldest !== 'string') break;
            this.vectorIndex.delete(oldest);
          }
        }
        this.vectorIndex.set(sessionId, next);
        this.embeddingUnavailableWarned = false;
      };
      try {
        const current = this._readMemoryOrThrow(sessionId);
        const currentKeys = new Set(
          current.items.map((item) => `${item.type}:${item.content}`)
        );
        applyVectorIndex(
          merged.filter((entry) =>
            currentKeys.has(`${entry.item.type}:${entry.item.content}`)
          )
        );
      } catch {
        // 无法读取当前记忆时保守保留合并结果（不破坏已有索引）
        applyVectorIndex(merged);
      }
    } catch (err) {
      const circuitOpen = this.isCircuitOpenError(err);
      if (circuitOpen && this.embeddingUnavailableWarned) {
        logger.debug('记忆向量化跳过（embedding 熔断中）', { sessionId });
        return;
      }
      if (circuitOpen) this.embeddingUnavailableWarned = true;
      logger.warn('记忆向量化失败，不影响主流程', {
        sessionId,
        error: String(err),
      });
    }
  }

  /**
   * 读取原始 Markdown 记忆内容（用于 LLM 提炼时的全文输入）
   */
  readRawMemory(sessionId: string): string | null {
    const path = this.getMemoryPath(sessionId);
    try {
      return existsSync(path) ? readFileSync(path, 'utf-8') : null;
    } catch (err) {
      return null;
    }
  }

  /**
   * 写入原始 Markdown 记忆内容（LLM 提炼后覆盖写入）
   *
   * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：LLM 会沿用输入里的旧 header ⇒
   * `> 自动维护 | 更新:` 停在提炼前的时间、`processedTokens` 保留提炼前的计数（下次会
   * 立即再次触发提炼）。这里只改这两行元数据（缺失则补在标题后），正文原样保留。
   *
   * @param options.preserveProgress 为 true 时保留磁盘上已累计的
   *   processedTokens/processedToolCalls（提取在途期间的新增进度不能被清零）。
   */
  writeRawMemory(
    sessionId: string,
    content: string,
    options?: { preserveProgress?: boolean }
  ): void {
    const path = this.getMemoryPath(sessionId);
    // 基线与进度以**落盘值**为准：提炼内容由 LLM 生成，不应决定这些值。
    // 读取失败（非 ENOENT）/内容损坏时抛出，调用方跳过写入，不覆盖损坏文件。
    const current = this._readMemoryOrThrow(sessionId);

    let normalized = this.normalizeExtractedMemory(
      content,
      current.lastPromptTokens,
      new Date(),
      options?.preserveProgress
        ? {
            processedTokens: current.processedTokens,
            processedToolCalls: current.processedToolCalls,
          }
        : undefined
    );
    normalized = this._enforceRawMemoryLimits(sessionId, normalized);
    this._writeMemoryFileAtomic(path, normalized);
    // B3 修复：覆盖写入后内存向量索引已 stale，删除让下次 searchMemory 重新索引
    this.vectorIndex.delete(sessionId);
  }

  /**
   * 刷新提炼结果的头部元数据（时间戳 = 本次提炼时刻；计数器默认归零；
   * preserveProgress 时沿用传入计数；保留上下文基线）。
   *
   * @param lastPromptTokens 落盘的上次上下文大小 —— 不能归零，否则下一轮会把整段
   *   上下文当作"新增"再次触发提炼。
   */
  private normalizeExtractedMemory(
    content: string,
    lastPromptTokens: number,
    now: Date = new Date(),
    progress?: { processedTokens: number; processedToolCalls: number }
  ): string {
    const updateLine = `> 自动维护 | 更新: ${now.toISOString()}`;
    const processedTokens = progress?.processedTokens ?? 0;
    const processedToolCalls = progress?.processedToolCalls ?? 0;
    const counterLine = `> processedTokens: ${processedTokens} | processedToolCalls: ${processedToolCalls} | lastPromptTokens: ${lastPromptTokens}`;
    const hasUpdate = /^> 自动维护 \| 更新:/m.test(content);
    const hasCounter = /^> processedTokens:/m.test(content);

    let out = content;
    if (hasUpdate) {
      out = out.replace(/^> 自动维护 \| 更新:.*$/m, updateLine);
    }
    if (hasCounter) {
      out = out.replace(/^> processedTokens:.*$/m, counterLine);
    }
    if (!hasUpdate || !hasCounter) {
      const lines = out.split('\n');
      const titleIdx = lines.findIndex((line) => line.startsWith('# '));
      const insertAt = titleIdx >= 0 ? titleIdx + 1 : 0;
      const missing: string[] = [];
      if (!hasUpdate) missing.push(updateLine);
      if (!hasCounter) missing.push(counterLine);
      lines.splice(insertAt, 0, '', ...missing);
      out = lines.join('\n');
    }
    return out;
  }

  /**
   * 逐轮轻量提取：每轮结束后提取关键事实
   * 不做完整的 LLM 提炼，仅基于本轮内容做关键词+规则提取
   *
   * 这是批次 LLM 提取（accumulateTurn→shouldExtract→LLM 提炼）的补充，
   * 确保轮次间信息不裸奔——即使系统崩溃，最多丢失当前轮的信息。
   *
   * @param sessionId 会话 ID
   * @param turnMessages 本轮消息
   * @returns 提取的关键事实
   */
  extractPerTurn(
    sessionId: string,
    turnMessages: TurnMessageLike[]
  ): MemoryItem[] {
    const items: MemoryItem[] = [];

    // 从工具调用参数直接提取（结构化，不依赖自然语言关键词）
    for (const msg of turnMessages) {
      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(tc.function.arguments);
          } catch (err) {
            // KB-MEM-ARG-PARSE（2026-08-29）：工具参数解析失败 → 该工具的 file_change
            // 记忆提取静默丢失
            logger.warn('工具调用参数解析失败，跳过记忆提取', {
              sessionId,
              toolName: tc.function.name,
              error: err instanceof Error ? err.message : String(err),
            });
          }

          const filePath = (args.filePath ?? args.path ?? args.file) as
            | string
            | undefined;
          if (typeof filePath === 'string') {
            items.push({
              type: 'file_change',
              content: `工具 ${tc.function.name} → ${filePath}`,
            });
          }

          // 提取决策类工具的参数
          if (args.decision || args.choice) {
            items.push({
              type: 'decision',
              content: String(args.decision ?? args.choice),
            });
          }
        }
      }

      // 提取 user 消息中的显式路径引用（反引号包围的路径）
      if (msg.role === 'user' && typeof msg.content === 'string') {
        const refs = msg.content.match(
          /`([^`]+\.(?:ts|tsx|js|py|rs|md|yaml|yml|json))`/g
        );
        if (refs) {
          for (const ref of refs) {
            items.push({
              type: 'code_reference',
              content: ref.replace(/`/g, ''),
            });
          }
        }
      }
    }

    // 持久化追加到 memory.md（立即落盘，不等待 LLM 提炼）
    if (items.length > 0) {
      this._appendToMemoryFile(sessionId, items);
    }

    return items;
  }

  /**
   * 追加记忆项到 memory.md 文件（原子替换，不截断已有内容）
   */
  private _appendToMemoryFile(sessionId: string, items: MemoryItem[]): void {
    const path = this.getMemoryPath(sessionId);
    // B7 修复：新文件统一写 SESSION_MEMORY_TEMPLATE（Markdown 模板），
    // 与 initMemory 保持一致，消除双格式双模板
    const current = existsSync(path)
      ? readFileSync(path, 'utf-8')
      : SESSION_MEMORY_TEMPLATE;

    const lines = items.map(
      (item) => `[${new Date().toISOString()}] [${item.type}] ${item.content}`
    );
    this._writeMemoryFileAtomic(path, current + '\n' + lines.join('\n'));

    // 检查是否超出条目预算或大小上限
    this._compactMemoryFile(sessionId);
  }

  /**
   * 结构化压缩 memory.md（P0-2，2026-11-25；GitHub #96 扩展到所有写入路径）。
   *
   * 原实现是"保留最近 20 行"的**截断**：更早的决策/规则/陷阱会一起被丢掉，且不区分类型。
   * 现改为**按类型抽取**：
   * - 决策 / 待办 / 会话摘要（规则、陷阱、目标的主要载体）优先保留；
   * - 历史讨论 / 代码引用 / 文件变更各保留最近 `COMPACT_RECENT_PER_TYPE` 条；
   * - 所有类型（含受保护类型）共同受 `COMPACT_MAX_ITEMS` 全局预算约束；
   * - 落盘文件始终不超过 `MAX_MEMORY_FILE_SIZE`。
   *
   * 不做 LLM 摘要：本方法在同步路径上被调用（`getSessionMemoryManager()` 不可异步化），
   * 规则化抽取是无网络依赖、可单测的确定性降级（方案 §4 P0-2-3 的 fallback 分支）。
   */
  private _compactMemoryFile(sessionId: string): void {
    const path = this.getMemoryPath(sessionId);
    try {
      const memory = this._readMemoryOrThrow(sessionId);
      memory.updatedAt = new Date().toISOString();
      const originalItems = memory.items.length;
      const originalBytes = Buffer.byteLength(
        this.buildMemoryMarkdown(memory),
        'utf-8'
      );
      const needsCompaction =
        originalItems > COMPACT_MAX_ITEMS ||
        originalBytes > MAX_MEMORY_FILE_SIZE;
      if (!needsCompaction) return;

      this._applyMemoryLimits(memory);
      const markdown = this.buildMemoryMarkdown(memory);
      this._writeMemoryFileAtomic(path, markdown);

      logger.info('memory.md 结构化压缩完成', {
        sessionId,
        originalItems,
        keptItems: memory.items.length,
        originalBytes,
        keptBytes: Buffer.byteLength(markdown, 'utf-8'),
      });
    } catch (err) {
      logger.warn('memory.md 压缩失败', { sessionId, error: String(err) });
    }
  }

  /**
   * 应用记忆预算：条目总量/分类上限与文件大小上限（GitHub #96）。
   * 仅在超出限制时压缩；未超限时保持原条目（不改变既有低音量会话的语义）。
   */
  private _applyMemoryLimits(memory: SessionMemory): void {
    const needsCompaction =
      memory.items.length > COMPACT_MAX_ITEMS ||
      Buffer.byteLength(this.buildMemoryMarkdown(memory), 'utf-8') >
        MAX_MEMORY_FILE_SIZE;
    if (!needsCompaction) return;
    memory.items = this._selectCompactedItems(memory.items);
    this._fitMemoryWithinSize(memory);
  }

  /**
   * 结构化选择：受保护类型优先，但同样受 COMPACT_MAX_ITEMS 全局预算约束；
   * 其余类型各保留最近 COMPACT_RECENT_PER_TYPE 条。
   */
  private _selectCompactedItems(items: MemoryItem[]): MemoryItem[] {
    const protectedTypes = new Set<MemoryItem['type']>([
      'decision',
      'todo',
      'session_summary',
    ]);
    const otherTypes: MemoryItem['type'][] = [
      'discussion',
      'code_reference',
      'file_change',
    ];

    // 去重（同类型同内容只保留首次出现）
    const seen = new Set<string>();
    const unique: MemoryItem[] = [];
    for (const item of items) {
      const key = `${item.type}:${item.content}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(item);
    }

    const kept: MemoryItem[] = [];
    const keptKeys = new Set<string>();
    const push = (item: MemoryItem): void => {
      const key = `${item.type}:${item.content}`;
      if (keptKeys.has(key)) return;
      keptKeys.add(key);
      kept.push(item);
    };

    // ① 规则/陷阱/目标：优先保留最近的，但不得超过全局预算
    const protectedItems = unique.filter((item) =>
      protectedTypes.has(item.type)
    );
    for (const item of protectedItems.slice(-COMPACT_MAX_ITEMS)) {
      push(item);
    }

    // ② 其余按"越近越先保留"：历史讨论 → 代码引用 → 文件变更
    for (const type of otherTypes) {
      if (kept.length >= COMPACT_MAX_ITEMS) break;
      const recent = unique
        .filter((item) => item.type === type)
        .slice(-COMPACT_RECENT_PER_TYPE);
      for (const item of recent) {
        if (kept.length >= COMPACT_MAX_ITEMS) break;
        push(item);
      }
    }

    return kept;
  }

  /**
   * 条目已满足数量预算后，若文件仍超过大小上限，先按保留优先级丢弃最旧条目，
   * 最后才截断最长条目的正文，保证落盘文件不超过 MAX_MEMORY_FILE_SIZE。
   */
  private _fitMemoryWithinSize(memory: SessionMemory): void {
    const dropOrder: MemoryItem['type'][] = [
      'file_change',
      'code_reference',
      'discussion',
      'session_summary',
      'todo',
      'decision',
    ];
    while (
      memory.items.length > 1 &&
      Buffer.byteLength(this.buildMemoryMarkdown(memory), 'utf-8') >
        MAX_MEMORY_FILE_SIZE
    ) {
      const dropType = dropOrder.find((type) =>
        memory.items.some((item) => item.type === type)
      );
      if (!dropType) break;
      const index = memory.items.findIndex((item) => item.type === dropType);
      if (index < 0) break;
      memory.items.splice(index, 1);
    }

    while (
      memory.items.length > 0 &&
      Buffer.byteLength(this.buildMemoryMarkdown(memory), 'utf-8') >
        MAX_MEMORY_FILE_SIZE
    ) {
      let longestIndex = -1;
      let longestLength = 0;
      for (let i = 0; i < memory.items.length; i++) {
        const length = memory.items[i].content.length;
        if (length > longestLength) {
          longestLength = length;
          longestIndex = i;
        }
      }
      if (longestIndex < 0 || longestLength === 0) break;
      const item = memory.items[longestIndex];
      item.content = item.content.slice(
        0,
        Math.max(0, Math.floor(item.content.length * 0.8))
      );
      if (item.content.length === 0) {
        memory.items.splice(longestIndex, 1);
      }
    }
  }

  /**
   * writeRawMemory 的大小上限（GitHub #96）。
   * 未超限时保留 LLM 原始 Markdown；超限时解析为结构化条目后复用压缩逻辑，
   * 无法解析出条目时退回按字节截断正文。
   */
  private _enforceRawMemoryLimits(sessionId: string, content: string): string {
    if (Buffer.byteLength(content, 'utf-8') <= MAX_MEMORY_FILE_SIZE) {
      return content;
    }
    const parsed = this.parseMemoryMarkdown(sessionId, content);
    if (parsed.items.length > 0) {
      this._applyMemoryLimits(parsed);
      const compacted = this.buildMemoryMarkdown(parsed);
      if (Buffer.byteLength(compacted, 'utf-8') <= MAX_MEMORY_FILE_SIZE) {
        return compacted;
      }
    }
    return this._truncateRawMemoryToBudget(content);
  }

  private _truncateRawMemoryToBudget(content: string): string {
    let end = content.length;
    while (
      end > 0 &&
      Buffer.byteLength(content.slice(0, end), 'utf-8') > MAX_MEMORY_FILE_SIZE
    ) {
      const currentSize = Buffer.byteLength(content.slice(0, end), 'utf-8');
      const ratio = MAX_MEMORY_FILE_SIZE / currentSize;
      end = Math.max(0, Math.floor(end * ratio * 0.95));
    }
    return content.slice(0, end);
  }

  /** 同步原子写：唯一临时文件 + rename，失败清理临时文件。 */
  private _writeMemoryFileAtomic(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmpPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpPath, content, 'utf-8');
      renameSync(tmpPath, path);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // @ignore-catch — 清理临时文件失败不覆盖原始错误
      }
      throw err;
    }
  }

  // ── 内部方法 ──

  /**
   * 关键词搜索（向量搜索的回退方案）
   */
  private keywordSearch(
    items: MemoryItem[],
    query: string,
    topK: number
  ): MemoryItem[] {
    const queryLower = query.toLowerCase();
    const scored = items.map((item) => {
      const contentLower = item.content.toLowerCase();
      let score = 0;
      if (contentLower.includes(queryLower)) score += 10;
      for (const word of queryLower.split(/\s+/)) {
        if (contentLower.includes(word)) score += 1;
      }
      return { item, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored
      .filter((s) => s.score > 0)
      .slice(0, topK)
      .map((s) => s.item);
  }

  /**
   * 确保指定会话的记忆项已向量化索引
   */
  private async ensureIndexed(
    sessionId: string,
    items: MemoryItem[]
  ): Promise<void> {
    const existing = this.vectorIndex.get(sessionId) ?? [];
    const existingKeys = new Set(
      existing.map((entry) => `${entry.item.type}:${entry.item.content}`)
    );
    const missing = items.filter(
      (item) => !existingKeys.has(`${item.type}:${item.content}`)
    );
    if (existing.length > 0 && missing.length === 0) return;
    await this.indexMemoryItems(
      sessionId,
      missing.length > 0 ? missing : items
    );
  }

  /**
   * 余弦相似度计算
   */
  private cosineSimilarity(a: number[], b: number[]): number {
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
  }

  /**
   * 判断字符串是否为合法的 MemoryItem 类型（B2 修复用）
   */
  private isMemoryItemType(value: string): value is MemoryItem['type'] {
    return (
      value === 'discussion' ||
      value === 'decision' ||
      value === 'file_change' ||
      value === 'code_reference' ||
      value === 'todo' ||
      value === 'session_summary'
    );
  }

  /**
   * 读取并解析记忆文件；ENOENT 返回安全空记忆，其他读取/解析错误抛出。
   */
  private _readMemoryOrThrow(sessionId: string): SessionMemory {
    const path = this.getMemoryPath(sessionId);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return createEmptyMemory(sessionId);
      }
      throw err;
    }
    return this.parseMemoryMarkdown(sessionId, raw);
  }

  /**
   * 从 Markdown 文件解析记忆结构
   */
  private parseMemoryMarkdown(sessionId: string, raw: string): SessionMemory {
    // GitHub #96：空文件 / 完全不可识别的格式视为损坏，避免宽容读取后被空记忆覆盖。
    // 合法文件一定来自模板（标题 + 段落）、结构化写入（元数据头）或两者之一。
    const hasRecognizedMarker =
      /^#\s+Session Memory\b/m.test(raw) ||
      /^>\s*processedTokens:/m.test(raw) ||
      /^##\s+(关键讨论|决策记录|文件变更|代码引用|待办事项|会话摘要)/m.test(
        raw
      );
    if (raw.trim().length === 0 || !hasRecognizedMarker) {
      throw new Error('memory.md 内容损坏或为空，无法解析');
    }

    const items: MemoryItem[] = [];
    let currentType: MemoryItem['type'] | null = null;
    let processedTokens = 0;
    let processedToolCalls = 0;
    let lastPromptTokens = 0;

    const lines = raw.split('\n');
    for (const line of lines) {
      // 提取元数据
      const tokenMatch = line.match(/processedTokens:\s*(\d+)/);
      if (tokenMatch) processedTokens = parseInt(tokenMatch[1], 10);

      const toolMatch = line.match(/processedToolCalls:\s*(\d+)/);
      if (toolMatch) processedToolCalls = parseInt(toolMatch[1], 10);

      const promptMatch = line.match(/lastPromptTokens:\s*(\d+)/);
      if (promptMatch) lastPromptTokens = parseInt(promptMatch[1], 10);

      // B2 修复：解析 extractPerTurn 行级追加格式 [ISO] [category] content，
      // 这类行不属于任何 ## 段落，原实现读不回 → 逐轮提取内容静默丢失
      const perTurnMatch = line.match(/^\s*\[[^\]]+\]\s*\[(\w+)\]\s*(.+)$/);
      if (perTurnMatch) {
        const content = perTurnMatch[2].trim();
        if (content && this.isMemoryItemType(perTurnMatch[1])) {
          items.push({ type: perTurnMatch[1] as MemoryItem['type'], content });
        }
        continue;
      }

      // 检测段落标题
      if (line.startsWith('## 关键讨论')) currentType = 'discussion';
      else if (line.startsWith('## 决策记录')) currentType = 'decision';
      else if (line.startsWith('## 文件变更')) currentType = 'file_change';
      else if (line.startsWith('## 代码引用')) currentType = 'code_reference';
      else if (line.startsWith('## 待办事项')) currentType = 'todo';
      else if (line.startsWith('## 会话摘要')) currentType = 'session_summary';
      // 非段落开头的 "## " 重置类型（文件末尾可能有多个 ##）
      else if (line.startsWith('## ')) currentType = null;

      // 提取列表项
      if (
        currentType &&
        line.trim().startsWith('- ') &&
        line.trim().length > 3
      ) {
        const content = line.trim().slice(2).trim();
        if (content && content !== '_暂无记录') {
          items.push({ type: currentType, content });
        }
      }
    }

    return {
      sessionId,
      updatedAt: new Date().toISOString(),
      processedTokens,
      processedToolCalls,
      lastPromptTokens,
      items,
    };
  }

  /**
   * 构建 Markdown 文件内容
   */
  private buildMemoryMarkdown(memory: SessionMemory): string {
    const group = (type: MemoryItem['type'], title: string): string => {
      const filtered = memory.items.filter((i) => i.type === type);
      if (filtered.length === 0) return `## ${title}\n\n_暂无记录_\n`;
      return `## ${title}\n\n${filtered.map((i) => `- ${i.content}`).join('\n')}\n`;
    };

    return [
      '# Session Memory',
      '',
      `> 自动维护 | 更新: ${memory.updatedAt}`,
      `> processedTokens: ${memory.processedTokens} | processedToolCalls: ${memory.processedToolCalls} | lastPromptTokens: ${memory.lastPromptTokens}`,
      '',
      group('discussion', '关键讨论'),
      group('decision', '决策记录'),
      group('file_change', '文件变更'),
      group('code_reference', '代码引用'),
      group('todo', '待办事项'),
      group('session_summary', '会话摘要'),
    ].join('\n');
  }

  /**
   * 构建用于注入 LLM 上下文的记忆文本
   */
  private buildMemoryContextText(memory: SessionMemory): string {
    if (memory.items.length === 0) return '';

    const group = (type: MemoryItem['type'], label: string): string => {
      const filtered = memory.items.filter((i) => i.type === type);
      if (filtered.length === 0) return '';
      return `### ${label}\n${filtered.map((i) => `- ${i.content}`).join('\n')}`;
    };

    const sections = [
      group('discussion', '历史讨论'),
      group('decision', '已做决策'),
      group('file_change', '文件变更'),
      group('code_reference', '代码参考'),
      group('todo', '当前待办'),
      group('session_summary', '会话摘要'),
    ]
      .filter(Boolean)
      .join('\n\n');

    return sections
      ? `\n\n## 会话历史记忆\n\n以下是此前对话中提炼的关键信息，请在后续回复中参考：\n\n${sections}`
      : '';
  }
}

