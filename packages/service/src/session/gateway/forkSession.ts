/**
 * gateway/forkSession.ts — 事件级 fork 的实现外移（2026-11-28，R04-001 行数门禁）
 *
 * **来源**：`SessionGateway.forkSession` + 私有 `rollbackForkedChild`（**逐字搬迁**；唯一改动是把
 * `this.getSession/createSession/deleteSession` 换成 `deps.*`、`this.config.storageConfig.basePath`
 * 换成 `deps.storageBasePath`）。
 *
 * **行为不变红线**：边界解析 / 未闭合轮次校验 / 血缘环与深度闸 / 元数据对账 / 前缀同构校验 /
 * 回滚（软删除子会话）语义与日志 module（`session:gateway`）逐字未变。
 *
 * D3（2026-08-24）：从任意历史 seq（boundary）fork 出子会话。
 * 流程：
 *   1. 读源会话 + 源事件（read 自动触发 D4 崩溃修复，保证复制一致性）
 *   2. 定 boundary：显式 `boundary`（默认 = tailSeq，须为 [1..tailSeq] 内整数），
 *      或由 `truncateBeforeMessageId` 在源事件上解析（见 `resolveBoundaryBeforeMessage`）
 *   3. open turn 校验：seq ≤ boundary 内存在未闭合 turn/start → 拒绝
 *   4. createSession 建子会话（metadata 注入 parentSessionId/seedLength 血缘）
 *   5. copyPrefixTo 复制 [1..boundary] 前缀事件（保留原 seq，子会话继承祖先 seq 空间）；
 *      `boundary === 0`（截断点之前无历史）⇒ 零种子，不复制
 *
 * 返回结果对象（不抛错，对齐网关既有模式）；HTTP 层据此映射 4xx/201。
 */


import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';

import { planKernelFork } from '../kernel/SessionFork';
import {
  buildSideChatQueueCleanupEvents,
  buildSideChatTodoCleanupEvents,
  canUseSessionAsSideChatSource,
} from './sideChatPolicy';
import { copySessionAttachmentsForFork } from '../kernel/SessionAttachments';
import type { LiriEvent } from '../types/events.js';
import type { SessionGatewayKernelFork } from './kernelFork.js';
// O10b（v7.1）：Tier1 血缘链（fork 时登记，供控制面祖先判定）
import {
  registerSessionLineage,
  wouldCreateLineageCycle,
  getLineageDepth,
  MAX_LINEAGE_HOPS,
} from '../lineage/sessionLineage';
// fork 前置的**源会话**解析与校验（边界解析 / 未闭合轮次校验 / 前缀同构校验；
// 一律分页读全前缀，免受 read() 的 1000 条窗口截断）
import type {
  CreateSessionParams,
  UnifiedSession,
} from '../types/UnifiedSession.js';
import type { SessionSource } from '../key/SessionSource.js';

const logger = getLogger('session:gateway');

/** 2026-12-27 Issue #1284：fork/sidechat 子会话继承父会话工作区/项目归属（白名单校验） */
export function inheritForkWorkspaceMetadata(
  sourceMetadata: unknown
): Record<string, unknown> {
  if (
    !sourceMetadata ||
    typeof sourceMetadata !== 'object' ||
    Array.isArray(sourceMetadata)
  ) {
    return {};
  }
  const meta = sourceMetadata as Record<string, unknown>;
  const inherited: Record<string, unknown> = {};
  for (const key of [
    'projectId',
    'workspaceId',
    'workspacePath',
    'moduleType',
  ] as const) {
    const value = meta[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      inherited[key] = value;
    }
  }
  if (meta.workspaceStrict === true) {
    inherited.workspaceStrict = true;
  }
  if (Array.isArray(meta.workspaceRoots)) {
    const roots = meta.workspaceRoots.filter(
      (item): item is string =>
        typeof item === 'string' && item.trim().length > 0
    );
    if (roots.length > 0) inherited.workspaceRoots = roots;
  }
  return inherited;
}

/**
 * #1618：fork 时复制 Plan Mode 状态与计划产物（深拷贝，避免父子共享引用）。
 * 仅复制已登记的契约字段，不搬运无关 metadata。
 */
export function copyPlanStateForForkMetadata(metadata: unknown): {
  workMode?: 'plan' | 'do';
  planArtifact?: Record<string, unknown>;
} {
  if (!metadata || typeof metadata !== 'object') return {};
  const record = metadata as Record<string, unknown>;
  const copied: {
    workMode?: 'plan' | 'do';
    planArtifact?: Record<string, unknown>;
  } = {};
  if (record.workMode === 'plan' || record.workMode === 'do') {
    copied.workMode = record.workMode;
  }
  if (
    record.planArtifact &&
    typeof record.planArtifact === 'object' &&
    !Array.isArray(record.planArtifact)
  ) {
    try {
      copied.planArtifact = JSON.parse(
        JSON.stringify(record.planArtifact)
      ) as Record<string, unknown>;
    } catch {
      // @ignore-catch — 不可序列化的非法产物不复制（fail-closed）
    }
  }
  return copied;
}

/** fork 选项（与网关公开签名逐字一致） */
export interface ForkSessionOptions {
  boundary?: number;
  childTitle?: string;
  /** #2897：建议默认标题（不锁标题，允许后续自动命名） */
  defaultChildTitle?: string;
  childId?: string;
  /**
   * 「编辑并另存为分支」：只保留该消息**之前**的历史（在源会话事件上解析边界）。
   * 传入时**优先于** `boundary`；解析不出（消息不在事件日志）即失败，不猜测。
   */
  truncateBeforeMessageId?: string;
  /** 2026-12-26（DSH sidechat）：标记子会话为侧会话 */
  sideChat?: boolean;
}

/** fork 结果（与原内联返回类型逐字一致） */
export interface ForkSessionResult {
  success: boolean;
  session?: UnifiedSession;
  boundary?: number;
  copied?: number;
  error?: string;
}

/** 外移所需的宿主端口（全部来自 `SessionGateway`，调用点单点断言） */
export interface ForkSessionDeps {
  getSession(sessionId: string): Promise<UnifiedSession | null>;
  createSession(
    params: CreateSessionParams & {
      userId?: string;
      chatType?: string;
      sessionSource?: SessionSource;
    }
  ): Promise<UnifiedSession>;
  deleteSession(sessionId: string): Promise<void>;
  /** #2899：回滚时物理清理子会话（含回收站条目），避免失败产物出现在用户回收站 */
  /** 可选：新内核 fork 能力（源会话由内核承载时使用） */
  kernelFork?: SessionGatewayKernelFork;
}

export async function forkSessionFrom(
  sourceId: string,
  options: ForkSessionOptions,
  deps: ForkSessionDeps
): Promise<ForkSessionResult> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('SessionGateway.forkSession');
  const startedAt = Date.now();
  logger.debug('forkSession:入口', {
    sourceId,
    boundary: options.boundary ?? null,
    truncateBeforeMessageId: options.truncateBeforeMessageId ?? null,
    childTitle: options.childTitle ?? null,
  });

  try {
    const source = await deps.getSession(sourceId);
    if (!source) {
      return {
        success: false,
        error: `source session not found: ${sourceId}`,
      };
    }

    // 2026-12-27 Phase 38（Issue #56）：sidechat 不可作为来源再次创建 sidechat（禁止嵌套）。
    if (options.sideChat && !canUseSessionAsSideChatSource(source)) {
      return {
        success: false,
        error:
          'a side conversation cannot be the source of another side conversation',
      };
    }

    if (!deps.kernelFork) {
      return {
        success: false,
        error: 'kernel fork provider unavailable',
      };
    }
    if (!(await deps.kernelFork.isKernelSession(sourceId))) {
      return {
        success: false,
        error: `source session is not kernel-backed: ${sourceId}`,
      };
    }
    const kernelResult = await forkKernelSessionFrom(
      sourceId,
      options,
      deps,
      deps.kernelFork,
      source
    );
    otel.endSpanSafe(span);
    return kernelResult;

  } catch (e) {
    logger.warn('forkSession:失败', {
      sourceId,
      options,
      error: e instanceof Error ? e.message : String(e),
      costMs: Date.now() - startedAt,
    });
    otel.recordError(span, e instanceof Error ? e : new Error(String(e)));
    otel.endSpanSafe(span, SpanStatusCode.ERROR);
    await handleError(e, {
      module: 'session:gateway',
      action: 'forkSession',
    }).catch(() => {});
    return {
      success: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * P1-10（2026-09-25）：fork 失败时回滚已创建的子会话 —— H9 语义的**单一实现**。
 *
 * 只在**登记血缘之前**的失败点调用：血缘后置登记（M-2）保证"失败即无血缘"，
 * 故此处无需（也无 API）撤销血缘。
 */
function compareKernelForkPrefix(
  sourcePrefix: readonly LiriEvent[],
  childEvents: readonly LiriEvent[] | null,
  boundary: number
): { ok: boolean; detail?: string } {
  if (!childEvents) return { ok: false, detail: 'child kernel events missing' };
  if (childEvents.length < boundary) {
    return {
      ok: false,
      detail: `child ended early at index ${childEvents.length}`,
    };
  }
  for (let i = 0; i < boundary; i++) {
    const sourceEvent = sourcePrefix[i];
    const childEvent = childEvents[i];
    if (!sourceEvent || !childEvent) {
      return { ok: false, detail: `missing event at index ${i}` };
    }
    if (sourceEvent.seq !== childEvent.seq) {
      return {
        ok: false,
        detail: `seq[${i}] ${childEvent.seq} != ${sourceEvent.seq}`,
      };
    }
    if (sourceEvent.type !== childEvent.type) {
      return {
        ok: false,
        detail: `type[${i}] ${childEvent.type} != ${sourceEvent.type}`,
      };
    }
    if (JSON.stringify(sourceEvent.data) !== JSON.stringify(childEvent.data)) {
      return {
        ok: false,
        detail: `data[${i}] mismatch (seq=${sourceEvent.seq})`,
      };
    }
  }
  return { ok: true };
}

async function rollbackKernelForkedChild(
  deps: ForkSessionDeps,
  kernelFork: SessionGatewayKernelFork,
  childId: string,
  reason: string
): Promise<void> {
  try {
    await kernelFork.deleteFork(childId);
  } catch (rollbackErr) {
    logger.warn('forkSession:回滚内核子会话失败', {
      childId,
      reason,
      error:
        rollbackErr instanceof Error
          ? rollbackErr.message
          : String(rollbackErr),
    });
  }
  await rollbackForkedChild(deps, childId, reason);
}

async function forkKernelSessionFrom(
  sourceId: string,
  options: ForkSessionOptions,
  deps: ForkSessionDeps,
  kernelFork: SessionGatewayKernelFork,
  source?: UnifiedSession
): Promise<ForkSessionResult> {
  const startedAt = Date.now();
  let childId: string | null = null;
  try {
    const events = await kernelFork.readEvents(sourceId);
    if (events === null) {
      return {
        success: false,
        error: `source session not found: ${sourceId}`,
      };
    }
    const plan = planKernelFork(events, options);
    if (!plan.ok) return { success: false, error: plan.error };
    const boundary = plan.boundary;

    if (options.childId && wouldCreateLineageCycle(options.childId, sourceId)) {
      return {
        success: false,
        error: `fork would create lineage cycle: child=${options.childId} parent=${sourceId}`,
      };
    }
    const sourceDepth = getLineageDepth(sourceId);
    if (sourceDepth + 1 > MAX_LINEAGE_HOPS) {
      return {
        success: false,
        error: `fork exceeds max lineage hops: ${sourceDepth} + 1 > ${MAX_LINEAGE_HOPS}`,
      };
    }

    const branchTitle =
      typeof options.childTitle === 'string' && options.childTitle.trim() !== ''
        ? options.childTitle
        : undefined;
    const forkedAttachments = copySessionAttachmentsForFork(source?.metadata);
    const forkedPlanState = copyPlanStateForForkMetadata(source?.metadata);
    const child = await deps.createSession({
      id: options.childId,
      title: options.childTitle ?? options.defaultChildTitle,
      metadata: {
        parentSessionId: sourceId,
        seedLength: boundary,
        ...inheritForkWorkspaceMetadata(source?.metadata),
        ...forkedPlanState,
        ...(options.sideChat ? { sideChat: true } : {}),
        ...(forkedAttachments ? { attachments: forkedAttachments } : {}),
        ...(branchTitle
          ? {
              titleStage: 'manual',
              titleLocked: true,
              titleAutoGenerated: true,
              title: branchTitle,
            }
          : {}),
      },
    });
    childId = child.id;

    const postSeedEvents = options.sideChat
      ? [
          ...buildSideChatQueueCleanupEvents(plan.prefixEvents),
          ...buildSideChatTodoCleanupEvents(plan.prefixEvents),
        ]
      : [];
    const seed = await kernelFork.seedFork({
      sourceId,
      childId: child.id,
      events: plan.prefixEvents,
      ...(plan.syntheticClosers.length > 0
        ? { syntheticClosers: plan.syntheticClosers }
        : {}),
      ...(postSeedEvents.length > 0 ? { postSeedEvents } : {}),
    });
    if (!seed.ok || seed.copied !== boundary) {
      await rollbackKernelForkedChild(
        deps,
        kernelFork,
        child.id,
        'copy-failed'
      );
      return {
        success: false,
        session: child,
        boundary,
        copied: seed.copied,
        error: `copy prefix failed: ${seed.error ?? `copied=${seed.copied} expected=${boundary}`}`,
      };
    }

    const childMeta = child.metadata as
      | { parentSessionId?: string; seedLength?: number }
      | undefined;
    if (
      childMeta?.parentSessionId !== sourceId ||
      childMeta?.seedLength !== boundary
    ) {
      await rollbackKernelForkedChild(
        deps,
        kernelFork,
        child.id,
        'metadata-mismatch'
      );
      return {
        success: false,
        session: child,
        boundary,
        copied: seed.copied,
        error:
          `fork metadata mismatch: parentSessionId=${childMeta?.parentSessionId ?? 'null'}` +
          ` seedLength=${childMeta?.seedLength ?? 'null'}`,
      };
    }

    const childEvents = await kernelFork.readEvents(child.id);
    const iso = compareKernelForkPrefix(
      plan.prefixEvents,
      childEvents,
      boundary
    );
    if (!iso.ok) {
      await rollbackKernelForkedChild(
        deps,
        kernelFork,
        child.id,
        'prefix-not-isomorphic'
      );
      return {
        success: false,
        session: child,
        boundary,
        copied: seed.copied,
        error: `fork prefix mismatch: ${iso.detail ?? 'unknown'}`,
      };
    }

    registerSessionLineage(child.id, sourceId);
    logger.info('会话内核 fork 完成', {
      sourceId,
      childId: child.id,
      boundary,
      copied: seed.copied,
      costMs: Date.now() - startedAt,
    });
    return {
      success: true,
      session: child,
      boundary,
      copied: seed.copied,
    };
  } catch (err) {
    if (childId) {
      await rollbackKernelForkedChild(deps, kernelFork, childId, 'exception');
    }
    logger.warn('forkSession:内核 fork 失败', {
      sourceId,
      options,
      error: err instanceof Error ? err.message : String(err),
      costMs: Date.now() - startedAt,
    });
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function rollbackForkedChild(
  deps: ForkSessionDeps,
  childId: string,
  reason: string
): Promise<void> {
  const rollback = deps.deleteSession;
  await rollback(childId).catch((rollbackErr) => {
    logger.warn('forkSession:回滚子会话失败', {
      childId,
      reason,
      error:
        rollbackErr instanceof Error
          ? rollbackErr.message
          : String(rollbackErr),
    });
  });
}

