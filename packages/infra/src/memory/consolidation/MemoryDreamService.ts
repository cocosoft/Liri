/**
 * MemoryDreamService — 梦境记忆精炼管道
 * MIT License
 *
 * 管线的职责：
 * 1. 内部 Dream：按类型分组已有记忆，调用 LLM 做同类合并精炼
 * 2. 知识回写：扫描知识库（AutoDream 输出的 .md 文件），将其回写记忆系统
 *
 * 后者是"梦境机制产生的数据进入记忆系统"的关键桥接。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
// D-146（2026-10-01）：modelRouter / providerRegistry / ToolAwareClient 改经 core SPI
// （`infra -> app` 倒挂收口）
import { resolveAiAccess } from '@openliri/kernel/spi';
import { resolvePyappHome } from '@openliri/infra/environment';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { enterPhase, exitPhase } from '@openliri/infra/diagnostics';
import { join } from 'path';
import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import { createMemoryMetadata } from '../types/MemoryMetadata';
import type { MemoryManagerImpl } from '../MemoryManager';
import {
  clearMemoryDegradation,
  recordMemoryDegradation,
} from '../memoryDegradation';

const logger = getLogger('memory:dream');

export interface DreamResult {
  groupsProcessed: number;
  originalCount: number;
  refinedCount: number;
  knowledgeSynced: number;
  details: Array<{
    type: string;
    original: number;
    refined: number;
    mergedPairs: number;
  }>;
}

const MAX_MEMORIES_PER_DREAM = 50;

export interface RefinedMemoryItem {
  content: string;
  tags: string[];
}

type CreateMemoryInput = {
  content: string;
  metadata: ReturnType<typeof createMemoryMetadata>;
};

export interface KnowledgeSyncMemoryManager {
  createMemory(input: CreateMemoryInput): Promise<{ id: string }>;
  buildMemoryIndex(): Promise<void>;
}

export interface KnowledgeSyncOptions {
  /** 知识目录（缺省 `<pyappHome>/knowledge`） */
  knowledgeDir?: string;
  /** 同步水位线文件（缺省 `<pyappHome>/data/.memory_dream_last_sync`） */
  lastSyncFilePath?: string;
}

export interface DreamRefineMemoryManager {
  createMemory(input: CreateMemoryInput): Promise<{ id: string }>;
  deleteMemory(id: string): Promise<void>;
  getAllMemories(): Promise<Array<{ id: string }>>;
}

export interface ApplyRefinedResult {
  /** 全部替换已创建并确认落盘（且替换 ID 未与待删除原 ID 重合） */
  applied: boolean;
  createdIds: string[];
  deletedOriginalIds: string[];
}

/**
 * 校验并归一化 LLM 精炼输出。
 *
 * 任何一项 schema 漂移（非对象元素、空内容、非法 tags）都使整批无效，
 * 返回 null —— 调用方据此保留全部原记忆，绝不按“能用的先用”部分删除。
 */
export function normalizeRefinedItems(
  raw: unknown
): RefinedMemoryItem[] | null {
  if (!Array.isArray(raw)) return null;

  const items: RefinedMemoryItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return null;
    }
    const { content, tags } = entry as { content?: unknown; tags?: unknown };
    if (typeof content !== 'string' || content.trim().length === 0) {
      return null;
    }

    let normalizedTags: string[];
    if (tags === undefined || tags === null) {
      normalizedTags = [];
    } else if (typeof tags === 'string') {
      normalizedTags = tags.trim() ? [tags.trim()] : [];
    } else if (Array.isArray(tags)) {
      normalizedTags = [];
      for (const tag of tags) {
        if (typeof tag !== 'string') return null;
        const trimmed = tag.trim();
        if (trimmed) normalizedTags.push(trimmed);
      }
    } else {
      return null;
    }

    items.push({ content: content.trim(), tags: normalizedTags });
  }
  return items;
}

/**
 * 从 LLM 输出中提取精炼结果 JSON 数组。
 * 优先贪婪匹配整个数组；解析失败时尝试截断修复（LLM 输出可能被截断、
 * 或在数组尾追加解释文字/标点），仍失败返回 null（调用方降级保留原记忆）。
 */
export function extractRefineResult(
  content: string
): RefinedMemoryItem[] | null {
  const candidates: string[] = [];
  const greedy = content.match(/\[[\s\S]*\]/);
  if (greedy) candidates.push(greedy[0]);
  // 截断修复：取最后一个 } 之前的内容并补全数组闭合符
  const lastBrace = content.lastIndexOf('}');
  if (lastBrace > -1) {
    const cut = content.slice(0, lastBrace + 1);
    const openIdx = cut.indexOf('[');
    if (openIdx > -1) {
      candidates.push(`${cut.slice(openIdx)}]`);
    }
  }
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (Array.isArray(parsed)) {
        // 完整解析出的数组若 schema 漂移，整批无效：不得用截断候选“救回”部分条目
        return normalizeRefinedItems(parsed);
      }
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return null;
}

/**
 * 应用一组精炼替换：先创建全部新记忆 → 强制落盘并校验 → 才删除原记忆。
 *
 * 任意创建/校验失败都保留全部原记忆（宁可重复，不可丢失）。
 */
export async function applyRefinedMemories(
  memoryManager: DreamRefineMemoryManager,
  input: {
    type: string;
    typeName: string;
    originals: ReadonlyArray<{ id: string }>;
    refined: ReadonlyArray<RefinedMemoryItem>;
  }
): Promise<ApplyRefinedResult> {
  const { type, typeName, originals, refined } = input;
  const createdIds: string[] = [];
  if (refined.length === 0) {
    return { applied: false, createdIds, deletedOriginalIds: [] };
  }

  try {
    for (const item of refined) {
      const created = await memoryManager.createMemory({
        content: item.content,
        metadata: createMemoryMetadata({
          name: `精炼${typeName}`,
          type,
          tags: item.tags,
          priority: 12,
        }),
      });
      createdIds.push(created.id);
    }
  } catch (createErr) {
    logger.warn('Dream精炼: 新记忆创建失败，保留原记忆避免丢失', {
      typeName,
      error: createErr instanceof Error ? createErr.message : String(createErr),
    });
    return { applied: false, createdIds, deletedOriginalIds: [] };
  }

  if (createdIds.length !== refined.length) {
    logger.warn('Dream精炼: 创建数量与精炼结果不一致，保留原记忆避免丢失', {
      typeName,
      expected: refined.length,
      created: createdIds.length,
    });
    return { applied: false, createdIds, deletedOriginalIds: [] };
  }

  let persistedIds: Set<string>;
  try {
    // getAllMemories 会 flush 写入批次并读回磁盘；据此确认替换已持久化
    const persisted = await memoryManager.getAllMemories();
    persistedIds = new Set(persisted.map((m) => m.id));
  } catch (verifyErr) {
    logger.warn('Dream精炼: 替换落盘校验失败，保留原记忆避免丢失', {
      typeName,
      error: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
    });
    return { applied: false, createdIds, deletedOriginalIds: [] };
  }

  const originalIds = new Set(originals.map((m) => m.id));
  const missingIds = createdIds.filter((id) => !persistedIds.has(id));
  // contentHash 去重可能返回旧记忆 ID：随后删除该旧 ID 会把替换内容一起删掉
  const overlappingIds = createdIds.filter((id) => originalIds.has(id));
  if (missingIds.length > 0 || overlappingIds.length > 0) {
    logger.warn('Dream精炼: 替换未确认独立存在，保留原记忆避免丢失', {
      typeName,
      missingIds,
      overlappingIds,
    });
    return { applied: false, createdIds, deletedOriginalIds: [] };
  }

  const deletedOriginalIds: string[] = [];
  for (const original of originals) {
    try {
      await memoryManager.deleteMemory(original.id);
      deletedOriginalIds.push(original.id);
    } catch (deleteErr) {
      logger.warn('Dream精炼: 删除旧记忆失败，保留该旧记忆', {
        typeName,
        id: original.id,
        error:
          deleteErr instanceof Error ? deleteErr.message : String(deleteErr),
      });
    }
  }
  return { applied: true, createdIds, deletedOriginalIds };
}

function getLastSyncFilePath(override?: string): string {
  return (
    override ?? join(resolvePyappHome(), 'data', '.memory_dream_last_sync')
  );
}

interface KnowledgeSyncState {
  /** 每个知识文件各自已处理的 mtime（GitHub #147） */
  files: Record<string, number>;
  /** 旧版单数值水位：作为没有 per-file 记录的文件的初始基线 */
  legacyGlobal: number;
}

function loadSyncState(path: string): KnowledgeSyncState {
  const empty: KnowledgeSyncState = { files: {}, legacyGlobal: 0 };
  try {
    if (!existsSync(path)) return empty;
    const raw = readFileSync(path, 'utf-8').trim();
    if (!raw) return empty;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as {
        version?: unknown;
        files?: unknown;
      };
      if (parsed.files && typeof parsed.files === 'object') {
        const files: Record<string, number> = {};
        for (const [name, mtime] of Object.entries(
          parsed.files as Record<string, unknown>
        )) {
          if (typeof mtime === 'number' && Number.isFinite(mtime)) {
            files[name] = mtime;
          }
        }
        return { files, legacyGlobal: 0 };
      }
      return empty;
    }
    return { files: {}, legacyGlobal: parseInt(raw, 10) || 0 };
  } catch {
    return empty;
  }
}

async function saveSyncState(
  state: KnowledgeSyncState,
  path: string
): Promise<void> {
  await writeFileAtomic(
    path,
    JSON.stringify({ version: 1, files: state.files }, null, 2) + '\n'
  );
}

function parseFrontmatter(content: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  // GitHub #708：兼容 Windows CRLF frontmatter
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: content };

  const fm: Record<string, unknown> = {};
  const yamlLines = match[1].split(/\r?\n/);
  for (const line of yamlLines) {
    const kv = line.match(/^(\w[\w-]*):\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1];
    let value: unknown = kv[2].trim();
    if (
      typeof value === 'string' &&
      value.startsWith('"') &&
      value.endsWith('"')
    ) {
      value = value.slice(1, -1);
    }
    if (
      typeof value === 'string' &&
      value.startsWith('[') &&
      value.endsWith(']')
    ) {
      try {
        value = JSON.parse(value);
      } catch {
        /* keep as string */
      }
    }
    fm[key] = value;
  }
  return { frontmatter: fm, body: match[2].trim() };
}

function mapKnowledgeType(type?: unknown): string {
  const t = String(type || '').toLowerCase();
  const map: Record<string, string> = {
    project: 'project_knowledge',
    user: 'user_fact',
    preference: 'user_preference',
    system: 'code_pattern',
    decision: 'decision',
    knowledge: 'decision',
  };
  return map[t] || 'decision';
}

/**
 * 扫描知识库目录，回写新的 .md 文件到记忆系统
 *
 * 水位线（per-file，GitHub #147）：每个文件独立记录已处理的 mtime；只推进本轮
 * **已成功处理**（含刻意跳过的过短文件）的文件，失败文件保留旧水位以便重试；
 * 读取前捕获 mtime ⇒ 同步期间被修改的文件下一轮会因 mtime 更新而重新同步。
 * 兼容旧版单数值水位（作为无 per-file 记录的文件的初始基线）。
 */
export async function syncKnowledgeFiles(
  memoryManager: KnowledgeSyncMemoryManager,
  options: KnowledgeSyncOptions = {}
): Promise<number> {
  const knowledgeDir =
    options.knowledgeDir ?? join(resolvePyappHome(), 'knowledge');
  if (!existsSync(knowledgeDir)) return 0;

  const lastSyncFilePath = getLastSyncFilePath(options.lastSyncFilePath);
  const state = loadSyncState(lastSyncFilePath);
  const files = readdirSync(knowledgeDir).filter(
    (f) => f.endsWith('.md') && f !== 'index.md'
  );

  let stateChanged = false;
  if (state.legacyGlobal > 0) {
    // 旧版纯数字水位迁移：为当前文件落各自基线，避免迁移后旧文件被重新回写
    for (const file of files) {
      if (state.files[file] === undefined) {
        state.files[file] = state.legacyGlobal;
      }
    }
    state.legacyGlobal = 0;
    stateChanged = true;
  }
  let syncedCount = 0;
  for (const file of files) {
    const filePath = join(knowledgeDir, file);
    try {
      const stat = statSync(filePath);
      const mtimeMs = stat.mtimeMs;
      const lastSync = state.files[file] ?? state.legacyGlobal;
      if (mtimeMs <= lastSync) continue;

      const content = readFileSync(filePath, 'utf-8');
      const { frontmatter, body } = parseFrontmatter(content);

      const title = (frontmatter.title as string) || file.replace(/\.md$/, '');
      const tags = (frontmatter.tags as string[]) || [];
      const type = mapKnowledgeType(frontmatter.type || frontmatter.category);

      if (body.trim().length < 10) {
        // 内容过短是刻意跳过（非失败）：推进该文件水位，避免每轮重复扫描
        state.files[file] = mtimeMs;
        stateChanged = true;
        continue;
      }

      await memoryManager.createMemory({
        content: body.trim(),
        metadata: createMemoryMetadata({
          name: `\u{1F4C4} ${title}`,
          type,
          tags: Array.isArray(tags) ? tags : [String(tags)],
          priority: 15,
        }),
      });

      state.files[file] = mtimeMs;
      stateChanged = true;
      syncedCount++;
      logger.info('知识文件回写记忆', { file, type, title });
    } catch (err) {
      logger.warn('知识文件回写失败', { file, error: (err as Error).message });
    }
  }

  if (stateChanged) {
    await saveSyncState(state, lastSyncFilePath);
  }

  if (syncedCount > 0) {
    await memoryManager.buildMemoryIndex();
  }

  return syncedCount;
}

function buildDreamPrompt(
  typeName: string,
  memories: Array<{ id: string; content: string; tags: string[] }>
): string {
  const memoryList = memories
    .map(
      (m, i) =>
        `[${i}] ${m.content}${m.tags.length ? ` (标签: ${m.tags.join(', ')})` : ''}`
    )
    .join('\n');

  return `你是一个记忆系统精炼器。请审视以下${typeName}类型的记忆条目，完成合并和精炼：

## 规则
1. 合并表达同一事实的重复条目
2. 对相近偏好做归纳
3. 保留重要细节，删除冗余
4. 输出 JSON 数组，每项含 content 和 tags

## 原始记忆
${memoryList}

## 输出
只输出 JSON 数组：[{"content": "精炼记忆", "tags": ["tag1"]}]`;
}

export async function runMemoryDream(
  memoryManager: MemoryManagerImpl,
  opts?: { maxMemories?: number; skipKnowledgeSync?: boolean }
): Promise<DreamResult> {
  enterPhase('dream:cycle');
  try {
    let knowledgeSynced = 0;
    const details: DreamResult['details'] = [];

    // Phase 1: 知识文件回写（AutoDream 产物 → 记忆系统）
    if (!opts?.skipKnowledgeSync) {
      knowledgeSynced = await syncKnowledgeFiles(memoryManager);
      logger.info('知识文件同步完成', { count: knowledgeSynced });
    }

    // Phase 2: 内部 LLM 精炼
    const maxMemories = opts?.maxMemories || MAX_MEMORIES_PER_DREAM;
    const allMemories = await memoryManager.getAllMemories();

    if (allMemories.length < 2) {
      return {
        groupsProcessed: 0,
        originalCount: 0,
        refinedCount: 0,
        knowledgeSynced,
        details: [],
      };
    }

    const groups = new Map<string, typeof allMemories>();
    for (const m of allMemories) {
      const type = m.metadata?.type || 'unknown';
      if (!groups.has(type)) groups.set(type, []);
      groups.get(type)!.push(m);
    }

    // 精炼模型显式通过模型路由解析（DB 唯一事实来源），并匹配对应 provider，
    // 避免回退默认 provider 的不可控默认模型（曾导致 Kimi-K2.6 调 SiliconFlow 端点 400）
    const ai = resolveAiAccess();
    const routerPort = ai.getModelRouter() as {
      resolveAsync(role: string): Promise<string | null>;
    } | null;
    const registryPort = ai.getProviderRegistry() as {
      getByModel(model: string): unknown;
      getDefaultProvider(): unknown;
    } | null;
    const refineModel = routerPort
      ? await routerPort.resolveAsync('quick')
      : null;
    const provider =
      refineModel && registryPort
        ? registryPort.getByModel(refineModel)
        : registryPort?.getDefaultProvider();
    if (!provider) {
      logger.warn('MemoryDream: 无可用 AI Provider');
      return {
        groupsProcessed: 0,
        originalCount: 0,
        refinedCount: 0,
        knowledgeSynced,
        details: [],
      };
    }

    const client = ai.createToolAwareClient(provider) as {
      sendMessage(
        messages: unknown,
        options: unknown
      ): Promise<{ content: string }>;
    };
    let totalOriginal = 0;
    let totalRefined = 0;

    const typeNameMap: Record<string, string> = {
      user_fact: '用户身份',
      user_preference: '用户偏好',
      project_knowledge: '项目上下文',
      code_pattern: '系统指令',
      decision: '知识库',
    };

    for (const [type, memories] of groups) {
      if (memories.length < 2) continue;
      const batch = memories.slice(0, maxMemories);
      totalOriginal += batch.length;
      const typeName = typeNameMap[type] || type;

      try {
        const response = await client.sendMessage(
          [
            {
              role: 'user',
              content: buildDreamPrompt(
                typeName,
                batch.map((m) => ({
                  id: m.id,
                  content: m.content,
                  tags: m.metadata?.tags || [],
                }))
              ),
            },
          ],
          { model: refineModel, temperature: 0.3, maxTokens: 4096 }
        );

        const refined = extractRefineResult(response.content);
        if (!refined) {
          // LLM 输出格式漂移/截断（历史 error「JSON Parse error: Expected '}'」根因）：
          // 降级保留原记忆，仅 warn，不再 handleError 刷屏
          logger.warn('Dream精炼: LLM 输出无法解析为 JSON 数组，保留原记忆', {
            typeName,
            contentLength: response.content.length,
          });
          details.push({
            type: typeName,
            original: batch.length,
            refined: batch.length,
            mergedPairs: 0,
          });
          totalRefined += batch.length;
          continue;
        }
        if (refined.length === 0) {
          details.push({
            type: typeName,
            original: batch.length,
            refined: batch.length,
            mergedPairs: 0,
          });
          totalRefined += batch.length;
          continue;
        }

        // GitHub #89：先建后删（KB-MEM-TXN）+ 落盘校验。任何创建/校验失败都保留
        // 全部原记忆（宁可重复，不可丢失）；只有替换确认持久化后才删除旧记忆。
        const applied = await applyRefinedMemories(memoryManager, {
          type,
          typeName,
          originals: batch,
          refined,
        });
        if (!applied.applied) {
          details.push({
            type: typeName,
            original: batch.length,
            refined: batch.length,
            mergedPairs: 0,
          });
          totalRefined += batch.length;
          continue;
        }

        const mergedPairs = batch.length - refined.length;
        details.push({
          type: typeName,
          original: batch.length,
          refined: refined.length,
          mergedPairs: Math.max(0, mergedPairs),
        });
        totalRefined += refined.length;

        clearMemoryDegradation('dream');
        logger.info(`Dream精炼: ${typeName}`, {
          original: batch.length,
          refined: refined.length,
        });
      } catch (err) {
        recordMemoryDegradation(
          'dream',
          err instanceof Error ? err.message : String(err)
        );
        void handleError(err, {
          module: 'memory:dream',
          action: 'Dream 精炼失败',
          context: { typeName },
        });
        details.push({
          type: typeName,
          original: batch.length,
          refined: batch.length,
          mergedPairs: 0,
        });
        totalRefined += batch.length;
      }
    }

    await memoryManager.buildMemoryIndex();

    return {
      groupsProcessed: details.length,
      originalCount: totalOriginal,
      refinedCount: totalRefined,
      knowledgeSynced,
      details,
    };
  } finally {
    exitPhase('dream:cycle');
  }
}
