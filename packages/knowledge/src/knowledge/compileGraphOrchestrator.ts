/**
 * 编译后图谱自动提取编排（从 KnowledgeCompiler 拆出）。
 * 负责节流、互斥、内存压力让位、逐页提取与 node 级血缘写入。
 */
import { existsSync } from 'fs';
import { mkdir, readFile, rm, stat } from 'fs/promises';
import { dirname, join } from 'path';
import { getLogger, isMemoryUnderPressure } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { getKnowledgeRuntime } from './runtime';
import { isKnowledgeLlmBudgetExceededError } from './llmCall';
import type { GraphExtractor } from './graph/GraphExtractor';
import type { LineageStore } from './lineage/LineageStore';

const logger = getLogger('knowledge:compiler:graph');

/** 单次编译后图谱提取的页数上限（initial-build 全量重建防止无限排空） */
export const GRAPH_EXTRACT_MAX_PAGES = 50;
/** 单页内容上限：超过则跳过提取（提取 prompt 仅用前 8000 字符） */
export const GRAPH_EXTRACT_MAX_FILE_BYTES = 1024 * 1024;

export interface CompileGraphContext {
  graphExtractor?: GraphExtractor;
  currentDomain: string;
  lineage?: LineageStore;
  compileVersion: number;
  collectExistingPages(rawFiles: string[]): Promise<string[]>;
  isRunning(): boolean;
  setRunning(value: boolean): void;
}

export interface CompileGraphResultLike {
  totalFound: number;
  pagesCreated: number;
  compiledFiles?: string[];
}

// ─── 待重试队列（按域隔离，持久化在数据目录） ────────────────────────────────

export function getGraphExtractPendingPath(): string {
  return join(resolveDataSubDir(''), 'knowledge-graph-pending.json');
}

async function readPendingState(): Promise<Record<string, string[]>> {
  try {
    const raw = await readFile(getGraphExtractPendingPath(), 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string[]> = {};
    for (const [domain, pages] of Object.entries(
      parsed as Record<string, unknown>
    )) {
      if (!Array.isArray(pages)) continue;
      const list = pages.filter(
        (p): p is string => typeof p === 'string' && p.length > 0
      );
      if (list.length > 0) out[domain] = list;
    }
    return out;
  } catch {
    // @ignore-catch — 状态缺失/损坏时按无待重试处理
    return {};
  }
}

async function writePendingState(
  state: Record<string, string[]>
): Promise<void> {
  try {
    const path = getGraphExtractPendingPath();
    if (Object.keys(state).length === 0) {
      await rm(path, { force: true });
      return;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, JSON.stringify(state, null, 2));
  } catch (err) {
    logger.warn('图谱提取待重试列表持久化失败', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function loadPendingGraphPages(domain: string): Promise<string[]> {
  const state = await readPendingState();
  return state[domain] ?? [];
}

export async function savePendingGraphPages(
  domain: string,
  pages: string[]
): Promise<void> {
  const state = await readPendingState();
  const unique = [...new Set(pages)];
  if (unique.length === 0) {
    delete state[domain];
  } else {
    state[domain] = unique;
  }
  await writePendingState(state);
}

function dedupeExistingPages(pages: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const page of pages) {
    if (seen.has(page)) continue;
    seen.add(page);
    if (!existsSync(page)) continue;
    out.push(page);
  }
  return out;
}

function isBatchAbortError(err: unknown): boolean {
  return (
    isKnowledgeLlmBudgetExceededError(err) ||
    getKnowledgeRuntime().isInsufficientBalanceError(err)
  );
}

/** 编译后图谱自动提取入口；返回 true 表示调用方应跳过本轮末尾完成日志 */
export async function orchestrateAutoGraphExtract(
  rawFiles: string[],
  result: CompileGraphResultLike,
  ctx: CompileGraphContext
): Promise<boolean> {
  if (!(ctx.graphExtractor && result.totalFound > 0)) return false;

  const incremental = result.pagesCreated > 0;
  try {
    const pending = await loadPendingGraphPages(ctx.currentDomain);
    let candidatePages: string[] = [];

    const hasKnowledgeEdges = await ctx.graphExtractor.hasDomainEdges(
      ctx.currentDomain
    );
    if (incremental) {
      candidatePages = result.compiledFiles ?? [];
    } else if (pending.length === 0) {
      if (hasKnowledgeEdges) return false;
      candidatePages = await ctx.collectExistingPages(rawFiles);
    }

    const pagesToExtract = dedupeExistingPages([...candidatePages, ...pending]);
    if (pagesToExtract.length === 0) {
      if (pending.length > 0) {
        await savePendingGraphPages(ctx.currentDomain, []);
      }
      return false;
    }

    if (ctx.isRunning()) {
      logger.warn('图谱自动提取跳过：上一次提取仍在进行', {
        pages: pagesToExtract.length,
      });
      await savePendingGraphPages(ctx.currentDomain, pagesToExtract);
      return true;
    }
    if (isMemoryUnderPressure()) {
      logger.warn('图谱自动提取跳过：内存水位压力中（后台任务让位）', {
        pages: pagesToExtract.length,
      });
      await savePendingGraphPages(ctx.currentDomain, pagesToExtract);
      return true;
    }

    ctx.setRunning(true);
    logger.info('开始图谱自动提取', {
      pages: pagesToExtract.length,
      mode: incremental ? 'incremental' : 'initial-build',
      maxPages: GRAPH_EXTRACT_MAX_PAGES,
    });
    try {
      const limited = pagesToExtract.slice(0, GRAPH_EXTRACT_MAX_PAGES);
      const overflow = pagesToExtract.slice(limited.length);
      if (limited.length < pagesToExtract.length) {
        logger.warn('图谱自动提取页数超上限，截断', {
          total: pagesToExtract.length,
          kept: limited.length,
        });
      }

      let abortedAt: number | null = null;
      for (let i = 0; i < limited.length; i += 1) {
        const compiledFile = limited[i]!;
        try {
          await extractGraphForPage(compiledFile, ctx);
        } catch (err) {
          if (isBatchAbortError(err)) {
            logger.warn('图谱自动提取中止：批量级故障，剩余页面已排队待重试', {
              failedFile: compiledFile,
              remaining: limited.length - i + overflow.length,
              reason: err instanceof Error ? err.message : String(err),
            });
          } else {
            logger.warn('图谱提取页面异常，剩余页面已排队待重试', {
              failedFile: compiledFile,
              remaining: limited.length - i + overflow.length,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          abortedAt = i;
          break;
        }
      }

      const remaining =
        abortedAt === null
          ? overflow
          : [...limited.slice(abortedAt), ...overflow];
      await savePendingGraphPages(ctx.currentDomain, remaining);
    } finally {
      ctx.setRunning(false);
    }
    return false;
  } catch (err) {
    void handleError(err, {
      module: 'knowledge:compiler',
      action: 'graph_extract',
    });
    return false;
  }
}

/** 单页图谱提取 + node 级血缘；批次级错误向上抛出由编排器统一处理 */
async function extractGraphForPage(
  compiledFile: string,
  ctx: CompileGraphContext
): Promise<void> {
  let size: number;
  try {
    ({ size } = await stat(compiledFile));
  } catch (err) {
    logger.warn('图谱提取跳过不可读页面', {
      file: compiledFile,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (size > GRAPH_EXTRACT_MAX_FILE_BYTES) {
    logger.warn('图谱提取跳过超大页面', {
      file: compiledFile,
      bytes: size,
    });
    return;
  }
  let content: string;
  try {
    content = await readFile(compiledFile, 'utf-8');
  } catch (err) {
    logger.warn('图谱提取页面读取失败，跳过', {
      file: compiledFile,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const extracted = await ctx.graphExtractor!.extract(
    content,
    ctx.currentDomain
  );
  if (ctx.lineage && extracted) {
    try {
      // #2114：重抽取 0 边时也必须清理该页面旧 node 血缘，避免陈旧链接残留
      await ctx.lineage.purgeByDoc(compiledFile);
      const nodeIds = [
        ...new Set(
          (extracted.edges ?? []).flatMap((e) => [e.from, e.to])
        ),
      ];
      if (nodeIds.length > 0) {
        await ctx.lineage.addLinks(
          compiledFile,
          nodeIds.map((id) => ({
            artifactType: 'node',
            artifactId: id,
          })),
          ctx.compileVersion
        );
      }
    } catch (lineageErr) {
      logger.warning('node 血缘写入失败', {
        file: compiledFile,
        error: String(lineageErr),
      });
    }
  }
}
