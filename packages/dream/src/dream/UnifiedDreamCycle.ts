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
/**
 * UnifiedDreamCycle — 统一五阶段梦境管线
 *
 * 阶段 0: Gather — 收集对话、知识库、记忆、SOUL/USER 当前状态
 * 阶段 1: Analyze — LLM 分析提取关键信息、检测人格/偏好变化
 * 阶段 2: Generate — 生成新记忆、知识更新、SOUL/USER 补丁
 * 阶段 3: Write — 批量写入记忆、知识库、SOUL.md/USER.md
 * 阶段 4: Index — 刷新索引、发布事件、通知 Buddy
 */

import type {
  DreamCycleRecord,
  DreamCycleStatus,
  DreamTriggerSource,
} from './types.js';
import { mirrorCycleToDb } from './DreamCycleDb.js';
import { SessionContentGatherer } from './gather/SessionContentGatherer.js';
import { KnowledgeScanner } from './gather/KnowledgeScanner.js';
import { PersonalityReflector } from './reflect/PersonalityReflector.js';
import { DreamPersistence } from './DreamPersistence.js';
import {
  abortAutoDream,
  computeDreamXp,
  executeAutoDream,
  runKnowledgeRain,
} from '@openliri/infra/chronos';
import {
  resolveDataSubDir,
  resolveSoulPath,
  resolveUserProfilePath,
  resolvePyappHome,
} from '@openliri/infra/environment';
import { globalEventBus, SystemEvents } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { broadcastEvent } from '@openliri/infra/utils/eventBroadcast';
import { DreamTransaction, fileTx, TxOperation } from './DreamTransaction.js';
// P1-1（2026-12-03）：梦境周期落 loop_runs（结论映射单点，见 dreamLoopReport）
import { recordDreamCycleRun } from './dreamLoopReport.js';
// P1-2（2026-12-03）：失败分类与 cron / selfWake 同口径（仅分类，不重跑整周期）
import {
  classifyFailure,
  type FailureClass,
} from '@openliri/infra/system/retry';
// 2026-12-03：阶段级可重入重试（只重跑失败阶段；写阶段失败由事务回滚保证幂等）
import {
  isPermanentDreamWriteFailure,
  runStageWithRetry,
  type StageRetryResult,
} from './stageRetry.js';
// 2026-12-03：跨进程续跑（Generate 后落最小续跑档；下一周期直接跳到 Write）
import {
  clearDreamResumeState,
  loadDreamResumeState,
  saveDreamResumeState,
  type DreamResumeState,
} from './dreamResume.js';
import { join } from 'path';
import { mkdir, writeFile, unlink } from 'fs/promises';
import { randomUUID } from 'node:crypto';
import {
  isLoopShadowObserve,
  recordLoopShadow,
} from '@openliri/infra/system/loopShadow';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';

const logger = getLogger('dream:unifiedDreamCycle');

/**
 * P1-2：失败周期的统一分类（与 cron / selfWake 同口径）。
 *
 * 只做分类，不重跑整周期 —— 五阶段可能已部分写入，整轮重试有重复写风险。
 */
function failureMetadata(
  status: DreamCycleRecord['status'],
  errors: readonly string[]
): { failureClass?: string } {
  if (status === 'completed' || errors.length === 0) return {};
  return { failureClass: classifyFailure(errors[0]) };
}

export type DreamAutoDreamEvent = 'completed' | 'skipped' | 'failed';

export interface ResolvedDreamCompletion {
  /** 最终周期状态：门槛跳过且无其他失败时由 completed 收敛为 skipped */
  status: DreamCycleRecord['status'];
  /** 本轮 AutoDream 是否被门槛/节流/锁跳过 */
  skippedByGate: boolean;
  /** AutoDream 未真正执行时，周期收尾需补发的伙伴事件；执行过则为 null */
  autoDreamEvent: DreamAutoDreamEvent | null;
}

/**
 * 统一周期收尾口径（GitHub #91）：
 * - 未尝试（analyze 返回 false）⇒ 门槛跳过，补发 DREAM_SKIPPED，不算完成/不加经验；
 * - 尝试过但失败（analyze.ok=false）⇒ DREAM_FAILED；
 * - 真正执行过 ⇒ 不补发周期级事件（AutoDream 已自行发出）。
 */
export function resolveDreamCompletion(input: {
  status: DreamCycleRecord['status'];
  autoDreamRan: boolean;
  autoDreamAttempted: boolean;
}): ResolvedDreamCompletion {
  const { autoDreamRan, autoDreamAttempted } = input;
  const skippedByGate = !autoDreamRan && !autoDreamAttempted;
  const status =
    skippedByGate && input.status === 'completed' ? 'skipped' : input.status;

  let autoDreamEvent: DreamAutoDreamEvent | null = null;
  if (!autoDreamRan) {
    const failed =
      autoDreamAttempted || status === 'failed' || status === 'partial';
    if (failed) autoDreamEvent = 'failed';
    else if (status === 'skipped') autoDreamEvent = 'skipped';
    else autoDreamEvent = 'completed';
  }

  return { status, skippedByGate, autoDreamEvent };
}

/** 写阶段的单次尝试统计（重试时每次重置，成功后合并进周期统计） */
interface DreamWriteAttemptStats {
  soulUpdated: boolean;
  userProfileUpdated: boolean;
  soulConflicts: number;
  userConflicts: number;
  insights: string[];
  errors: string[];
}

/** 阶段级重试的可注入参数（测试用；生产用默认值） */
export interface DreamStageRetryDeps {
  maxAttempts?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 周期超时（`DREAM_TIMEOUT`）**不重试**：它本身就是 120s 的硬边界，
 * 重试会成倍拉长后台整合耗时（3 次 ≈ 6 分钟），与"周期有界"的设计相悖。
 */
function isDreamCycleTimeout(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === 'DREAM_TIMEOUT';
}

/** 首次运行回溯天数 */
const INITIAL_BACKTRACK_DAYS = 7;
/** #2608：默认梦境周期超时 10 分钟，可通过 DREAM_CYCLE_TIMEOUT_MS 覆盖 */
const _DEFAULT_CYCLE_TIMEOUT_MS = 600_000;
function resolveDreamCycleTimeoutMs(): number {
  const raw = readUtilEnv('DREAM_CYCLE_TIMEOUT_MS');
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return _DEFAULT_CYCLE_TIMEOUT_MS;
}
/** 连续失败告警阈值 */
const _CONSECUTIVE_FAILURE_ALERT_THRESHOLD = 3;

export class UnifiedDreamCycle {
  private gatherer: SessionContentGatherer;
  private scanner: KnowledgeScanner;
  private reflector: PersonalityReflector;
  private persistence: DreamPersistence;
  private cycleLock: Promise<DreamCycleRecord> | null = null;
  private readonly stageRetry: DreamStageRetryDeps;

  constructor(
    persistence: DreamPersistence,
    stageRetry: DreamStageRetryDeps = {}
  ) {
    this.gatherer = new SessionContentGatherer();
    this.scanner = new KnowledgeScanner();
    this.reflector = new PersonalityReflector();
    this.persistence = persistence;
    this.stageRetry = stageRetry;
  }

  /**
   * 阶段级重试（2026-12-03）：失败分类 / 退避复用 `infra/system/retry`，
   * 但周期内退避**封顶**（默认 5s），避免单个阶段吃满整轮 120s 预算。
   *
   * 返回结果而非抛错：调用方据 `attempts` 落台账，并决定周期状态。
   */
  private runStage<T>(
    stage: string,
    executor: (attempt: number) => Promise<T>,
    shouldRetry?: (
      error: unknown,
      failureClass: FailureClass,
      attempt: number
    ) => boolean,
    attemptsOut?: Record<string, number>
  ): Promise<StageRetryResult<T>> {
    // 2026-12-09：Dream 管线此前无任何 span ⇒ 后台整合耗时/失败不可观测。阶段级 span 覆盖重试。
    const otel = getOTelTracing();
    const stageSpan = otel.startSpanSafe('dream.stage', {
      'dream.stage': stage,
    });
    const finish = (result: StageRetryResult<T>): StageRetryResult<T> => {
      stageSpan?.setAttribute('dream.attempts', result.attempts);
      if (result.ok) {
        otel.endSpanSafe(stageSpan, SpanStatusCode.OK);
      } else {
        otel.endSpanSafe(
          stageSpan,
          SpanStatusCode.ERROR,
          String(result.error).slice(0, 200)
        );
      }
      return result;
    };

    return runStageWithRetry<T>({
      stage,
      executor,
      shouldRetry,
      ...this.stageRetry,
      onFailure: (info) => {
        logger.warn('梦境阶段失败', {
          stage: info.stage,
          attempt: info.attempt,
          failureClass: info.failureClass,
          delayMs: info.delayMs,
          error: String(info.error),
        });
      },
    }).then(
      (result) => {
        if (attemptsOut && result.attempts > 1) {
          attemptsOut[stage] = result.attempts;
        }
        return finish(result);
      },
      (error: unknown) => {
        otel.endSpanSafe(
          stageSpan,
          SpanStatusCode.ERROR,
          String(error).slice(0, 200)
        );
        throw error;
      }
    );
  }

  /** 执行完整梦境周期 */
  async execute(source: DreamTriggerSource): Promise<DreamCycleRecord> {
    if (this.cycleLock) {
      throw new Error('DREAM_CYCLE_BUSY');
    }

    // P3-3：自动触发（非 manual）在影子模式下只记录不执行
    if (source !== 'manual' && isLoopShadowObserve()) {
      return this.recordShadowedCycle(source);
    }

    // 2026-12-03：若上一周期在 Write/Index 前中断，直接续跑到写阶段
    // （读取即删除；过期/损坏由 dreamResume 内部丢弃）
    const resume = await loadDreamResumeState();
    this.cycleLock = this._doExecute(source, resume);
    try {
      return await this.cycleLock;
    } finally {
      this.cycleLock = null;
    }
  }

  /** 查询是否正在执行 */
  get isRunning(): boolean {
    return this.cycleLock !== null;
  }

  /**
   * P3-3：影子模式下的"本应执行"记录（返回 `skipped` 周期，不跑任何阶段）。
   *
   * 仍写 `loop_runs`（`skipped ⇒ loop_blocked`），保持循环台账口径一致。
   */
  private async recordShadowedCycle(
    source: DreamTriggerSource
  ): Promise<DreamCycleRecord> {
    const now = Date.now();
    const cycleId = `shadow-${randomUUID()}`;
    await recordLoopShadow({
      at: now,
      loopType: 'dream',
      loopKey: cycleId,
      triggerKind: 'system',
      detail: { source },
    });
    recordDreamCycleRun({
      cycleId,
      source,
      status: 'skipped',
      startedAt: now,
      endedAt: now,
      sessionsProcessed: 0,
      insights: 0,
      errors: 0,
    });
    return {
      cycleId,
      startedAt: now,
      completedAt: now,
      triggerSource: source,
      status: 'skipped',
      snapshotTime: now,
      sessionsScanned: 0,
      sessionsProcessed: 0,
      knowledgeFilesProcessed: 0,
      memoriesCreated: 0,
      memoriesRefined: 0,
      knowledgeFilesUpdated: 0,
      soulUpdated: false,
      userProfileUpdated: false,
      processedSessionIds: [],
      processedKnowledgeFiles: [],
      memoryCount: 0,
      insights: [],
      errors: [],
    };
  }

  /**
   * 执行 AutoDream 并施加周期超时（2026-11-25 第 3 批）。
   *
   * 原实现：`_CYCLE_TIMEOUT_MS` 声明后从未使用 ⇒ 整合卡死时周期无限挂起，且
   * `abortAutoDream()` 因控制器从未创建而恒空转。现超时即真正中止本轮整合并抛错，
   * 由调用方按 partial 记录（`errors` 里保留超时原因）。
   */
  private async runAutoDream(source: DreamTriggerSource): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = resolveDreamCycleTimeoutMs();
    try {
      return await Promise.race([
        executeAutoDream({ force: source === 'manual' }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abortAutoDream();
            reject(
              new AppError(
                `梦境整合超时（${timeoutMs}ms），已中止本轮整合`,
                ErrorCategory.EXECUTION,
                ErrorSeverity.MEDIUM,
                'DREAM_TIMEOUT'
              )
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ──── 内部实现 ────

  private async _doExecute(
    source: DreamTriggerSource,
    resume?: DreamResumeState
  ): Promise<DreamCycleRecord> {
    const cycleId = `dream_${Date.now()}`;
    // 2026-12-09：周期级 span（覆盖 Gather→Index 全程；阶段 span 见 runStage）
    const cycleSpan = getOTelTracing().startSpanSafe('dream.cycle', {
      'dream.cycle_id': cycleId,
      'dream.source': source,
      'dream.resumed': Boolean(resume),
    });
    // 续跑：沿用原快照锚点与已产生统计；`startedAt` 记本次续跑起点
    const snapshotTime = resume?.snapshotTime ?? Date.now();
    const startedAt = Date.now();
    const errors: string[] = [];
    const insights: string[] = [...(resume?.insights ?? [])];

    let status: DreamCycleStatus = 'completed';

    // 统计（续跑时沿用已完成的 Gather/Analyze 读数）
    let sessionsScanned = resume?.sessionsScanned ?? 0;
    let sessionsProcessed = resume?.sessionsProcessed ?? 0;
    let knowledgeFilesProcessed = resume?.knowledgeFilesProcessed ?? 0;
    let memoriesCreated = resume?.memoriesCreated ?? 0;
    let memoriesRefined = resume?.memoriesRefined ?? 0;
    let knowledgeFilesUpdated = resume?.knowledgeFilesUpdated ?? 0;
    let soulUpdated = resume?.soulUpdated ?? false;
    let userProfileUpdated = resume?.userProfileUpdated ?? false;
    let soulConflicts = resume?.soulConflicts ?? 0;
    let userConflicts = resume?.userConflicts ?? 0;
    let coldArchived = 0;
    const processedSessionIds: string[] = [
      ...(resume?.processedSessionIds ?? []),
    ];
    const processedKnowledgeFiles: string[] = [
      ...(resume?.processedKnowledgeFiles ?? []),
    ];
    /**
     * AutoDream 是否真正执行过（false = 被门槛/节流/锁跳过）。
     * 跳过时本周期不会再收到 `DREAM_*`，需在**周期收尾**按最终状态补发一条，
     * 否则伙伴日志/统计与梦境周期不一致（方案 B）。
     *
     * 续跑时 AutoDream 已在上一周期执行并自行发过事件 ⇒ 置 true，避免重复补发。
     */
    let autoDreamRan = Boolean(resume);
    /**
     * 是否**尝试执行**过 AutoDream（区别于"被门槛跳过"）。
     * true + `autoDreamRan=false` ⇒ 执行抛错/超时（不是跳过）⇒ 补发失败事件。
     */
    let autoDreamAttempted = Boolean(resume);

    // ──── 检查点 ────
    const checkpointDir = join(resolveDataSubDir('dream'), 'checkpoints');
    const checkpointPath = join(checkpointDir, `checkpoint_${cycleId}.json`);
    let _checkpointPhase:
      | 'gathered'
      | 'analyzed'
      | 'generated'
      | 'written_all' = 'gathered';

    /** 阶段级重试台账：仅记录发生过重试（尝试次数 > 1）的阶段 */
    const stageAttempts: Record<string, number> = {};
    /** 已完成阶段（幂等标记；续跑时沿用上一周期已完成的阶段） */
    const completedStages: string[] = [...(resume?.completedStages ?? [])];

    // 跨阶段产物（gather 产出供 analyze/generate/write 使用）。
    // 阶段重试时会重置为本次尝试的值，避免上一次失败尝试的残留；
    // 续跑时直接用续跑档中的最小输入，跳过 Gather/Analyze/Generate。
    let sessionContents: string[] = [];
    let soulContent = resume?.soulContent ?? '';
    let userContent = resume?.userContent ?? '';
    let knowledgeFiles: Array<{ fileName: string }> =
      resume?.knowledgeFiles ?? [];
    let personalityAnalysis = resume?.personalityAnalysis ?? '{}';
    const pendingDir = join(resolveDataSubDir('dream'), 'pending_sessions');

    try {
      // 2026-12-03：续跑直接跳到 Write；Gather/Analyze/Generate 已在上一周期完成
      if (!resume) {
        // ── 阶段 0: Gather ──
        try {
          broadcastEvent('dream:phase:changed', {
            cycleId,
            phase: 'gather',
            progress: 0.1,
          });
        } catch {
          /* SSE 不可用 */
          void handleError(new Error(''), {
            module: 'dream:cycle',
            action: 'broadcastPhaseChanged',
          });
        }

        // 阶段 0：Gather（只读 ⇒ 阶段整体重试安全；每次尝试先复位阶段产物）
        const gather = await this.runStage(
          'gather',
          async () => {
            sessionContents = [];
            processedSessionIds.length = 0;
            processedKnowledgeFiles.length = 0;
            sessionsScanned = 0;
            sessionsProcessed = 0;
            knowledgeFilesProcessed = 0;
            const attemptInsights: string[] = [];

            await this.writeCheckpoint(checkpointPath, {
              cycleId,
              phase: 'gathered',
              timestamp: Date.now(),
              snapshotTime,
              completedStages: [...completedStages],
            });

            const lastAt = this.persistence.getLastCompletedAt();
            const sinceMs =
              lastAt > 0
                ? lastAt
                : snapshotTime - INITIAL_BACKTRACK_DAYS * 24 * 60 * 60 * 1000;

            // 收集会话
            const digests = await this.gatherer.scanNewSessions(
              sinceMs,
              pendingDir
            );
            sessionsScanned = digests.length;

            // 筛选高价值会话
            const highValueDigests = digests.filter(
              (d) => d.messageCount > 10 && (d.hasToolCalls || d.hasCodeBlocks)
            );

            for (const digest of highValueDigests) {
              try {
                const content = await this.gatherer.readSessionContent(
                  digest.sessionId,
                  {
                    strategy: 'recent',
                    maxTokens: 8192,
                  }
                );
                if (content) {
                  sessionContents.push(content);
                  processedSessionIds.push(digest.sessionId);
                }
              } catch (e) {
                errors.push(`读取会话 ${digest.sessionId} 失败: ${String(e)}`);
                void handleError(e, {
                  module: 'dream:cycle',
                  action: 'readSessionContent',
                });
              }
            }
            sessionsProcessed = sessionContents.length;

            // 扫描知识库
            knowledgeFiles = await this.scanner.scanChanges(sinceMs);
            knowledgeFilesProcessed = knowledgeFiles.length;
            for (const f of knowledgeFiles) {
              processedKnowledgeFiles.push(f.fileName);
            }

            // 读取 SOUL/USER
            soulContent = await this.reflector.readCurrentSoul();
            userContent = await this.reflector.readCurrentUserProfile();

            // 记录洞察（先收集，成功后再并入，避免重试产生重复条目）
            if (digests.length >= 5) {
              attemptInsights.push(`扫描到 ${digests.length} 个新会话`);
            }
            if (highValueDigests.length < digests.length) {
              attemptInsights.push(
                `其中 ${highValueDigests.length} 个高价值会话被深入分析`
              );
            }
            if (knowledgeFiles.length > 0) {
              attemptInsights.push(
                `发现 ${knowledgeFiles.length} 个知识文件变更`
              );
            }
            return attemptInsights;
          },
          undefined,
          stageAttempts
        );
        if (!gather.ok) throw gather.error;
        insights.push(...gather.value);
        completedStages.push('gather');

        // ── 阶段 1-2: Analyze + Generate (委托给 AutoDream) ──
        try {
          broadcastEvent('dream:phase:changed', {
            cycleId,
            phase: 'analyze',
            progress: 0.3,
          });
        } catch {
          /* SSE 不可用 */
          void handleError(new Error(''), {
            module: 'dream:cycle',
            action: 'broadcastPhaseChanged',
          });
        }

        _checkpointPhase = 'analyzed';
        await this.writeCheckpoint(checkpointPath, {
          cycleId,
          phase: 'analyzed',
          timestamp: Date.now(),
          snapshotTime,
          completedStages: [...completedStages],
        });

        // 方案 B（2026-11-25）：手动触发强制本轮整合（跳过 AutoDream 的 4h/节流/会话数门槛）。
        // AutoDream 被跳过时它不会发 DREAM_* ⇒ 由周期收尾统一补发（见 buildRecord 之后），
        // 这样补发事件的 status/统计与周期**最终结果**一致（不再提前宣告"完成"）。
        // 2026-11-25 第 3 批：加周期超时（超时 ⇒ 中止 AutoDream，按 partial 记录）。
        // 2026-12-03：超时/中止等瞬时失败按阶段重试（AutoDream 失败会回滚整合锁，可重入）。
        const analyze = await this.runStage(
          'analyze',
          () => this.runAutoDream(source),
          // 周期超时是硬边界，不重试；其余瞬时错误按统一分类重试
          (error) => !isDreamCycleTimeout(error),
          stageAttempts
        );
        if (analyze.ok) {
          autoDreamRan = analyze.value;
          completedStages.push('analyze');
        } else {
          // 只有 analyze 真正失败才算“尝试过”；返回 false 是门槛跳过（GitHub #91）
          autoDreamAttempted = true;
          errors.push(`AutoDream 执行失败: ${String(analyze.error)}`);
          void handleError(analyze.error, {
            module: 'dream:cycle',
            action: 'executeAutoDream',
          });
          status = 'partial';
        }

        // ── 阶段 1-2 结果：人格/偏好分析（真实观测 → SOUL/USER 纠偏输入）──
        // 2026-11-25 第 4 批（记录 #2）：原实现把字面 `'{}'` 当分析结果传给
        // `analyzeSoulAlignment` / `analyzeUserProfileChanges` ⇒ needsUpdate 恒 false、
        // SOUL/USER 永不更新。现用本轮高价值会话 + 当前 SOUL/USER 生成真实分析；
        // 无会话片段时不调用模型（零成本），失败/无 provider ⇒ `'{}'`（不更新，不伪造）。
        if (sessionContents.length > 0) {
          personalityAnalysis = await this.reflector.analyzeWithModel({
            soul: soulContent,
            user: userContent,
            sessionExcerpts: sessionContents,
          });
        }

        _checkpointPhase = 'generated';
        completedStages.push('generate');
        await this.writeCheckpoint(checkpointPath, {
          cycleId,
          phase: 'generated',
          timestamp: Date.now(),
          snapshotTime,
          completedStages: [...completedStages],
        });
      } // if (!resume)

      // 2026-12-03：进入 Write 前落**最小续跑档**（只含写/索引所需输入）。
      // 若进程在 Write/Index 中途退出，下一周期可直接跳到 Write，不重跑 Gather/Analyze。
      await saveDreamResumeState({
        cycleId,
        source,
        savedAt: Date.now(),
        startedAt,
        snapshotTime,
        completedStages: [...completedStages],
        sessionsScanned,
        sessionsProcessed,
        knowledgeFilesProcessed,
        memoriesCreated,
        memoriesRefined,
        knowledgeFilesUpdated,
        soulUpdated,
        userProfileUpdated,
        soulConflicts,
        userConflicts,
        processedSessionIds: [...processedSessionIds],
        processedKnowledgeFiles: [...processedKnowledgeFiles],
        insights: [...insights],
        personalityAnalysis,
        soulContent,
        userContent,
        knowledgeFiles: knowledgeFiles.map((f) => ({ fileName: f.fileName })),
      });

      // ── 阶段 3: Write ──
      try {
        broadcastEvent('dream:phase:changed', {
          cycleId,
          phase: 'write',
          progress: 0.6,
        });
      } catch {
        /* SSE 不可用 */
        void handleError(new Error(''), {
          module: 'dream:cycle',
          action: 'broadcastPhaseChanged',
        });
      }

      // SOUL/USER 纠偏（事务化：备份 → 写入 → 失败回滚）
      // 2026-12-03：写阶段按阶段重试；事务失败会整批回滚 ⇒ 重试时目标/备份状态干净。
      // 乐观锁冲突（用户已手动编辑）属永久失败，不重试（见 isPermanentDreamWriteFailure）。
      let lastWriteStats: DreamWriteAttemptStats | undefined;
      const write = await this.runStage(
        'write',
        async () => {
          const stats: DreamWriteAttemptStats = {
            soulUpdated: false,
            userProfileUpdated: false,
            soulConflicts: 0,
            userConflicts: 0,
            insights: [],
            errors: [],
          };
          lastWriteStats = stats;
          const ops = this.buildWriteOperations({
            personalityAnalysis,
            soulContent,
            userContent,
            stats,
          });
          if (ops.length > 0) await DreamTransaction.run(ops);
          return stats;
        },
        (error) => !isPermanentDreamWriteFailure(error),
        stageAttempts
      );

      if (!write.ok) {
        // 事务失败：备份已回滚（或保留快照供人工恢复），周期标记 failed
        if (lastWriteStats) {
          soulConflicts += lastWriteStats.soulConflicts;
          userConflicts += lastWriteStats.userConflicts;
          errors.push(...lastWriteStats.errors);
        }
        errors.push(`梦境 Write 事务失败: ${String(write.error)}`);
        status = 'failed';
        // 乐观锁冲突是永久失败：清掉续跑档，避免下一周期反复重试同一冲突
        if (isPermanentDreamWriteFailure(write.error)) {
          await clearDreamResumeState();
        }
        throw write.error;
      }

      soulUpdated = write.value.soulUpdated;
      userProfileUpdated = write.value.userProfileUpdated;
      soulConflicts += write.value.soulConflicts;
      userConflicts += write.value.userConflicts;
      insights.push(...write.value.insights);
      completedStages.push('write');
      // 写阶段已成功：续跑档不再需要
      await clearDreamResumeState();

      // 清理 pending_sessions
      await this.cleanupPendingSessions(pendingDir, processedSessionIds);

      // ── 阶段 4: Write_All Checkpoint + Index ──
      try {
        broadcastEvent('dream:phase:changed', {
          cycleId,
          phase: 'index',
          progress: 0.85,
        });
      } catch {
        /* SSE 不可用 */
        void handleError(new Error(''), {
          module: 'dream:cycle',
          action: 'broadcastPhaseChanged',
        });
      }

      _checkpointPhase = 'written_all';

      // 运行知识雨（子操作级重试：编译按 force=false 幂等；失败降为 partial）
      const knowledgeRain = await this.runStage(
        'index.knowledgeRain',
        () => runKnowledgeRain(),
        undefined,
        stageAttempts
      );
      if (knowledgeRain.ok) {
        knowledgeFilesUpdated = knowledgeFiles.length;
      } else {
        errors.push(`知识雨失败: ${String(knowledgeRain.error)}`);
        void handleError(knowledgeRain.error, {
          module: 'dream:cycle',
          action: 'runKnowledgeRain',
        });
        status = 'partial';
      }

      // 自动触发记忆回写（子操作级重试）
      const memory = await this.runStage(
        'index.memoryDream',
        () => this.triggerMemoryDream(),
        undefined,
        stageAttempts
      );
      if (memory.ok) {
        memoriesCreated += memory.value.created;
        memoriesRefined += memory.value.refined;
        insights.push('记忆回写已完成');
      } else {
        errors.push(`记忆回写失败: ${String(memory.error)}`);
        // 2026-11-25 修复：与知识雨一致，回写失败 ⇒ 周期状态降为 partial
        // （原实现仍记 completed，出现"周期完成 + 伙伴加经验 + 记忆未写"的不一致）
        status = 'partial';
        void handleError(memory.error, {
          module: 'dream:cycle',
          action: 'triggerMemoryDream',
        });
      }

      // 清理旧数据
      try {
        const pruned = await this.persistence.pruneOldCycles();
        if (pruned > 0) {
          insights.push(`清理了 ${pruned} 条旧梦境周期记录`);
        }
      } catch (e) {
        errors.push(`旧记录清理失败: ${String(e)}`);
        void handleError(e, {
          module: 'dream:cycle',
          action: 'pruneOldCycles',
        });
      }

      // 冷存储归档：60 天无更新的记忆移入冷存储
      try {
        const { pruneOldMemories } = await import('./ColdStorage.js');
        const { getMemoryManager } =
          await import('@openliri/infra/memory/MemoryManager');
        const mm = getMemoryManager();
        coldArchived = await pruneOldMemories(mm);
        if (coldArchived > 0) {
          insights.push(`已将 ${coldArchived} 条旧记忆移入冷存储`);
        }
      } catch (e) {
        errors.push(`冷存储归档失败: ${String(e)}`);
        void handleError(e, {
          module: 'dream:cycle',
          action: 'coldStorageArchive',
        });
      }

      // Write checkpoint（阶段完成标记：供重启恢复判断失败位置）
      completedStages.push('index');
      await this.writeCheckpoint(checkpointPath, {
        cycleId,
        phase: 'written_all',
        timestamp: Date.now(),
        snapshotTime,
        completedStages: [...completedStages],
      });

      // GitHub #91：发布前先按统一口径收敛状态，避免门槛跳过周期仍以 completed 广播
      status = resolveDreamCompletion({
        status,
        autoDreamRan,
        autoDreamAttempted,
      }).status;

      // 发布事件
      globalEventBus.publish(SystemEvents.USER_INTERACTION, {
        source: 'dream:completed',
        cycleId,
        success: status === 'completed',
      });
      try {
        // 2026-11-25 第 3 批：XP 与伙伴侧同源（`computeDreamXp` = 会话×10 + 洞察×5）。
        // 原实现这里是 `会话×10 + 记忆×5 + 洞察×3`，与伙伴成长对同一个梦算出两个数字。
        // 门槛跳过周期没有真正做梦 ⇒ XP 必须为 0（GitHub #91）。
        const xpGained =
          status === 'skipped'
            ? 0
            : computeDreamXp({
                sessions: sessionsProcessed,
                insights: insights.length,
              });
        broadcastEvent('dream:cycle:completed', {
          cycleId,
          status,
          sessionsProcessed,
          memoriesCreated,
          insights: insights.slice(0, 5),
          xp: xpGained,
        });
      } catch {
        /* SSE 不可用 */
        void handleError(new Error(''), {
          module: 'dream:cycle',
          action: 'broadcastCycleCompleted',
        });
      }

      logger.info(`梦境周期完成: ${cycleId}`, {
        status,
        sessionsProcessed,
        memoriesCreated,
      });
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      errors.push(`梦境周期异常: ${errMsg}`);
      status = 'failed';
      handleError(e, { module: 'dream:cycle', action: 'executeDreamCycle' });
      try {
        broadcastEvent('dream:cycle:failed', { cycleId, error: errMsg });
      } catch {
        /* SSE 不可用 */
        void handleError(new Error(''), {
          module: 'dream:cycle',
          action: 'broadcastCycleFailed',
        });
      }
      logger.error(
        `梦境周期失败: ${cycleId}`,
        e instanceof Error ? e : new Error(errMsg)
      );
    }

    const completedAt = Date.now();

    // 2026-11-25 第 3 批（记录 #10）+ GitHub #91：AutoDream 被门槛/节流/锁跳过时，
    // 本轮**没有真正做梦**。原实现让 `status` 停在初值 `completed` 并补发
    // `DREAM_COMPLETED` ⇒ 伙伴把空转周期计入"完成次数"并发经验。现回写为 `skipped`，
    // 并补发独立的 `dream:skipped`（只进日志、不成长）；尝试过但抛错/超时的周期按失败补发。
    const completion = resolveDreamCompletion({
      status,
      autoDreamRan,
      autoDreamAttempted,
    });
    status = completion.status;

    const record = this.buildRecord(
      cycleId,
      source,
      status,
      snapshotTime,
      startedAt,
      completedAt,
      sessionsScanned,
      sessionsProcessed,
      knowledgeFilesProcessed,
      memoriesCreated,
      memoriesRefined,
      knowledgeFilesUpdated,
      soulUpdated,
      userProfileUpdated,
      soulConflicts,
      userConflicts,
      processedSessionIds,
      processedKnowledgeFiles,
      insights,
      errors
    );

    // 2026-12-09（Kimi 复查 #4）：span 覆盖到持久化完成；finally 保证任何抛出都收尾，
    // 避免 record 构建 / saveCycle / 指标写入异常时 span 泄漏。
    try {
      // 持久化
      await this.persistence.saveCycle(record);

      // 方案 B（2026-11-25）：AutoDream 被门槛/节流/锁跳过时不会有 `DREAM_*`，
      // 这里按周期**最终状态**补发一条伙伴事件 ⇒ 每次梦都进伙伴日志，
      // 且失败周期不会被误记为"完成"。第 3 批：跳过走独立 `dream:skipped`
      // （只进日志、不计完成次数/经验），尝试过但失败的走 `DREAM_FAILED`。
      if (!autoDreamRan) {
        const eventOutcome = resolveDreamCompletion({
          status: record.status,
          autoDreamRan,
          autoDreamAttempted,
        });
        const failed = eventOutcome.autoDreamEvent === 'failed';
        const skipped = eventOutcome.autoDreamEvent === 'skipped';
        const eventName = failed
          ? SystemEvents.DREAM_FAILED
          : skipped
            ? SystemEvents.DREAM_SKIPPED
            : SystemEvents.DREAM_COMPLETED;
        const eventType = failed
          ? 'dream:failed'
          : skipped
            ? 'dream:skipped'
            : 'dream:completed';
        globalEventBus.publish(eventName, {
          type: eventType,
          taskId: cycleId,
          summary: failed
            ? `梦境周期失败：${record.errors[0] ?? '未知错误'}`
            : skipped
              ? `本轮自动整合未执行（门槛/节流跳过）：扫描 ${record.sessionsScanned} 条会话`
              : `梦境周期完成：整理 ${record.sessionsProcessed} 条会话，产出 ${record.insights.length} 条洞察`,
          sessionsCount: skipped ? 0 : record.sessionsProcessed,
          insightsGenerated: skipped ? 0 : record.insights.length,
          timestamp: Date.now(),
        });
      }

      // 3-4（2026-09-03）：SQL 镜像到 app.db dream_cycles（按时间窗/触发源 SQL 可查询）；
      // fire-and-forget，镜像失败由内部 handleError 降级，不阻塞周期收尾
      void mirrorCycleToDb(record);

      // 记录监控指标
      const { recordCycleMetrics } = await import('./DreamMetrics.js');
      await recordCycleMetrics({
        source,
        status,
        durationMs: completedAt - startedAt,
        memoriesCreated,
        memoriesRefined,
        coldArchived,
        soulUpdated,
        userProfileUpdated,
        soulConflicts,
      });

      // 清理检查点
      try {
        await unlink(checkpointPath);
      } catch {
        /* ignore */
        void handleError(new Error('清理检查点文件失败'), {
          module: 'dream:cycle',
          action: 'unlinkCheckpoint',
        });
      }

      // P1-1 / 2026-12-03：周期收尾写 loop_runs（fail-open，不阻断返回），
      // 并落阶段重试读数（`retries` = 各阶段「尝试次数 - 1」之和）。
      const retries = Object.values(stageAttempts).reduce(
        (sum, attempts) => sum + Math.max(0, attempts - 1),
        0
      );
      recordDreamCycleRun({
        cycleId,
        source,
        status: record.status,
        startedAt,
        endedAt: completedAt,
        sessionsProcessed: record.sessionsProcessed,
        insights: record.insights.length,
        errors: record.errors.length,
        ...(retries > 0 ? { retries } : {}),
        ...(Object.keys(stageAttempts).length > 0 ? { stageAttempts } : {}),
        ...(resume ? { resumedFrom: resume.cycleId } : {}),
        ...failureMetadata(record.status, record.errors),
      });

      return record;
    } finally {
      cycleSpan?.setAttribute('dream.status', record.status);
      cycleSpan?.setAttribute(
        'dream.sessions_processed',
        record.sessionsProcessed
      );
      cycleSpan?.setAttribute('dream.memories_created', record.memoriesCreated);
      cycleSpan?.setAttribute('dream.insights', record.insights.length);
      cycleSpan?.setAttribute('dream.errors', record.errors.length);
      getOTelTracing().endSpanSafe(
        cycleSpan,
        record.status === 'failed' ? SpanStatusCode.ERROR : SpanStatusCode.OK,
        record.status === 'failed' ? record.errors[0]?.slice(0, 200) : undefined
      );
    }
  }

  /**
   * 构建 Write 阶段的事务操作（2026-12-03：从 `_doExecute` 外移，供阶段重试每次重建）。
   *
   * 每次尝试使用全新的 `stats`（不读写上一次尝试的残留），失败由
   * `DreamTransaction.run` 整批回滚；因此重复执行同一阶段不会产生重复写入。
   */
  private buildWriteOperations(input: {
    personalityAnalysis: string;
    soulContent: string;
    userContent: string;
    stats: DreamWriteAttemptStats;
  }): TxOperation[] {
    const { personalityAnalysis, soulContent, userContent, stats } = input;
    const txOps: TxOperation[] = [];
    const soulAnalysis = this.reflector.analyzeSoulAlignment(
      soulContent,
      personalityAnalysis
    );
    if (
      soulAnalysis.needsUpdate &&
      soulAnalysis.confidence >= 0.8 &&
      soulAnalysis.suggestedPatch
    ) {
      txOps.push(
        fileTx(resolveSoulPath(), async () => {
          const result = await this.reflector.writeSoulPatch(
            soulAnalysis.suggestedPatch!,
            soulAnalysis.reason || '梦境纠偏'
          );
          if (result.conflict) {
            stats.soulConflicts++;
            stats.errors.push('SOUL.md 乐观锁冲突：用户手动编辑了文件');
            // 冲突 = 事务失败：整批回滚并标记周期 failed（不做部分生效）
            throw new AppError(
              'SOUL.md 乐观锁冲突：用户手动编辑了文件',
              ErrorCategory.DATA,
              ErrorSeverity.HIGH,
              'DREAM_SOUL_CONFLICT'
            );
          }
          if (result.written) {
            stats.soulUpdated = true;
            stats.insights.push('SOUL.md 已自动更新');
          } else if (!result.conflict) {
            // 写入失败（writeSoulPatch 内部吞错）→ 事务回滚
            throw new AppError(
              'SOUL.md 写入失败',
              ErrorCategory.DATA,
              ErrorSeverity.HIGH,
              'DREAM_SOUL_WRITE_FAILED'
            );
          }
        })
      );
    } else if (soulAnalysis.needsUpdate && soulAnalysis.confidence >= 0.5) {
      const suggestionsPath = join(
        resolvePyappHome(),
        'knowledge',
        'raw',
        `personality_suggestions_soul_${Date.now()}.md`
      );
      txOps.push(
        fileTx(suggestionsPath, async () => {
          await this.reflector.writeSuggestionsFile(
            soulAnalysis.suggestedPatch || '',
            'soul',
            suggestionsPath
          );
        })
      );
    }

    const userAnalysis = this.reflector.analyzeUserProfileChanges(
      userContent,
      personalityAnalysis
    );
    if (
      userAnalysis.needsUpdate &&
      userAnalysis.confidence >= 0.8 &&
      userAnalysis.suggestedPatch
    ) {
      txOps.push(
        fileTx(resolveUserProfilePath(), async () => {
          const result = await this.reflector.writeUserPatch(
            userAnalysis.suggestedPatch!,
            userAnalysis.reason || '梦境纠偏'
          );
          if (result.conflict) {
            stats.userConflicts++;
            stats.errors.push('USER.md 乐观锁冲突：用户手动编辑了文件');
            // 冲突 = 事务失败：整批回滚并标记周期 failed（不做部分生效）
            throw new AppError(
              'USER.md 乐观锁冲突：用户手动编辑了文件',
              ErrorCategory.DATA,
              ErrorSeverity.HIGH,
              'DREAM_USER_CONFLICT'
            );
          }
          if (result.written) {
            stats.userProfileUpdated = true;
            stats.insights.push('USER.md 已自动更新');
          } else if (!result.conflict) {
            // 写入失败（writeUserPatch 内部吞错）→ 事务回滚
            throw new AppError(
              'USER.md 写入失败',
              ErrorCategory.DATA,
              ErrorSeverity.HIGH,
              'DREAM_USER_WRITE_FAILED'
            );
          }
        })
      );
    } else if (userAnalysis.needsUpdate && userAnalysis.confidence >= 0.5) {
      const suggestionsPath = join(
        resolvePyappHome(),
        'knowledge',
        'raw',
        `personality_suggestions_user_${Date.now()}.md`
      );
      txOps.push(
        fileTx(suggestionsPath, async () => {
          await this.reflector.writeSuggestionsFile(
            userAnalysis.suggestedPatch || '',
            'user',
            suggestionsPath
          );
        })
      );
    }

    return txOps;
  }

  private buildRecord(
    cycleId: string,
    source: DreamTriggerSource,
    status: DreamCycleStatus,
    snapshotTime: number,
    startedAt: number,
    completedAt: number,
    sessionsScanned: number,
    sessionsProcessed: number,
    knowledgeFilesProcessed: number,
    memoriesCreated: number,
    memoriesRefined: number,
    knowledgeFilesUpdated: number,
    soulUpdated: boolean,
    userProfileUpdated: boolean,
    soulConflicts: number,
    userConflicts: number,
    processedSessionIds: string[],
    processedKnowledgeFiles: string[],
    insights: string[],
    errors: string[]
  ): DreamCycleRecord {
    return {
      cycleId,
      startedAt,
      completedAt,
      triggerSource: source,
      status,
      snapshotTime,
      sessionsScanned,
      sessionsProcessed,
      knowledgeFilesProcessed,
      memoriesCreated,
      memoriesRefined,
      knowledgeFilesUpdated,
      soulUpdated,
      userProfileUpdated,
      processedSessionIds,
      processedKnowledgeFiles,
      memoryCount: memoriesCreated,
      insights,
      errors,
      soulConflicts,
      userConflicts,
    };
  }

  private async writeCheckpoint(
    path: string,
    checkpoint: {
      cycleId: string;
      phase: string;
      timestamp: number;
      snapshotTime: number;
      /** 已完成阶段（2026-12-03：幂等标记，供中断后判断失败位置） */
      completedStages?: string[];
    }
  ): Promise<void> {
    await mkdir(join(resolveDataSubDir('dream'), 'checkpoints'), {
      recursive: true,
    });
    await writeFile(path, JSON.stringify(checkpoint), 'utf-8');
  }

  private async cleanupPendingSessions(
    dir: string,
    processed: string[]
  ): Promise<void> {
    try {
      const { readdir } = await import('fs/promises');
      const files = await readdir(dir);
      for (const file of files) {
        const sessionId = file.replace('.json', '');
        if (processed.includes(sessionId)) {
          await unlink(join(dir, file));
        }
      }
    } catch (err) {
      // pending 目录不存在 = 无挂起会话，属正常状态，不报 error
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        void handleError(new Error('清理挂起会话失败'), {
          module: 'dream:cycle',
          action: 'cleanupPendingSessions',
        });
      }
    }
  }

  /** 自动触发记忆回写 (AutoDream → MemoryDreamService) */
  private async triggerMemoryDream(): Promise<{
    created: number;
    refined: number;
  }> {
    try {
      const { getMemoryManager } =
        await import('@openliri/infra/memory/MemoryManager');
      const mm = getMemoryManager();
      const { runMemoryDream } =
        await import('@openliri/infra/memory/consolidation/MemoryDreamService');
      const result = await runMemoryDream(mm);
      logger.info('梦境后记忆回写完成', {
        refined: result.refinedCount,
        knowledgeSynced: result.knowledgeSynced,
      });
      return mapMemoryDreamStats(result);
    } catch (e) {
      logger.warn('梦境后记忆回写失败', { error: String(e) });
      void handleError(e, {
        module: 'dream:cycle',
        action: 'triggerMemoryDreamInternal',
      });
      throw e;
    }
  }
}

/**
 * 梦后记忆回写结果 → 周期统计（2026-11-25 修复：此前 `memoriesCreated/memoriesRefined`
 * 声明后从未自增、`runMemoryDream` 返回值被丢弃 ⇒ 前端日志 / analytics / 伙伴 XP 记忆项恒 0）。
 *
 * 口径：`created` = 知识文件同步导入的记忆条数；`refined` = 精炼后写回的条数。
 */
export function mapMemoryDreamStats(result: {
  refinedCount: number;
  knowledgeSynced: number;
}): { created: number; refined: number } {
  const created = Number.isFinite(result.knowledgeSynced)
    ? Math.max(0, Math.floor(result.knowledgeSynced))
    : 0;
  const refined = Number.isFinite(result.refinedCount)
    ? Math.max(0, Math.floor(result.refinedCount))
    : 0;
  return { created, refined };
}
