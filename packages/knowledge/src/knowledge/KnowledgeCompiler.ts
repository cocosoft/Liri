/**
 * LLM 知识编译管道 (KnowledgeCompiler)
 * Many-to-many 编译范型 — 对标 Karpathy LLM Wiki 方法论
 *
 * 一条 raw 源文件触发多页面更新：
 *   1. 创建/更新主摘要页
 *   2. 提取实体/概念生成独立页面
 *   3. 更新现有相关页面（交叉引用、矛盾标注）
 *
 * 职责：
 *   1. 读取 raw/ 目录的原始数据文件
 *   2. 通过 LLM 编译为多个结构化 Markdown wiki 页面
 *   3. 写入知识库目录并更新索引（index.md / log.md）
 *   4. 追踪原始文件来源（通过 companion .meta.json）
 */
import { readdir, readFile, mkdir, stat } from 'fs/promises';
import { join, dirname, basename, resolve } from 'path';
import { existsSync, rmSync, type Stats } from 'fs';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { LRUCache } from '@openliri/infra/utils/cache';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { enterPhase, exitPhase } from '@openliri/infra/diagnostics';
import type { AIMessage, AIService } from '@openliri/infra/utils/aiContract';
import { AIMessageRole } from '@openliri/infra/utils/aiContract';
import {
  isPathWithin,
  resolveKnowledgeDir,
  resolveDomainDir,
} from '@openliri/infra/environment';
import { globalEventBus } from '@openliri/kernel';
import { FileRegistry } from '@openliri/service/services/file/FileRegistry';
import { FileSource } from '@openliri/service/services/file/types';
import { IndexManager } from './IndexManager';
import { WikiLinter, defaultRules } from './lint/WikiLinter';
import { getKnowledgeRuntime } from './runtime';
import { GraphExtractor } from './graph/GraphExtractor';
import { KnowledgeGraph } from './graph/KnowledgeGraph';
import { SchemaLoader } from './schema/SchemaLoader';
import { RecordStore } from './record/RecordStore';
import { extractRecordsFromCompiledPages } from './record/RecordExtractor';
import { RuleStore } from './rule/RuleStore';
import {
  extractRulesFromCompiledPages,
  detectRuleConflicts,
} from './rule/RuleExtractor';
import { computeFileDigest } from './lineage/contentFingerprint';
import { LineageStore } from './lineage/LineageStore';
import {
  extractDocument,
  DOCUMENT_EXTRACT_EXTS,
} from './ingestion/extractors/TextExtractor';
import { isRawCompanionFile } from './ingestion/ingestionRules';
// 内存水位（2026-09-02）：非关键后台任务在压力下暂停（OS kswapd 式分级回收）
import {
  startCompileProgress,
  updateCompileProgress,
  finishCompileProgress,
  abortCompileProgress,
} from './CompileProgressTracker';
import { RAW_STAT_CONCURRENCY } from './defaults';
import { callKnowledgeLlm, isKnowledgeLlmBudgetExceededError } from './llmCall';
import { KnowledgeConfig } from './KnowledgeConfig';
import { resolveGeneratedPagePath } from './generatedPagePath';
import { writeAuditLog } from './KnowledgeAuditLogger';
import {
  decideDigestCheck,
  decideLintRatchet,
  buildLintRatchetSnapshot,
} from './compilePolicy';
import type { LintRatchetSnapshot } from './compilePolicy';
import { withCompileLock } from './compileLock';
import { orchestrateAutoGraphExtract } from './compileGraphOrchestrator';
import { runPostCompileLintGate } from './compileLintGate';
import type { CompileLintGateOutcome } from './compileLintGate';
import {
  readCompileState,
  saveCompileState,
  type CompileState,
} from './compileState';

export { resolveGeneratedPagePath } from './generatedPagePath';

const logger = getLogger('knowledge:compiler');

export {
  decideDigestCheck,
  decideLintRatchet,
  buildLintRatchetSnapshot,
} from './compilePolicy';
export type {
  DigestCheckVerdict,
  LintRatchetDecision,
  LintRatchetSnapshot,
} from './compilePolicy';

/** 可编译的文件扩展名（不含 .meta.json 伴侣文件）
 * K1（知识库优化）：加入 PDF/DOCX/XLSX——文档类在 compileFile 入口经 extractor 抽取
 * 文本层后进入既有 LLM 编译管线（见 TextExtractor.DOCUMENT_EXTRACT_EXTS）。 */
function assertSafeCompileDomain(name: unknown): string {
  if (typeof name !== 'string') {
    throw new Error(`非法域名: ${String(name)}`);
  }
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.startsWith('.') ||
    /[. ]$/.test(trimmed) ||
    /[\\/\u0000-\u001f<>:"|?*]/.test(trimmed)
  ) {
    throw new Error(`非法域名: ${name}`);
  }
  return trimmed;
}

const COMPILABLE_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.json',
  '.csv',
  '.tsv',
  '.xml',
  '.yaml',
  '.yml',
  ...DOCUMENT_EXTRACT_EXTS,
]);

/** LLM 输出中 page-break 分隔符 */
const PAGE_BREAK = '---page-break---';

/**
 * 知识编译单次 LLM 输出 token 预算（P0 长文截断修复，2026-09-07）
 * transport 层 max_tokens 缺省 4096（ChatCompletionsTransport），多页产物易被静默截断；
 * 预算优先取 DB model_registry.max_output_tokens（数出同源），无记录/读取失败时用本默认值。
 */
const COMPILE_DEFAULT_MAX_TOKENS = 8192;
/** 编译单次输出 token 硬上限（对齐 ai/MaxOutputRetryHandler 的 maxOutputLimit） */
const COMPILE_MAX_TOKENS_LIMIT = 64000;

/** K12（2026-11-26）：页面列表涉及的目录（去重，保持出现顺序） */
function uniqueDirsOf(pages: string[]): string[] {
  return [...new Set(pages.map((pagePath) => dirname(pagePath)))];
}

export interface CompileOptions {
  /** 是否强制重编译所有文件，默认 false（仅编译更新的文件） */
  force?: boolean;
  /** 编译后是否自动运行 lint 检查，默认 true */
  lint?: boolean;
  /** 编译时使用的模型名，默认使用 aiService 的默认模型 */
  model?: string;
  /**
   * 编译目标域（`~/.pyapp/knowledge/domains/<domain>`）；缺省 ⇒ 全局 knowledge 目录。
   *
   * PR #14（2026-11-19 复核合入）：域内编译的读/写根必须一起切换到域目录，
   * 否则 `raw/` 与产物会落在全局目录（域知识永远编译不到自己那边）。
   */
  domain?: string;
}

export interface CompileResult {
  compiled: number;
  skipped: number;
  errors: string[];
  totalFound: number;
  /** many-to-many: 实际生成的 wiki 页面总数（一条源文件可生成多页） */
  pagesCreated: number;
  /** 编译产出的文件路径列表（用于后续图谱提取） */
  compiledFiles: string[];
  /** R4：本次实际产出页面的源 raw 列表（原文分块刷新钩子用） */
  compiledRaws: string[];
  /** 编译轮次版本（K5.3，血缘/快照绑定） */
  version?: number;
  /** #2648：lint 棘轮门禁结果（含阻断标记与新增错误 Top 页面/规则） */
  lintGate?: CompileLintGateOutcome;
  /** #2648：lint 棘轮超限 ⇒ 本次发布被阻断（index.md 已回滚、不广播知识变更） */
  publishBlocked?: boolean;
  /** 编译质量信息（v1.5 新增） */
  quality?: {
    /** 0-100，基于 lint 问题数计算 */
    lintScore: number;
    /** 是否有告警 */
    hasWarnings: boolean;
    /** 编译失败次数（用于回滚阈值判断） */
    consecutiveFails: number;
  };
}

/**
 * LLM 知识编译器
 * Many-to-many 编译范型：
 *   一条 raw 源文件 → LLM 产出多个 wiki 页面（摘要页 + 实体/概念页）
 *   自动维护 index.md / log.md，确保知识"积累"而非替换。
 */
export class KnowledgeCompiler {
  /** 编译根（由 `applyKnowledgeRoot()` 统一赋值：构造器一次 + 每次 `compile({domain})`） */
  private knowledgeRoot!: string;
  private rawDir!: string;
  /** 当前编译域（缺省 knowledge），供图谱/规则/记录抽取归属使用 */
  private currentDomain: string = 'knowledge';
  private aiService: AIService;
  private indexManager!: IndexManager;
  private graphExtractor?: GraphExtractor;
  /**
   * 图谱自动提取互斥（2026-09-02 排查"会话中断"补充）：编译可能被调度器/
   * 用户多次触发叠加——若已有提取在进行，本次跳过避免后台任务堆积竞争事件循环
   * 与内存（证据：agentic 运行期与图谱提取并发时 RSS 尖峰 2-4.4GB、GC STW 最长 13.9s）。
   */
  private graphExtractRunning = false;
  /** 编译 max_tokens 预算缓存（key=模型名，避免逐文件查 DB；P0 长文截断修复）
   *  R01-004（2026-09-24）：改用共享缓存设施 `utils/cache` 的 LRUCache（原为自建
   *  `new Map`，无上限）；键空间=模型名（有限），故不设 TTL，仅以 maxSize 约束内存。 */
  private maxTokensCache = new LRUCache<number>(64);
  /** K5 血缘：可选注入的 LineageStore（记录 doc→page 血缘） */
  private lineage?: LineageStore;
  /** K5.3 本次编译版本（runner 注入） */
  private compileVersion = 1;

  constructor(
    aiService: AIService,
    graphExtractor?: GraphExtractor,
    runtime?: { lineage?: LineageStore; version?: number }
  ) {
    this.aiService = aiService;
    this.graphExtractor = graphExtractor;
    this.lineage = runtime?.lineage;
    this.compileVersion = runtime?.version ?? 1;
    this.applyKnowledgeRoot();
  }

  /**
   * 切换编译根：`domain` 缺省 ⇒ 全局 `~/.pyapp/knowledge`；给定 ⇒ `…/domains/<domain>`。
   *
   * 只在这里算一次（构造函数与 `compile({domain})` 共用），避免"默认根"出现第二份表达式。
   * `indexManager` 跟着根换 —— 它按根读写 `index.md`/`log.md`。
   */
  private applyKnowledgeRoot(domain?: string): void {
    this.currentDomain = domain || 'knowledge';
    this.knowledgeRoot = domain
      ? resolveDomainDir(domain)
      : resolveKnowledgeDir();
    this.rawDir = join(this.knowledgeRoot, 'raw');
    this.indexManager = new IndexManager(this.knowledgeRoot);
  }

  /**
   * 执行编译（many-to-many）——同域/同知识根串行排队，避免状态/页面并发覆盖。
   */
  async compile(options: CompileOptions = {}): Promise<CompileResult> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('invalid compile options: object is required');
    }
    if (options.domain !== undefined) {
      options = {
        ...options,
        domain: assertSafeCompileDomain(options.domain),
      };
    }
    const lockKey = options.domain
      ? resolveDomainDir(options.domain)
      : resolveKnowledgeDir();
    return withCompileLock(lockKey, () => this.compileInternal(options));
  }

  /**
   * 编译实现（调用方必须已持有 compileLocks 锁）
   * 每条 raw 源文件触发多页面生成，完成后更新索引
   */
  private async compileInternal(
    options: CompileOptions = {}
  ): Promise<CompileResult> {
    enterPhase('knowledge:compile');
    try {
      const { force = false, model, domain } = options;
      // PR #14：域内编译 ⇒ 读写根（raw / 产物 / index）一起切到域目录
      this.applyKnowledgeRoot(domain);

      // 编译模型解析：显式通过模型路由（DB 唯一事实来源）解析，
      // 任务类型 knowledge_compile（模型管理 → 任务分工可配置），
      // 避免回退到 ProviderRegistry 默认 provider 的不可控默认模型
      // （曾导致无效模型名 Pro/moonshotai/Kimi-K2.6 调 SiliconFlow 端点 400）
      const resolvedModel =
        model ||
        (await getKnowledgeRuntime().resolveModelAsync('knowledge_compile')) ||
        undefined;

      const result: CompileResult = {
        compiled: 0,
        skipped: 0,
        errors: [],
        totalFound: 0,
        pagesCreated: 0,
        compiledFiles: [],
        compiledRaws: [],
      };

      const hasRawDir = existsSync(this.rawDir);
      let rawFiles: string[] = [];
      if (hasRawDir) {
        await mkdir(this.knowledgeRoot, { recursive: true });
        rawFiles = await this.collectRawFiles();
      }
      result.totalFound = rawFiles.length;

      // 加载编译状态快照（清理已删除 raw 产物即使在无 raw 文件时也需执行）
      const compileState = await readCompileState();
      const cleanedCount = await this.cleanupDeletedRawFiles(
        new Set(rawFiles),
        compileState
      );
      if (cleanedCount > 0) {
        logger.info('已清理已删除 raw 文件的编译产物', { cleanedCount });
      }

      if (!hasRawDir) {
        logger.info('raw 目录不存在，跳过编译', { rawDir: this.rawDir });
        return result;
      }
      if (rawFiles.length === 0) return result;

      // W9: 开始编译进度追踪
      startCompileProgress(rawFiles.length);
      // K5.3：编译轮次版本（血缘/快照绑定，每次运行 +1）
      const version = (compileState?.lastVersion ?? 0) + 1;
      this.compileVersion = version;
      const newState: CompileState = {
        lastCompileAt: Date.now(),
        lastVersion: version,
        docs: {},
      };
      // 棘轮基线跨轮继承：丢失基线会让每轮重新 adopt 当前错误数，只减不增门禁失效
      if (compileState?.lintErrorBaseline !== undefined) {
        newState.lintErrorBaseline = compileState.lintErrorBaseline;
      }
      // K5.1：raw 内容指纹缓存（同一次编译内每个文件至多读一次）
      const digestCache = new Map<string, string>();
      const digestFor = async (file: string): Promise<string> => {
        let digest = digestCache.get(file);
        if (!digest) {
          digest = await computeFileDigest(file);
          digestCache.set(file, digest);
        }
        return digest;
      };

      // 检查是否有可用 Provider：options.model 显式指定时不检查
      if (!resolvedModel && getKnowledgeRuntime().providerCount() === 0) {
        const errMsg =
          '未找到可用供应商，跳过编译。请通过 /provider 命令配置供应商（如 deepseek/openai）。';
        logger.error('知识编译失败', { error: errMsg });
        result.errors.push(errMsg);
        abortCompileProgress(errMsg);
        return result;
      }

      // K11（2026-11-26）：整轮开始前并发取一次 raw stat 快照
      // （真机 593 文件：串行 13–16ms ⇒ 并发 32 约 1.1–2.1ms；stat 是纯读操作）
      const rawStats = await this.prefetchRawStats(rawFiles);

      // K12（2026-11-26）：页面目录 mtime 观测（每目录每轮至多 stat 一次）
      // 与「本轮已确认」的目录快照（写回状态，供下轮短路）
      const observedDirMtimes = new Map<string, number>();
      const observeDirMtime = async (
        dir: string
      ): Promise<number | undefined> => {
        const hit = observedDirMtimes.get(dir);
        if (hit !== undefined) return hit;
        try {
          const mtimeMs = (await stat(dir)).mtimeMs;
          observedDirMtimes.set(dir, mtimeMs);
          return mtimeMs;
        } catch (_err) {
          // 目录不存在（或不可访问）⇒ 视为「已变化」，退回逐页复核
          return undefined;
        }
      };
      const verifiedDirMtimes: Record<string, number> = {};
      const batchState = { budgetExhausted: false };

      for (const rawFile of rawFiles) {
        if (batchState.budgetExhausted) break;
        await this.processRawFileForCompile(rawFile, {
          force,
          resolvedModel,
          compileState,
          newState,
          digestFor,
          result,
          rawStat: rawStats.get(rawFile),
          observeDirMtime,
          cachedDirMtimes: compileState?.pageDirMtimes,
          verifiedDirMtimes,
          batchState,
        });
      }

      // K12：只把本轮真正确认过的目录快照合并回状态（旧值保留 ⇒ 失效由比对负责）
      const mergedDirMtimes = {
        ...(compileState?.pageDirMtimes ?? {}),
        ...verifiedDirMtimes,
      };
      if (Object.keys(mergedDirMtimes).length > 0) {
        newState.pageDirMtimes = mergedDirMtimes;
      }

      // 返回本轮编译版本（K5.3：runner/检索/审计标注用）
      result.version = version;

      // W9: 编译完成（KB-COMPILE-ASYNC：携带结果摘要，供前端进度轮询展示）
      finishCompileProgress({
        compiled: result.compiled,
        skipped: result.skipped,
        errors: result.errors.length,
      });

      // #2648：先更新 index.md 再跑 lint（新页面被索引引用，不会误报孤儿），
      // 棘轮超限时回滚 index.md 并阻断本次发布（不写 compile log / 不广播知识变更 / 不推进状态快照）。
      let lintOutcome: CompileLintGateOutcome | undefined;
      if (result.pagesCreated > 0) {
        const indexFilePath = join(this.knowledgeRoot, 'index.md');
        const indexBackup = existsSync(indexFilePath)
          ? await readFile(indexFilePath, 'utf-8')
          : null;
        await this.indexManager.updateIndexMd();
        lintOutcome = await this.runPostCompileLint(options, result, newState);
        if (lintOutcome?.blocked) {
          try {
            if (indexBackup === null) {
              rmSync(indexFilePath, { force: true });
            } else {
              await writeFileAtomic(indexFilePath, indexBackup);
            }
          } catch (rollbackErr) {
            logger.error('lint 棘轮超限后回滚 index.md 失败', {
              error:
                rollbackErr instanceof Error
                  ? rollbackErr.message
                  : String(rollbackErr),
            });
          }
          result.lintGate = lintOutcome;
          result.publishBlocked = true;
          logger.warn('lint 棘轮超限 ⇒ 已阻断本次编译发布', {
            errors: lintOutcome.errors,
            baseline: lintOutcome.baseline,
            topErrorPages: lintOutcome.delta.topErrorPages,
            topErrorRules: lintOutcome.delta.topErrorRules,
          });
          return result;
        }
      }
      if (lintOutcome) result.lintGate = lintOutcome;

      // 持久化编译状态快照（棘轮阻断时保留旧快照，下一轮重试/修复后再发布）
      await saveCompileState(newState);

      // many-to-many: 全部编译完成后发布索引更新（index.md 已在 lint 前更新）
      await this.publishCompileIndexUpdate(result);

      // LLM 图谱自动提取（编译后）
      // 触发条件：本次有新编译页面（增量提取新页面），或全部跳过但 knowledge
      // 域尚无图谱数据（从既有编译页面全量构建，避免图谱永远为空）
      const graphAborted = await this.maybeAutoExtractGraph(rawFiles, result);
      if (graphAborted) return result;

      // 2026-12-26：空转（0 源文件 / 0 页面 / 0 错误）降为 debug，避免周期刷屏
      const compileLog =
        result.compiled === 0 &&
        result.pagesCreated === 0 &&
        result.errors.length === 0
          ? logger.debug.bind(logger)
          : logger.info.bind(logger);
      compileLog(
        `many-to-many 编译完成: ${result.compiled} 个源文件, ` +
          `${result.pagesCreated} 个页面, ${result.skipped} 个跳过, ` +
          `${result.errors.length} 个错误`
      );

      return result;
    } finally {
      exitPhase('knowledge:compile');
    }
  }

  /**
   * T3（2026-11-17）：单个 raw 文件的增量判定 + 编译 + 快照/血缘写入
   * （原样搬出 `compile` 的循环体；`continue` 改为 `return`）。
   */
  private async processRawFileForCompile(
    rawFile: string,
    ctx: {
      force: boolean;
      resolvedModel: string | undefined;
      compileState: CompileState | null;
      newState: CompileState;
      digestFor: (file: string) => Promise<string>;
      result: CompileResult;
      /** K11：本轮 stat 快照（缺省 ⇒ 本文件单独 stat，测试/其它调用方不受影响） */
      rawStat?: Stats;
      /** K12：页面目录 mtime 观测（缺省 ⇒ 不做目录短路，行为退回逐页 stat） */
      observeDirMtime?: (dir: string) => Promise<number | undefined>;
      /** K12：上轮写下的目录 mtime 快照 */
      cachedDirMtimes?: Record<string, number>;
      /** K12：本轮确认过的目录快照（调用方合并后写回状态） */
      verifiedDirMtimes?: Record<string, number>;
      /** issue #2646：预算耗尽后中止当前批次剩余文件 */
      batchState?: { budgetExhausted: boolean };
    }
  ): Promise<void> {
    const { force, resolvedModel, compileState, newState, digestFor, result } =
      ctx;
    try {
      // K7（2026-11-26）：本轮只 stat 一次 raw（原实现共 stat 2-3 次）
      // K11：优先用整轮 stat 快照；快照缺失（文件在拍快照后消失）⇒ 退回单文件 stat
      const rawStat = ctx.rawStat ?? (await stat(rawFile));
      const prevState = compileState?.docs[rawFile];

      // K12：目录 mtime 短路 —— 仅当「raw 未变（mtime + size）」才尝试；
      // 页面目录都未变 ⇒ 页面集合与时间戳未变，跳过逐页 stat。
      const dirShortCircuit =
        !force && prevState
          ? await this.canSkipPageStats(prevState, rawStat, ctx)
          : false;

      const verdict = force
        ? { needsCompile: true, pages: prevState?.pages }
        : dirShortCircuit
          ? { needsCompile: false, pages: prevState?.pages }
          : await this.needsRecompile(rawFile, rawStat, prevState?.pages, {
              observe: ctx.observeDirMtime,
            });
      if (verdict.dirMtimes && ctx.verifiedDirMtimes) {
        Object.assign(ctx.verifiedDirMtimes, verdict.dirMtimes);
      }
      let needsCompile = verdict.needsCompile;
      // 本轮已确认的页面列表（快照缺失时由 `.meta.json` 补出，回写快照供下轮复用）
      const knownPages = verdict.pages ?? prevState?.pages;

      /** 跳过时把 mtime / 大小（及已确认的页面列表）落回新快照，避免下轮重复判定 */
      const recordSkip = (digestCheckedAt?: number): void => {
        // K9：只有「本轮真的读过内容」才刷新复检时间，否则沿用旧值
        const checkedAt = digestCheckedAt ?? prevState?.digestCheckedAt;
        newState.docs[rawFile] = {
          mtime: rawStat.mtimeMs,
          size: rawStat.size,
          compiledAt: prevState?.compiledAt ?? Date.now(),
          ...(prevState?.digest ? { digest: prevState.digest } : {}),
          ...(checkedAt === undefined ? {} : { digestCheckedAt: checkedAt }),
          ...(knownPages ? { pages: knownPages } : {}),
        };
      };

      // 增量优化：通过编译状态快照跳过 mtime 未变更的文件；
      // K5.1：mtime 一致时再比对内容指纹，内容变但 mtime 未变也触发重编译
      if (!force && !needsCompile) {
        if (prevState && prevState.mtime === rawStat.mtimeMs) {
          if (prevState.digest) {
            // K9：先用已免费的 stat.size 判，未变则按复检周期决定是否读内容
            const now = Date.now();
            const digestVerdict = decideDigestCheck({
              prevSize: prevState.size,
              currentSize: rawStat.size,
              digestCheckedAt: prevState.digestCheckedAt,
              now,
            });
            if (digestVerdict === 'size-changed') {
              needsCompile = true;
              logger.info('文件大小变化触发重编译（mtime 未变）', {
                file: rawFile,
                prevSize: prevState.size,
                size: rawStat.size,
              });
            } else if (digestVerdict === 'defer') {
              // 大小未变且复检未到期 ⇒ 不读内容（原实现此处每轮读全文做 sha1）
              result.skipped++;
              recordSkip();
              updateCompileProgress(result.compiled + result.skipped);
              return;
            } else {
              const digest = await digestFor(rawFile);
              if (digest === prevState.digest) {
                // 指纹一致 → 内容未变，安全跳过（并刷新复检时间）
                result.skipped++;
                recordSkip(now);
                updateCompileProgress(result.compiled + result.skipped);
                return;
              }
              // 指纹不同但 mtime 相同 → 内容被改写（如 touch 保留 mtime），强制编译
              needsCompile = true;
              logger.info('内容指纹变化触发重编译（mtime 未变）', {
                file: rawFile,
              });
            }
          } else {
            // 旧快照无 digest（迁移期）→ 维持原跳过行为，新编译后自动补指纹
            result.skipped++;
            recordSkip();
            updateCompileProgress(result.compiled + result.skipped);
            return;
          }
        }
        // mtime 变更了但 needsRecompile 返回 false（编译产物仍更新）⇒ 落到下方跳过分支
      }

      if (!needsCompile) {
        // 记录当前 mtime 到新快照（即使跳过也要记录，避免下次重复判断）
        recordSkip();
        result.skipped++;
        updateCompileProgress(result.compiled + result.skipped);
        return;
      }

      const pages = await this.compileFile(rawFile, resolvedModel);
      result.compiled++;
      result.pagesCreated += pages.length;
      result.compiledFiles.push(...pages);
      // R4：实际产出页面的源 raw 记录（供原文分块页码索引刷新）
      if (pages.length > 0) result.compiledRaws.push(rawFile);

      // 编译成功，记录到快照（含内容指纹 K5.1 / 大小与复检时间 K9 / 页面列表 K7）
      try {
        newState.docs[rawFile] = {
          mtime: rawStat.mtimeMs,
          size: rawStat.size,
          compiledAt: Date.now(),
          digest: await digestFor(rawFile),
          digestCheckedAt: Date.now(),
          ...(pages.length > 0 ? { pages } : {}),
        };
      } catch (_err) {
        // 指纹计算失败不影响编译主流程（下次仍会按 mtime 判定）
      }

      // K5.2 血缘：doc(raw) → 本次编译页面（幂等；重编译先 purge 再写）
      if (this.lineage && pages.length > 0) {
        try {
          await this.lineage.purgeByDoc(rawFile);
          await this.lineage.addLinks(
            rawFile,
            pages.map((p) => ({
              artifactType: 'page' as const,
              artifactId: p,
            })),
            this.compileVersion,
            // issue #2240：域编译必须传递 domain，避免全部落默认 knowledge
            this.currentDomain || 'knowledge'
          );
        } catch (lineageErr) {
          // 血缘写入失败不影响编译主流程
          logger.warning('血缘写入失败', {
            file: rawFile,
            error: String(lineageErr),
          });
        }
      }

      updateCompileProgress(result.compiled + result.skipped);
      logger.info('文件编译完成', { file: rawFile, pages: pages.length });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (isKnowledgeLlmBudgetExceededError(error)) {
        // issue #2646：预算耗尽属于批次级错误，快速中止当前批次，避免逐文件刷 error
        if (ctx.batchState) ctx.batchState.budgetExhausted = true;
        if (!result.errors.some((item) => item.includes('预算已耗尽'))) {
          result.errors.push(`${rawFile}: ${errMsg}`);
        }
        result.skipped++;
        updateCompileProgress(result.compiled + result.skipped, errMsg);
        logger.warn('LLM 预算已耗尽，已中止当前编译批次', {
          file: rawFile,
          compiled: result.compiled,
          skipped: result.skipped,
        });
        return;
      }
      result.errors.push(`${rawFile}: ${errMsg}`);
      result.skipped++;
      updateCompileProgress(result.compiled + result.skipped, errMsg);
      logger.error('文件编译失败', { file: rawFile, error: errMsg });
    }
  }

  /**
   * T3（2026-11-17）：全部编译完成后更新索引并广播知识变更（原样搬出）。
   */
  private async publishCompileIndexUpdate(
    result: CompileResult
  ): Promise<void> {
    if (result.pagesCreated === 0) return;
    // #2648：index.md 已在 lint 门禁前更新（阻断发布时会回滚），此处只做日志与广播
    await this.indexManager.appendLog({
      timestamp: Date.now(),
      action: 'compile',
      source: 'KnowledgeCompiler',
      pages: [],
      detail: `many-to-many 编译: ${result.compiled} 个源文件 → ${result.pagesCreated} 个页面`,
    });
    // 发布知识变更事件，触发 KnowledgeRouter 倒排索引全量重建，
    // 使编译入库的新文档可被搜索立即命中（而非等待下次重启）
    globalEventBus.publish('knowledge:changed', {
      action: 'updated',
      filePath: this.knowledgeRoot,
    });
  }

  /**
   * 编译后 lint + 错误数棘轮（实现位于 compileLintGate）。
   */
  private async runPostCompileLint(
    options: CompileOptions,
    result: CompileResult,
    newState: CompileState
  ): Promise<CompileLintGateOutcome | undefined> {
    return await runPostCompileLintGate(
      this.knowledgeRoot,
      this.indexManager,
      options,
      result,
      newState
    );
  }
  /**
   * 编译后图谱自动提取（实现位于 compileGraphOrchestrator）。
   */
  private async maybeAutoExtractGraph(
    rawFiles: string[],
    result: CompileResult
  ): Promise<boolean> {
    return orchestrateAutoGraphExtract(rawFiles, result, {
      graphExtractor: this.graphExtractor,
      currentDomain: this.currentDomain,
      lineage: this.lineage,
      compileVersion: this.compileVersion,
      collectExistingPages: (files) => this.collectExistingPages(files),
      isRunning: () => this.graphExtractRunning,
      setRunning: (value) => {
        this.graphExtractRunning = value;
      },
    });
  }
  /**
   * K11（2026-11-26）：整轮开始前并发 stat 全部 raw，得到本轮统一的 stat 快照。
   *
   * 真机 593 文件：串行 13–16 ms ⇒ 并发 32 约 1.1–2.1 ms（`stat` 纯读，只占瞬时句柄）。
   *
   * 快照口径的代价：本轮**中途**被改写的文件按快照判定，最多延后一轮被发现
   * （下一轮 mtime/大小已变，仍会重编译）。stat 失败（快照期间被删）⇒ 不入快照，
   * 调用方退回单文件 stat，走既有错误路径。
   */
  private async prefetchRawStats(files: string[]): Promise<Map<string, Stats>> {
    const out = new Map<string, Stats>();
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < files.length) {
        const file = files[cursor++];
        try {
          out.set(file, await stat(file));
        } catch (_err) {
          // 快照期间被删 ⇒ 交给调用方的单文件 stat 兜底
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(RAW_STAT_CONCURRENCY, files.length) }, () =>
        worker()
      )
    );
    return out;
  }

  /**
   * 收集 raw 目录中的可编译文件
   */
  private async collectRawFiles(): Promise<string[]> {
    const files: string[] = [];
    const rawEntries = await readdir(this.rawDir, { withFileTypes: true });

    for (const entry of rawEntries) {
      if (!entry.isFile()) continue;
      const file = entry.name;
      // 跳过伴侣文件（.meta.json / .locators.json）
      if (isRawCompanionFile(file)) continue;

      const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
      if (COMPILABLE_EXTENSIONS.has(ext)) {
        files.push(join(this.rawDir, file));
      }
    }

    return files.sort();
  }

  /**
   * 收集既有编译产物页面（全量图谱构建用）
   * 通过 raw 文件的 companion .meta.json 获取其生成的页面列表
   */
  private async collectExistingPages(rawFiles: string[]): Promise<string[]> {
    const pages: string[] = [];
    const root = resolve(this.knowledgeRoot);
    for (const rawFile of rawFiles) {
      const metaFile = `${rawFile}.meta.json`;
      if (!existsSync(metaFile)) continue;
      try {
        const meta = JSON.parse(await readFile(metaFile, 'utf-8'));
        if (Array.isArray(meta.pages)) {
          for (const page of meta.pages) {
            if (typeof page !== 'string' || pages.includes(page)) continue;
            const resolved = resolve(page);
            if (resolved === root || !isPathWithin(root, resolved)) continue;
            pages.push(page);
          }
        }
      } catch {
        // 忽略损坏的 meta 文件
      }
    }
    return pages;
  }

  /**
   * 判断是否需要重编译（many-to-many 感知）
   * 检查页面列表，任一页面缺失或过时就重编译
   *
   * K7（2026-11-26）：页面列表优先取编译状态快照里缓存的 `pages`（与 companion
   * `.meta.json` 同源），未变文件每轮少读一个 `.meta.json`；页面存在性判定由
   * `existsSync` + `stat` 收敛为单次 `stat`（ENOENT 即缺失）。
   *
   * @returns `needsCompile` 是否需要重编译；`pages` 本轮确认到的页面列表
   *          （供调用方回写快照，下轮免读 `.meta.json`）；`dirMtimes` K12 本轮在
   *          逐页 stat **之前**观测到的页面目录 mtime（确认全部新鲜时回写状态）
   */
  private async needsRecompile(
    rawFile: string,
    rawStat: Stats,
    cachedPages?: string[],
    dirCheck?: {
      observe?: (dir: string) => Promise<number | undefined>;
    }
  ): Promise<{
    needsCompile: boolean;
    pages?: string[];
    dirMtimes?: Record<string, number>;
  }> {
    let pages: string[] | undefined =
      cachedPages && cachedPages.length > 0 ? cachedPages : undefined;
    if (!pages) {
      const metaFile = `${rawFile}.meta.json`;
      if (!existsSync(metaFile)) return { needsCompile: true };
      try {
        const meta = JSON.parse(await readFile(metaFile, 'utf-8'));
        const metaPages: unknown = meta.pages;
        if (!Array.isArray(metaPages)) return { needsCompile: true };
        pages = metaPages.filter((p): p is string => typeof p === 'string');
        if (pages.length === 0) return { needsCompile: true };
      } catch (_err) {
        return { needsCompile: true };
      }
    }

    // K12：观测页面目录 mtime —— 必须在逐页 stat **之前**，
    // 这样「观测之后才发生的增删改名」会让下轮比对不等，自动退回逐页复核（保守方向）。
    const observedDirs: Record<string, number> = {};
    if (dirCheck?.observe) {
      for (const dir of uniqueDirsOf(pages)) {
        const mtimeMs = await dirCheck.observe(dir);
        if (mtimeMs !== undefined) observedDirs[dir] = mtimeMs;
      }
    }

    // K10（2026-11-26）：同一文件的页面 stat 并发取（判定语义完全不变，仅改 I/O 顺序）。
    // 真机 3,572 个页面：串行 61–89 ms ⇒ 每文件内并发 22 ms（页面数通常个位数，句柄压力可忽略）。
    const pageMtimes = await Promise.all(
      pages.map(async (pagePath): Promise<number | null> => {
        try {
          return (await stat(pagePath)).mtimeMs;
        } catch (_err) {
          // 页面缺失（或不可访问）⇒ null，调用方据此判「需重编译」
          return null;
        }
      })
    );
    for (const pageMtimeMs of pageMtimes) {
      if (pageMtimeMs === null) return { needsCompile: true, pages };
      if (rawStat.mtimeMs > pageMtimeMs) return { needsCompile: true, pages };
    }
    return {
      needsCompile: false,
      pages,
      ...(Object.keys(observedDirs).length > 0
        ? { dirMtimes: observedDirs }
        : {}),
    };
  }

  /**
   * K12（2026-11-26）：能否跳过本文件的**逐页 stat**（目录 mtime 短路）。
   *
   * 全部满足才短路：
   *  ① raw 的 mtime 与快照一致，且 size 一致（raw 本身没变 —— 否则必须逐页比较新旧）；
   *  ② 快照里有页面列表；
   *  ③ 有上轮的目录 mtime 快照，且本文件**所有**页面所在目录的 mtime 都与之相等。
   *
   * 语义依据：目录 mtime 未变 ⇒ 目录内没有增/删/改名；页面被**原地覆盖**时 mtime 只会
   * 变新（不可能「比 raw 旧」）⇒ 「页面缺失 / 比 raw 旧」都不会在目录 mtime 不变时发生。
   *
   * **已知取舍**：把页面**原地**替换成更旧 mtime 的文件（如从备份逐字节拷回并保留
   * 时间戳）不会被发现，直到 raw 再变或该目录 mtime 变化。真机 3,572 页面的
   * 逐页 stat 约 22 ms/轮，本短路使其降到 5 个目录 stat（约 0.2 ms）。
   */
  private async canSkipPageStats(
    prevState: CompileState['docs'][string],
    rawStat: Stats,
    ctx: {
      observeDirMtime?: (dir: string) => Promise<number | undefined>;
      cachedDirMtimes?: Record<string, number>;
    }
  ): Promise<boolean> {
    const { observeDirMtime, cachedDirMtimes } = ctx;
    if (!observeDirMtime || !cachedDirMtimes) return false;
    const pages = prevState.pages;
    if (!pages || pages.length === 0) return false;
    if (prevState.mtime !== rawStat.mtimeMs) return false;
    if (prevState.size !== undefined && prevState.size !== rawStat.size)
      return false;
    for (const dir of uniqueDirsOf(pages)) {
      const mtimeMs = await observeDirMtime(dir);
      if (mtimeMs === undefined || cachedDirMtimes[dir] !== mtimeMs)
        return false;
    }
    return true;
  }

  /**
   * 获取主摘要页的目标路径（many-to-many 中的"主入口页"）
   */
  private getWikiTargetPath(rawFile: string): string {
    // issue #2487：扩展名大小写不敏感，目标统一小写 .md
    const baseName = rawFile.replace(
      /\.(txt|json|csv|tsv|xml|yaml|yml|pdf|docx|xlsx|xls|md)$/i,
      '.md'
    );
    const fileName = baseName.split(/[\\/]/).pop() || 'untitled.md';
    return join(this.knowledgeRoot, fileName);
  }

  /**
   * 编译单个文件 → 产出多个 wiki 页面（many-to-many）
   *
   * 调用 LLM 生成多页内容（以 PAGE_BREAK 分隔），
   * 每页写入独立文件，并更新 companion .meta.json 记录 pages 列表
   *
   * @returns 生成的所有页面文件路径列表
   */
  private async compileFile(
    rawFile: string,
    model?: string
  ): Promise<string[]> {
    // K1（知识库优化）：文档类（PDF/DOCX/XLSX）经 extractor 抽取文本层后进入 LLM
    // 编译管线；文本类仍 utf-8 直读（extractDocument 对两者统一处理，保持原行为）。
    const extracted = await extractDocument(rawFile);
    if (!extracted) {
      logger.warn('跳过无法抽取的文件', { file: rawFile });
      return [];
    }
    const rawContent = extracted.text;
    const targetPath = this.getWikiTargetPath(rawFile);
    const fileName =
      targetPath.split(/[\\/]/).pop()?.replace(/\.md$/, '') || 'untitled';

    // many-to-many: 调用 LLM 生成多页内容
    const pagesContent = await this.generateManyPages(
      fileName,
      rawContent,
      targetPath,
      model
    );

    // 写入所有页面
    const writtenPages: string[] = [];
    for (const { filePath, content } of pagesContent) {
      const finalContent = await this.injectOriginalFileMeta(
        rawFile,
        content,
        filePath
      );
      await mkdir(dirname(filePath), { recursive: true });
      const pageExisted = existsSync(filePath);
      await writeFileAtomic(filePath, finalContent);
      await writeAuditLog({
        timestamp: Date.now(),
        action: pageExisted ? 'update' : 'create',
        target: {
          title: basename(filePath).replace(/\.md$/i, ''),
          filePath,
          domain: this.currentDomain,
        },
        result: 'success',
        reason: 'knowledge compiler page write',
      });
      writtenPages.push(filePath);
    }

    // 更新 companion .meta.json 记录 pages 列表
    const metaFile = `${rawFile}.meta.json`;
    const meta = { pages: writtenPages, updatedAt: Date.now() };
    await writeFileAtomic(metaFile, JSON.stringify(meta, null, 2));

    // 注册编译后的知识文档到 FileRegistry
    try {
      const registry = FileRegistry.getInstance();
      await registry.initDatabase();
      for (const pagePath of writtenPages) {
        await registry.registerFile({
          originalName: pagePath.split(/[\\/]/).pop() || 'page.md',
          content:
            pagesContent.find((p) => p.filePath === pagePath)?.content || '',
          source: FileSource.AUTO_INGEST,
          sourceId: rawFile.split(/[\\/]/).pop() || 'raw',
          description: `知识编译: ${pagePath.split(/[\\/]/).pop()}`,
          mimeType: 'text/markdown',
          storeZone: 'inbound',
        });
      }
    } catch (_err) {
      // 注册失败不影响编译主流程
    }

    return writtenPages;
  }

  /**
   * 从 companion .meta.json 读取原始文件信息并注入 frontmatter
   *
   * @param rawFile    源文件路径
   * @param wikiContent  待注入的 wiki 内容
   * @param _targetPath  目标文件路径（当前仅用于签名一致，预留扩展用）
   */
  private async injectOriginalFileMeta(
    rawFile: string,
    wikiContent: string,
    _targetPath?: string
  ): Promise<string> {
    const metaFile = `${rawFile}.meta.json`;
    if (!existsSync(metaFile)) return wikiContent;

    try {
      const metaContent = await readFile(metaFile, 'utf-8');
      const meta = JSON.parse(metaContent);

      if (meta.originalFile || meta.originalFormat) {
        const lines = wikiContent.split('\n');
        let fmEnd = -1;
        if (lines[0]?.trim() === '---') {
          fmEnd = lines.indexOf('---', 1);
        }
        if (fmEnd !== -1) {
          const fmLines = lines.slice(1, fmEnd);
          const hasOriginalFile = fmLines.some((l) =>
            l.startsWith('originalFile:')
          );
          const hasOriginalFormat = fmLines.some((l) =>
            l.startsWith('originalFormat:')
          );

          if (!hasOriginalFile && meta.originalFile) {
            fmLines.splice(1, 0, `originalFile: "${meta.originalFile}"`);
          }
          if (!hasOriginalFormat && meta.originalFormat) {
            fmLines.splice(2, 0, `originalFormat: "${meta.originalFormat}"`);
          }

          return ['---', ...fmLines, '---', ...lines.slice(fmEnd + 1)].join(
            '\n'
          );
        }
      }
    } catch (_err) {
      // 元数据文件损坏或缺失，忽略
    }

    return wikiContent;
  }

  /**
   * 多页 LLM 生成（many-to-many）
   *
   * 将一条 raw 源文件发送给 LLM，要求产出多个独立 wiki 页面：
   *   - 第一页为主摘要页（概述/背景/核心概念）
   *   后续页为关联的实体/概念/术语页面
   *
   * 每页以 PAGE_BREAK (`---page-break---`) 分隔，
   * 每页包含独立 frontmatter（id, title, kind, tags, summary）
   * 以及 Markdown 正文。
   *
   * @param title    主摘要页标题
   * @param rawContent  源文件原始内容
   * @param targetPath  主摘要页的目标路径（用于计算关联页路径）
   * @returns  {filePath, content}[]  要写入的页面列表
   */
  private async generateManyPages(
    title: string,
    rawContent: string,
    targetPath: string,
    model?: string
  ): Promise<Array<{ filePath: string; content: string }>> {
    const compilerConfig = (await KnowledgeConfig.load()).compiler;
    const minRaw = Math.floor(Number(compilerConfig.minPagesPerFile));
    const maxRaw = Math.floor(Number(compilerConfig.maxPagesPerFile));
    const minPages = Number.isFinite(minRaw) && minRaw >= 1 ? minRaw : 2;
    const maxPages =
      Number.isFinite(maxRaw) && maxRaw >= minPages
        ? maxRaw
        : Math.max(8, minPages);
    const systemPrompt = `你是一个知识库编译助手。采用 "many-to-many" 编译范型：
一条源文件应产出多个独立 wiki 页面（摘要页 + 相关概念页）。

要求：
1. 第一页为 **主摘要页**：概述源文件的核心内容，包含背景/关键信息/结论
2. 后续页为 **关联实体/概念页**：提取源文件中的重要术语、概念、人物、技术等，各生成独立页面
3. 每页有独立的意义 — 不要把一句话拆成一页

输出格式：
- 每页之间用 "${PAGE_BREAK}" 分隔（独占一行）
- 每页以标准 YAML frontmatter（\`---\` 包裹）开头
- frontmatter 必须包含: id（英文连字符格式, 如 "knowledge-base"）, title, kind（"summary" | "concept" | "entity"）, tags, summary

示例：
---
id: ${title.toLowerCase().replace(/\\s+/g, '-')}
title: ${title}
kind: summary
tags: []
summary: 源文件的核心摘要
---

## 概述

...

## 正文

...

## 相关概念

- [[related-concept]]

${PAGE_BREAK}
---
id: related-concept
title: 相关概念
kind: concept
tags: []
summary: 概念简介
---

## 定义

...

## 详情

...

---
注意：
- 所有页面使用 [[]] Wiki 链接互相引用
- 如果已有相关概念页面存在，在末尾添加 "## 更新记录" 备注变更
- 输出必须包含至少 ${minPages} 页，最多 ${maxPages} 页`;

    const messages: AIMessage[] = [
      {
        role: AIMessageRole.SYSTEM,
        content: systemPrompt,
        timestamp: Date.now(),
      },
      {
        role: AIMessageRole.USER,
        content: rawContent.slice(0, 16000),
        timestamp: Date.now(),
      },
    ];

    const startTime = performance.now();
    let rawOutput = '';
    // P0 长文截断修复（2026-09-07，源自 K1 e2e 验收）：原 generate 未传 max_tokens，
    // transport 缺省 4096 静默截断多页产物（曾以 4095 tokens 只写出 frontmatter 空页）。
    // 预算取自 DB 模型 max_output_tokens（数出同源）。
    // 重试触发条件有两类：
    //   1) finish_reason === 'max_tokens' —— 显式触顶截断；
    //   2) content 为空 —— 推理模型（thinking）的 completion_tokens 含推理开销，
    //      8192 预算可被推理耗尽返回空正文（实测 deepseek-v4-flash 4095/4095 空输出，
    //      翻倍到 16384 后同模型可产出 6445 token 正文），此时 finish_reason 不报
    //      max_tokens，需按"输出异常为空"加倍重试。
    // 重试耗尽仍异常 → 抛错跳过，绝不落盘残缺页。
    let retryState = getKnowledgeRuntime().createMaxOutputRetryState(
      await this.resolveCompileMaxTokens(model)
    );
    let truncated = false;
    try {
      for (;;) {
        const response = await callKnowledgeLlm(
          this.aiService,
          messages,
          model,
          { max_tokens: retryState.currentMaxTokens },
          'knowledge:compile'
        );
        rawOutput = response.content.trim();

        // 记录 LLM 调用性能（每次真实调用均记录）
        const latency = performance.now() - startTime;
        const tokens = response.usage ?? {
          prompt_tokens: 0,
          completion_tokens: 0,
        };
        getKnowledgeRuntime().recordLlmRequest({
          model: model ?? 'knowledge-compiler',
          inputTokens: tokens.prompt_tokens ?? 0,
          outputTokens: tokens.completion_tokens ?? 0,
          latency,
          success: true,
          cost: 0, // CostMonitor 通过 recordCost 单独计算
        });

        // 正文为空：推理模型可能把输出预算全耗在 thinking 上，等同截断，需重试
        const emptyOutput = rawOutput.length === 0;
        if (response.finish_reason !== 'max_tokens' && !emptyOutput) break;

        const next = getKnowledgeRuntime().advanceMaxOutputRetry(
          'max_tokens',
          retryState
        );
        if (!next.shouldRetry) {
          truncated = true;
          logger.warn('知识编译输出异常，重试耗尽仍无法获得正文', {
            file: targetPath,
            emptyOutput,
            finishReason: response.finish_reason ?? 'unknown',
            outputTokens: tokens.completion_tokens ?? 0,
            maxTokens: retryState.currentMaxTokens,
          });
          break;
        }
        logger.warn(
          emptyOutput
            ? '知识编译输出为空（疑似推理模型预算被 thinking 耗尽），翻倍后重试'
            : '知识编译输出被 max_tokens 截断，加倍后重试',
          {
            file: targetPath,
            outputTokens: tokens.completion_tokens ?? 0,
            nextMaxTokens: next.currentMaxTokens,
            retryCount: next.retryCount,
          }
        );
        retryState = next;
      }
    } catch (err) {
      getKnowledgeRuntime().recordLlmRequest({
        model: model ?? 'knowledge-compiler',
        inputTokens: 0,
        outputTokens: 0,
        latency: performance.now() - startTime,
        success: false,
        error: (err as Error).message,
        cost: 0,
      });
      throw err;
    }

    if (truncated) {
      // 失败即报错：不写残缺页（曾把 frontmatter 空页当成功产物落盘）；
      // needsRecompile 仍为 true，下次调度自动重试，避免"部分编译"假象长期固化。
      throw new Error(
        `知识编译输出异常（已自动加倍重试 ${retryState.retryCount} 次，仍无法获得完整正文）。` +
          '若目标模型为推理型（thinking 计入输出 token），可在「模型管理 → 该模型」' +
          '调大最大输出 tokens，或为 knowledge_compile 任务改配非推理模型后重试。'
      );
    }

    // 按 PAGE_BREAK 分隔为多个页面
    const blocks = rawOutput
      .split(new RegExp(`\\n${PAGE_BREAK}\\n`))
      .map((b) => b.trim())
      .filter(Boolean);

    if (blocks.length === 0) {
      // 保底：LLM 未产出多页，按单页处理
      let content = rawOutput;
      if (!content.startsWith('---')) {
        content = `---\ntitle: ${title}\ntags: []\nkind: summary\ncategory: 知识库\nsummary: 由原始文件编译\n---\n\n${content}`;
      }
      return [{ filePath: targetPath, content }];
    }

    // 解析每页的 frontmatter 提取 id 用于生成文件名
    const pages: Array<{ filePath: string; content: string }> = [];
    const mainDir = dirname(targetPath);

    for (const block of blocks) {
      const id = this.extractFrontmatterField(block, 'id');
      const kind = this.extractFrontmatterField(block, 'kind');

      // 确定文件名：主摘要页复用 targetPath，概念页用安全的 kind/id 路径
      let pagePath: string;
      if (pages.length === 0) {
        // 第一页写为主摘要页
        pagePath = targetPath;
      } else {
        pagePath = resolveGeneratedPagePath(mainDir, kind, id, pages.length);
      }

      pages.push({ filePath: pagePath, content: block });
    }

    return pages;
  }

  /**
   * 编译输出 token 预算（P0 长文截断修复）
   * 模型输出上限是模型属性 → 以 DB model_registry.max_output_tokens 为唯一事实源
   * （model-usage 规则：禁止按模型名硬编码属性表）；单实例内缓存避免逐文件查 DB。
   */
  private async resolveCompileMaxTokens(model?: string): Promise<number> {
    const cacheKey = model || '';
    const cached = this.maxTokensCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let budget = COMPILE_DEFAULT_MAX_TOKENS;
    if (model) {
      try {
        const maxOutputTokens =
          await getKnowledgeRuntime().getMaxOutputTokens(model);
        // issue #2535：仅接受正有限数，0/负数/NaN 视为脏值回退默认预算
        if (
          typeof maxOutputTokens === 'number' &&
          Number.isFinite(maxOutputTokens) &&
          maxOutputTokens > 0
        ) {
          budget = maxOutputTokens;
        }
      } catch (err) {
        logger.warn('读取模型 maxOutputTokens 失败，使用编译默认预算', {
          model,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    budget = Math.min(budget, COMPILE_MAX_TOKENS_LIMIT);
    this.maxTokensCache.set(cacheKey, budget);
    return budget;
  }

  /**
   * 从 frontmatter 块中提取指定字段值
   */
  private extractFrontmatterField(block: string, field: string): string | null {
    // issue #2526：统一 CRLF/CR 后再解析，避免 Windows 换行丢失 id/kind
    const normalized = block.replace(/\r\n?/g, '\n');
    const match = normalized.match(/^---\n([\s\S]*?)\n---/);
    if (!match) return null;
    const fm = match[1];
    const lineMatch = fm.match(new RegExp(`^${field}:\\s*(.+)`, 'm'));
    return lineMatch ? lineMatch[1].trim().replace(/^"(.*)"$/, '$1') : null;
  }

  /**
   * 清理已删除 raw 文件的编译产物
   * 对比当前 raw 文件集合与编译状态快照，删除孤儿 .meta.json 和对应的编译页面
   */
  private async cleanupDeletedRawFiles(
    currentRawFiles: Set<string>,
    compileState: CompileState | null
  ): Promise<number> {
    if (!compileState || Object.keys(compileState.docs).length === 0) return 0;

    const { unlink } = await import('fs/promises');
    const { existsSync } = await import('fs');
    let cleaned = 0;

    const rawRoot = resolve(this.rawDir);
    for (const [rawFilePath] of Object.entries(compileState.docs)) {
      const resolvedRaw = resolve(rawFilePath);
      if (resolvedRaw === rawRoot || !isPathWithin(rawRoot, resolvedRaw)) {
        logger.warn('清理时忽略越界 raw 路径', { rawFile: rawFilePath });
        continue;
      }
      // raw 文件已不存在 → 清理编译产物
      if (currentRawFiles.has(rawFilePath)) continue;
      if (existsSync(rawFilePath)) continue;
      const metaFile = `${rawFilePath}.meta.json`;
      try {
        if (existsSync(metaFile)) {
          const metaContent = await readFile(metaFile, 'utf-8');
          const meta = JSON.parse(metaContent);
          const rawPages: unknown = meta.pages;
          const pages = Array.isArray(rawPages)
            ? rawPages.filter((p): p is string => typeof p === 'string')
            : [];
          const root = resolve(this.knowledgeRoot);
          let pagesRemoved = 0;
          for (const pagePath of pages) {
            const resolved = resolve(pagePath);
            if (resolved === root || !isPathWithin(root, resolved)) {
              logger.warn('清理时忽略越界页面路径', {
                rawFile: rawFilePath,
                pagePath,
              });
              continue;
            }
            // issue #2501：页面级血缘（page→record/rule/node）的 doc 是编译页路径，
            // 删除页面前一并清理，避免残留陈旧 lineage。
            if (this.lineage) {
              await this.lineage.purgeByDoc(pagePath);
              if (resolved !== pagePath) {
                await this.lineage.purgeByDoc(resolved);
              }
            }
            const pageStat = await stat(resolved).catch(() => null);
            if (!pageStat?.isFile()) continue;
            await unlink(resolved);
            pagesRemoved += 1;
          }
          await unlink(metaFile);
          cleaned += pagesRemoved + 1; // pages + meta file
          logger.info('已清理删除文件的编译产物', {
            rawFile: rawFilePath,
            pagesRemoved,
          });
        }
      } catch (metaErr) {
        logger.warn('清理损坏的 raw 元数据失败，继续清理关联产物', {
          rawFile: rawFilePath,
          error: metaErr instanceof Error ? metaErr.message : String(metaErr),
        });
        if (existsSync(metaFile)) {
          await unlink(metaFile).catch(() => {});
          cleaned += 1;
        }
      }
      const sidecar = `${rawFilePath}.locators.json`;
      if (existsSync(sidecar)) {
        await unlink(sidecar).catch(() => {});
        cleaned += 1;
      }
      try {
        const { deleteSourceChunksForRaw } =
          await import('./source/SourceChunkStore');
        const removedChunks = await deleteSourceChunksForRaw(rawFilePath);
        if (removedChunks > 0) {
          logger.info('已清理删除文件的原文块', {
            rawFile: rawFilePath,
            chunksRemoved: removedChunks,
          });
        }
        if (this.lineage) {
          await this.lineage.purgeByDoc(rawFilePath);
        }
      } catch (artifactErr) {
        logger.warn('清理删除文件的原文块/血缘失败', {
          rawFile: rawFilePath,
          error:
            artifactErr instanceof Error
              ? artifactErr.message
              : String(artifactErr),
        });
      }
    }
    return cleaned;
  }
}

/**
 * C4（2026-11-10）：lint 棘轮快照（只读）。
 *
 * `/v1/knowledge/health` 需要暴露「当前 lint 错误数 vs 棘轮基线」，让面板能看出
 * lint 债务是否只减不增。基线存在编译状态文件里、只由编译流程推进（本函数**不写**
 * 状态、不改基线）。
 *
 * ⚠️ 必须用**与编译后 lint 同一个** `WikiLinter`（`defaultRules`）复跑：基线记的是
 * WikiLinter 的 `summary.error`，而健康巡检主指标走 `KnowledgeLinter`（另一套规则
 * 与扫描范围），两者计数不可互相比较。
 */
export async function readLintRatchetSnapshot(): Promise<LintRatchetSnapshot> {
  const state = await readCompileState();
  const report = await new WikiLinter(defaultRules).run(resolveKnowledgeDir());
  return buildLintRatchetSnapshot(
    report.summary.error,
    report.summary.warning,
    state?.lintErrorBaseline
  );
}

/**
 * 本次编译应使用的 schema 目录：域内**有** entities/edges ⇒ 用域 `.schema`，否则退回全局。
 *
 * PR #14 补全（2026-11-19）：`SchemaLoader` 的构造注释写着"指定域后优先读域 schema，fallback 到全局"，
 * 但实现并不 fallback（只是换目录）⇒ 域里没放 schema 时会把**全局本体约束**一起丢掉（静默降级为自由提取）。
 * 在编译入口显式补齐该语义。
 */
export function resolveSchemaDirForDomain(domain?: string): string {
  const globalDir = new SchemaLoader().getSchemaDir();
  if (!domain) return globalDir;
  const domainDir = new SchemaLoader(undefined, domain).getSchemaDir();
  const has = (dir: string): boolean =>
    existsSync(join(dir, 'entities.yaml')) ||
    existsSync(join(dir, 'edges.yaml'));
  return has(domainDir) ? domainDir : globalDir;
}

/**
 * 一键执行知识编译
 *
 * K2（本体驱动）装配：
 * - 图谱 schema 为 opt-in：仅当用户显式放置 .schema/entities.yaml 或 edges.yaml
 *   时加载白名单约束（GraphExtractor schema-aware），否则保持自由提取（防回归）。
 * - 字段级记录：编译产出页面后，若 .schema/records.yaml 存在则按 schema 抽取
 *   结构化记录落 knowledge_records 表（RecordStore upsert）。
 */
export async function runKnowledgeCompile(
  aiService: AIService,
  options?: CompileOptions
): Promise<CompileResult> {
  const graph = new KnowledgeGraph();
  await graph.init();

  const schemaDir = resolveSchemaDirForDomain(options?.domain);
  // 同一个 loader 供图谱 schema / 记录 schema / 规则 schema 复用（目录已按域解析好）
  const schemaLoader = new SchemaLoader(schemaDir, options?.domain);
  const hasGraphSchema =
    existsSync(join(schemaDir, 'entities.yaml')) ||
    existsSync(join(schemaDir, 'edges.yaml'));
  const graphSchemas = hasGraphSchema
    ? await schemaLoader.loadAll()
    : undefined;

  // K5 血缘：编译页与 record/rule 产物共用一条 LineageStore
  const lineage = new LineageStore();
  await lineage.init();

  const graphExtractor = new GraphExtractor(aiService, graph, graphSchemas);
  const compiler = new KnowledgeCompiler(aiService, graphExtractor, {
    lineage,
  });
  const result = await compiler.compile(options);
  const compiledPages = result.compiledFiles ?? [];
  const compileVersion = result.version ?? 1;
  const compileDomain = options?.domain || 'knowledge';

  try {
    // K2 字段级记录：仅本次有新编译页面且声明了 records.yaml 时执行
    if (result.pagesCreated > 0) {
      try {
        const recordSchemas = await schemaLoader.loadRecords();
        if (recordSchemas.size > 0 && compiledPages.length > 0) {
          const store = new RecordStore();
          try {
            await extractRecordsFromCompiledPages(
              aiService,
              recordSchemas,
              compiledPages,
              store,
              compileDomain
            );
            // K5.2 血缘：page → 各 record 行（doc 取编译页，其再经 page 血缘指向源 raw）
            for (const page of compiledPages) {
              const rows = await store.listBySourceFile(page);
              if (rows.length === 0) continue;
              await lineage.addLinks(
                page,
                rows.map((r) => ({ artifactType: 'record', artifactId: r.id })),
                compileVersion,
                compileDomain
              );
            }
          } finally {
            await store.close();
          }
        }
      } catch (err) {
        await handleError(err, {
          module: 'knowledge:compiler',
          action: 'record_extract',
        });
      }
    }

    // K3 规则类知识抽取：仅本次有新编译页面且声明了 rules.yaml 时执行
    if (result.pagesCreated > 0) {
      try {
        const ruleSchemas = await schemaLoader.loadRules();
        if (ruleSchemas.size > 0 && compiledPages.length > 0) {
          const ruleStore = new RuleStore();
          try {
            await extractRulesFromCompiledPages(
              aiService,
              ruleSchemas,
              compiledPages,
              ruleStore,
              compileDomain
            );
            // K5.2 血缘：page → 各 rule 行
            for (const page of compiledPages) {
              const rows = await ruleStore.listBySourceFile(page);
              if (rows.length === 0) continue;
              await lineage.addLinks(
                page,
                rows.map((r) => ({ artifactType: 'rule', artifactId: r.id })),
                compileVersion,
                compileDomain
              );
            }
            // R3：跨批全表 conflictOf 扫描（对全部已落库规则做配对 lint，warning 不阻断）
            try {
              const allRules = await ruleStore.listAll();
              const crossWarnings = detectRuleConflicts(
                allRules.map((r) => ({
                  id: r.id,
                  statement: r.statement,
                  conflictOf: r.conflictOf,
                }))
              );
              if (crossWarnings.length > 0) {
                logger.warning('规则跨批冲突校验发现警告', {
                  total: allRules.length,
                  warnings: crossWarnings.slice(0, 20),
                });
              } else {
                logger.info('规则跨批冲突校验通过', { total: allRules.length });
              }
            } catch (scanErr) {
              logger.warning('规则跨批冲突扫描失败', {
                error: String(scanErr),
              });
            }
          } finally {
            await ruleStore.close();
          }
        }
      } catch (err) {
        await handleError(err, {
          module: 'knowledge:compiler',
          action: 'rule_extract',
        });
      }
    }

    // R4 原文分块页码索引：对本次实际产出页面的文档类 raw（PDF/XLSX 等）
    // 刷新原文块（locators → page/section/tableId），供检索命中返回 doc.pdf#p.N 引用。
    // 仅处理会产生 locators 的扩展名（DOCX 无定位，跳过避免空跑解析）。
    if ((result.compiledRaws?.length ?? 0) > 0) {
      try {
        const { refreshSourceChunksForRaw } =
          await import('./source/SourceChunkStore');
        const locatorExts = new Set(['.pdf', '.xlsx', '.xls']);
        const raws = [...new Set(result.compiledRaws)];
        let docsWithChunks = 0;
        for (const raw of raws) {
          const dot = raw.lastIndexOf('.');
          const ext = dot >= 0 ? raw.slice(dot).toLowerCase() : '';
          if (!locatorExts.has(ext)) continue;
          const n = await refreshSourceChunksForRaw(raw);
          if (n > 0) docsWithChunks++;
        }
        logger.info('R4 原文分块刷新完成', {
          compiledRaws: raws.length,
          docsWithChunks,
        });
      } catch (err) {
        await handleError(err, {
          module: 'knowledge:compiler',
          action: 'source_chunk_refresh',
        });
      }
    }
  } finally {
    await lineage.close();
  }

  return result;
}
