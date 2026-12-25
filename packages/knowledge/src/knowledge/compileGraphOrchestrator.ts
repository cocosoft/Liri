/**
 * 编译后图谱自动提取编排（从 KnowledgeCompiler 拆出）。
 * 负责节流、互斥、内存压力让位、逐页提取与 node 级血缘写入。
 */
import { readFile, stat } from 'fs/promises';
import { getLogger, isMemoryUnderPressure } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getKnowledgeRuntime } from './runtime';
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

/** 编译后图谱自动提取入口；返回 true 表示调用方应跳过本轮末尾完成日志 */
export async function orchestrateAutoGraphExtract(
  rawFiles: string[],
  result: CompileGraphResultLike,
  ctx: CompileGraphContext
): Promise<boolean> {
  if (!(ctx.graphExtractor && result.totalFound > 0)) return false;

  const incremental = result.pagesCreated > 0;
  try {
    const hasKnowledgeEdges = await ctx.graphExtractor.hasDomainEdges(
      ctx.currentDomain
    );
    if (!(incremental || !hasKnowledgeEdges)) return false;

    const pagesToExtract = incremental
      ? (result.compiledFiles ?? [])
      : await ctx.collectExistingPages(rawFiles);
    if (pagesToExtract.length === 0) return false;

    if (ctx.isRunning()) {
      logger.warn('图谱自动提取跳过：上一次提取仍在进行', {
        pages: pagesToExtract.length,
      });
      return true;
    }
    if (isMemoryUnderPressure()) {
      logger.warn('图谱自动提取跳过：内存水位压力中（后台任务让位）', {
        pages: pagesToExtract.length,
      });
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
      if (limited.length < pagesToExtract.length) {
        logger.warn('图谱自动提取页数超上限，截断', {
          total: pagesToExtract.length,
          kept: limited.length,
        });
      }
      for (const [pageIndex, compiledFile] of limited.entries()) {
        const stop = await extractGraphForPage(
          compiledFile,
          limited.length - pageIndex - 1,
          ctx
        );
        if (stop) break;
      }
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

/** 单页图谱提取 + node 级血缘；true 表示批次级余额/配额不足应中止 */
async function extractGraphForPage(
  compiledFile: string,
  remaining: number,
  ctx: CompileGraphContext
): Promise<boolean> {
  try {
    const { size } = await stat(compiledFile);
    if (size > GRAPH_EXTRACT_MAX_FILE_BYTES) {
      logger.warn('图谱提取跳过超大页面', {
        file: compiledFile,
        bytes: size,
      });
      return false;
    }
    const content = await readFile(compiledFile, 'utf-8');
    const extracted = await ctx.graphExtractor!.extract(
      content,
      ctx.currentDomain
    );
    if (ctx.lineage && extracted && (extracted.edges?.length ?? 0) > 0) {
      try {
        const nodeIds = [
          ...new Set(extracted.edges.flatMap((e) => [e.from, e.to])),
        ];
        await ctx.lineage.purgeByDoc(compiledFile);
        await ctx.lineage.addLinks(
          compiledFile,
          nodeIds.map((id) => ({
            artifactType: 'node',
            artifactId: id,
          })),
          ctx.compileVersion
        );
      } catch (lineageErr) {
        logger.warning('node 血缘写入失败', {
          file: compiledFile,
          error: String(lineageErr),
        });
      }
    }
    return false;
  } catch (err) {
    if (getKnowledgeRuntime().isInsufficientBalanceError(err)) {
      logger.warn('图谱自动提取中止：供应商余额/配额不足', {
        failedFile: compiledFile,
        remaining,
        error: (err as Error).message,
      });
      return true;
    }
    return false;
  }
}
