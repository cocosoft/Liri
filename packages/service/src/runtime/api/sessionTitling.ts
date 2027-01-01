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
 * CoreAPIImpl 批 B4 纯搬迁（2026-10-05）：C17 标题 / 元数据 / 执行阶段追踪。
 *
 * 自同目录 `CoreAPIImpl.ts` 外迁 —— 方法体逐字保留（仅把 `this.<宿主依赖>` 改写为
 * `this.deps.<getter>()`）。宿主依赖经 {@link SessionTitlingDeps} 的 getter 注入
 * （宿主 `chatManager` 本身即懒解析 getter ⇒ 用 getter 注入零初始化顺序陷阱）。
 *
 * 宿主保留 `renameSession` / `setPreliminaryTitle` / `shouldAutoTitle` / `updateSessionMeta` /
 * `generateSessionTitle` 五个对外薄转发（`CoreAPIImpl implements CoreAPI` + 生产/测试消费者）。
 * `_executionPhaseTrackers`（Map）随迁并由本模块**拥有** —— 宿主 C2（`chat`/`chatStream`）经
 * `getExecutionPhaseTracker` 消费、C16（`deleteSession`/`clearAllSessions`）经 `deleteTracker` /
 * `clearTrackers` 释放（单向消费，无宿主写路径）。
 */

import type { RuntimeChatManagerRef } from './runtimeChatManagerRef';
import { getRuntimeTitleGenerator } from './runtimeAgentPort';
import { ExecutionPhaseTracker } from '@modules/session/ExecutionPhaseTracker';
import type { LiriEvent } from '@modules/session/types/events';
import type { Message } from '@modules/session/types/message';
import {
  applyPlanArtifactApproval,
  rejectPlanArtifact,
  requestPlanArtifactRevision,
  resolvePlanArtifactFromMetadata,
} from '@openliri/infra/utils/contracts/planArtifact';
import { getLogger } from '@openliri/infra/monitoring';
import {
  assertMetadataRevision,
  nextMetadataRevision,
  readMetadataRevision,
  SessionMetadataConflictError,
} from '@modules/session';
// P1（2026-11-04）：会话级权限模式（UI 第三层写入）的取值域
// 2026-11-11：自主度 × 权限档一致性校验（写入口唯一拦截点）
import {
  assertCoherentAutonomyPermission,
  type PermissionMode,
} from '@openliri/infra/permission';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('runtime:api:CoreAPIImpl');

/** 提取消息纯文本（兼容 string 与 ContentBlock[]） */
function messagePlainText(message: Message | undefined): string | undefined {
  if (!message?.content) return undefined;
  if (typeof message.content === 'string')
    return message.content.trim() || undefined;
  return (
    message.content
      .map((block) => ('value' in block ? block.value : ''))
      .join('')
      .trim() || undefined
  );
}

/** 取会话首条用户消息文本（2.1/2.8：精化素材须基于首条，非当轮） */
function firstUserText(
  session: { messages: Message[] } | undefined
): string | undefined {
  if (!session) return undefined;
  return messagePlainText(session.messages.find((m) => m.role === 'user'));
}

/** 取会话首条助手消息文本（2.1/2.8：精化素材须基于首条，非当轮） */
function firstAssistantText(
  session: { messages: Message[] } | undefined
): string | undefined {
  if (!session) return undefined;
  return messagePlainText(session.messages.find((m) => m.role === 'assistant'));
}

/** #1988：是否启用自动标题 all-prompts 刷新策略（会话级开关或环境变量，默认关闭保持兼容） */
export function isAutoTitleAllPromptsEnabled(
  session: { metadata?: Record<string, unknown> } | undefined
): boolean {
  const meta = session?.metadata;
  if (meta?.titleAutoAllPrompts === true) return true;
  const raw = process.env['LIRI_AUTO_TITLE_ALL_PROMPTS'];
  return raw === '1' || raw === 'true' || raw === 'TRUE';
}

/** #1988：汇总全部用户提示词（复用 TitleGenerator 的字符上限裁剪口径） */
function allUserText(
  session: { messages: Message[] } | undefined
): string | undefined {
  if (!session) return undefined;
  const parts = session.messages
    .filter((m) => m.role === 'user')
    .map((m) => messagePlainText(m))
    .filter((text): text is string => Boolean(text));
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/** #1988：取最后一条非空助手回复 */
function lastAssistantText(
  session: { messages: Message[] } | undefined
): string | undefined {
  if (!session) return undefined;
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const message = session.messages[i];
    if (message?.role !== 'assistant') continue;
    const text = messagePlainText(message);
    if (text) return text;
  }
  return undefined;
}

/**
 * B4（2026-10-05）：宿主依赖（全 getter，零初始化顺序陷阱）。
 */
export interface SessionTitlingDeps {
  getChatManager: () => RuntimeChatManagerRef;
}

/**
 * B4（2026-10-05）：标题 / 元数据 / 执行阶段追踪（会话标题分级锁 / 占位与精化 / 元数据更新 /
 * per-session 执行阶段追踪器）。
 */
export interface SessionTitleAttribution {
  messageSeqs?: number[];
  model?: string;
  providerId?: string;
  route?: string;
}

/** 2026-12-25：从会话首条 user/assistant 消息与 metadata 提取标题归因（未知不造值） */
export function collectSessionTitleAttribution(
  session: unknown
): SessionTitleAttribution {
  if (!session || typeof session !== 'object') return {};
  const record = session as {
    metadata?: Record<string, unknown>;
    messages?: Array<{ role?: string; lastEventSeq?: unknown }>;
  };
  const seqs: number[] = [];
  const messages = Array.isArray(record.messages) ? record.messages : [];
  const firstUser = messages.find((m) => m.role === 'user');
  const firstAssistant = messages.find((m) => m.role === 'assistant');
  for (const message of [firstUser, firstAssistant]) {
    const seq = message?.lastEventSeq;
    if (
      typeof seq === 'number' &&
      Number.isInteger(seq) &&
      seq > 0 &&
      !seqs.includes(seq)
    ) {
      seqs.push(seq);
    }
  }
  const metadata = record.metadata ?? {};
  const model =
    typeof metadata.model === 'string' && metadata.model.length > 0
      ? metadata.model
      : undefined;
  const providerId =
    typeof metadata.providerId === 'string' && metadata.providerId.length > 0
      ? metadata.providerId
      : undefined;
  const route =
    typeof metadata.route === 'string' && metadata.route.length > 0
      ? metadata.route
      : undefined;
  return {
    ...(seqs.length > 0 ? { messageSeqs: seqs } : {}),
    ...(model ? { model } : {}),
    ...(providerId ? { providerId } : {}),
    ...(route ? { route } : {}),
  };
}

function applySessionMetaTailFields(
  metadata: Record<string, unknown>,
  meta: Record<string, unknown>
): void {
  // #2836：项目作用域字段支持 null 清除（项目删除后会话 detach）
  for (const key of ['workspaceId', 'projectId', 'moduleType'] as const) {
    if (meta[key] === undefined) continue;
    if (meta[key] === null) delete metadata[key];
    else metadata[key] = meta[key];
  }
  if (meta.autonomy !== undefined) metadata.autonomy = meta.autonomy;
  if (meta.toolProfile !== undefined) metadata.toolProfile = meta.toolProfile;
  if (meta.approvalMode !== undefined)
    metadata.approvalMode = meta.approvalMode;
  if (meta.sandboxPermissionLevel !== undefined)
    metadata.sandboxPermissionLevel = meta.sandboxPermissionLevel;
  // P1（2026-11-04）：权限模式（`null` ⇒ 删除键 ⇒ 判定回退进程默认档）
  if (meta.permissionMode === null) delete metadata.permission_mode;
  else if (meta.permissionMode !== undefined)
    metadata.permission_mode = meta.permissionMode;
  // §九（2026-11-03）：项目重新定位 ⇒ 会话跟随新路径（**不**计入 hasMetaField，
  // 避免一次批量修复把几十个会话的 updatedAt 全部顶到列表最前）
  // 2026-12-05：`null` = 清除会话覆盖（回落到 projectId / 裸会话兜底）
  if (meta.workspacePath === null) delete metadata.workspacePath;
  else if (meta.workspacePath !== undefined)
    metadata.workspacePath = meta.workspacePath;
  if (meta.lastReadSeq !== undefined) metadata.lastReadSeq = meta.lastReadSeq;
  if (meta.lastReadAt !== undefined) metadata.lastReadAt = meta.lastReadAt;
  if (meta.archivedAt === null) delete metadata.archivedAt;
  else if (meta.archivedAt !== undefined) metadata.archivedAt = meta.archivedAt;
  if (meta.section === null) delete metadata.section;
  else if (meta.section !== undefined) metadata.section = meta.section;
  if (meta.attachments === null) delete metadata.attachments;
  else if (meta.attachments !== undefined)
    metadata.attachments = meta.attachments;
  if (meta.autoResumeMode !== undefined)
    metadata.autoResumeMode = meta.autoResumeMode;
  if (meta.autoResumeAttempts !== undefined)
    metadata.autoResumeAttempts = meta.autoResumeAttempts;
  if (meta.autoResumeLastAttemptAt !== undefined)
    metadata.autoResumeLastAttemptAt = meta.autoResumeLastAttemptAt;
  if (meta.autoResumeSettled !== undefined)
    metadata.autoResumeSettled = meta.autoResumeSettled;
}
export class SessionTitling {
  constructor(private readonly deps: SessionTitlingDeps) {}

  /**
   * E-1 接入（2026-08-23）：per-session 执行阶段追踪器
   * 工具完成自动记录交付物 → 流结束时 buildDeliverableData 发射 deliverable chunk + 写事件。
   */
  private readonly _executionPhaseTrackers = new Map<
    string,
    ExecutionPhaseTracker
  >();

  /**
   * 重命名会话标题
   *
   * E-3（2026-08-23，方案 D2-B）：来源区分 + titleStage
   * - source='user' → 用户手动改名 → titleStage='manual'（preliminary/final 均不覆盖）
   * - source='ai' → AI 精化完成 → titleStage='final'（不再覆盖）
   * 存量 titleAutoGenerated=true → 一并迁移为 final。
   */
  async renameSession(
    sessionId: string,
    title: string,
    source: 'user' | 'ai' = 'user',
    attribution?: SessionTitleAttribution
  ): Promise<void> {
    const stage: 'manual' | 'final' = source === 'user' ? 'manual' : 'final';
    // 方案 A（2026-09-15）：终态（manual/final）置单向锁，永不回退；占位绝不置锁。
    // 方案 B（修 2.7）：同步 metadata.title；备份原始值到 titleOriginal 供回滚（P1-1）。
    const current = this.deps
      .getChatManager()
      .getSessions()
      .find((s) => s.id === sessionId);
    const curMeta = current?.metadata as Record<string, unknown> | undefined;
    const metadataPatch: Record<string, unknown> = {
      titleStage: stage,
      // 存量兼容：同步保留旧标记，避免旧判断路径误覆盖
      titleAutoGenerated: true,
      titleLocked: true,
      title,
    };
    if (curMeta?.title != null && !curMeta.titleOriginal) {
      metadataPatch.titleOriginal = curMeta.title;
    }
    // 更新内存中的会话标题
    const session = current;
    if (session) {
      session.title = title;
      session.metadata = { ...session.metadata, ...metadataPatch };
    } else {
      logger.warn(
        `renameSession: 会话 ${sessionId} 不在内存中，仅持久化到存储`,
        { sessionId, title, source }
      );
    }

    // 持久化标题变更到存储
    let persistedFound = Boolean(current);
    try {
      const gateway = this.deps.getChatManager().getSessionGateway();
      if (gateway) {
        const storedSession = await gateway.getSession(sessionId);
        if (storedSession) {
          persistedFound = true;
          if (
            !(metadataPatch.titleOriginal as unknown) &&
            (storedSession.metadata as Record<string, unknown> | undefined)
              ?.title != null
          ) {
            metadataPatch.titleOriginal = (
              storedSession.metadata as Record<string, unknown>
            ).title;
          }
          storedSession.title = title;
          storedSession.metadata = {
            ...storedSession.metadata,
            ...metadataPatch,
          };
          await gateway.updateSession(storedSession);
        } else {
          logger.warn(
            `renameSession: 会话 ${sessionId} 不在存储中，持久化被跳过`,
            { sessionId, title }
          );
        }
      }
    } catch (e) {
      await handleError(e, {
        module: 'runtime:api',
        action: 'persist_session_title',
        context: { sessionId },
      });
    }

    // SESS-13（2026-12-20）：内存与存储均不存在 ⇒ 不得广播/落标题事件（此前照常广播假成功）
    if (!persistedFound) {
      logger.warn(`renameSession: 会话 ${sessionId} 不存在，跳过广播与事件`, {
        sessionId,
        title,
      });
      return;
    }

    // 广播事件通知前端更新左侧会话列表
    const { broadcastEvent } =
      await import('@openliri/infra/utils/eventBroadcast');
    broadcastEvent('session:renamed', { id: sessionId, title });
    // D5（2026-08-24）：标题事件化——追加 session/title 事件（回放/审计轨迹）
    await this._appendTitleEvent(
      sessionId,
      title,
      source === 'user' ? 'manual' : 'final',
      attribution
    );
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：设置占位标题（preliminary，不调 LLM）
   *
   * 发消息时（LLM 调用前）立即调用，用户可立即看到新标题；
   * 回复完成后由 autoGenerateTitle 用 LLM 精化覆盖（若未变 manual/final）。
   */
  async setPreliminaryTitle(sessionId: string, title: string): Promise<void> {
    // 方案 A（2026-09-15）：
    //  - 分级锁：终态(tileLocked)拒绝被占位覆盖；占位绝不置锁。
    //  - P0-1：仅首轮（roundCount===0）允许写占位，标题一旦可读/已多轮绝不覆盖。
    //    这同时修复 2.8（崩溃停在 preliminary 的会话后续轮不再改写标题）。
    //  - P1-2：写入前原子复查以磁盘为准（gateway.getSession），对抗多端内存陈旧。
    const current = this.deps
      .getChatManager()
      .getSessions()
      .find((s) => s.id === sessionId);
    const curMeta = current?.metadata as Record<string, unknown> | undefined;
    if (curMeta?.titleLocked === true) return;
    if (((curMeta?.roundCount as number | undefined) ?? 0) > 0) return;

    const metadataPatch: Record<string, unknown> = {
      titleStage: 'preliminary',
      // 方案 B（修 2.7）：占位标题同样同步 metadata.title
      title,
    };
    if (curMeta?.title != null && !curMeta.titleOriginal) {
      metadataPatch.titleOriginal = curMeta.title;
    }

    // 持久化（含写入前原子复查）
    try {
      const gateway = this.deps.getChatManager().getSessionGateway();
      if (gateway) {
        const storedSession = await gateway.getSession(sessionId);
        if (storedSession) {
          const storedMeta = storedSession.metadata as
            | Record<string, unknown>
            | undefined;
          if (storedMeta?.titleLocked === true) return;
          if (((storedMeta?.roundCount as number | undefined) ?? 0) > 0) return;
          if (
            !(metadataPatch.titleOriginal as unknown) &&
            storedMeta?.title != null
          ) {
            metadataPatch.titleOriginal = storedMeta.title;
          }
          storedSession.title = title;
          storedSession.metadata = {
            ...storedSession.metadata,
            ...metadataPatch,
          };
          await gateway.updateSession(storedSession);
        }
      }
    } catch (e) {
      await handleError(e, {
        module: 'runtime:api',
        action: 'persist_preliminary_title',
        context: { sessionId },
      });
    }
    // 内存（与磁盘一致；持久化失败时仅更新内存，广播仍发生，保持旧语义）
    if (current) {
      current.title = title;
      current.metadata = { ...current.metadata, ...metadataPatch };
    }
    // 广播
    const { broadcastEvent } =
      await import('@openliri/infra/utils/eventBroadcast');
    broadcastEvent('session:renamed', { id: sessionId, title });
    // D5（2026-08-24）：标题事件化——占位标题追加 session/title 事件
    await this._appendTitleEvent(sessionId, title, 'preliminary');
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：占位标题清洗截断
   *
   * 去除首尾空白/常见敏感前缀，超 30 字截断加省略号；清洗后为空 → '新对话'。
   */
  public sanitizePlaceholderTitle(raw: string): string {
    let text = (raw ?? '')
      .trim()
      .replace(/^[#>*\- ]+/, '')
      .trim();
    if (!text) return '新对话';
    if (text.length > 30) {
      text = text.slice(0, 30) + '…';
    }
    return text;
  }

  /**
   * E-1 接入（2026-08-23）：获取 per-session 执行阶段追踪器（懒创建）
   */
  public getExecutionPhaseTracker(sessionId: string): ExecutionPhaseTracker {
    let tracker = this._executionPhaseTrackers.get(sessionId);
    if (!tracker) {
      tracker = new ExecutionPhaseTracker(sessionId, () => {
        // 阶段事件由流式 progress/execution_phase 通道推送，此处不额外处理
      });
      this._executionPhaseTrackers.set(sessionId, tracker);
    }
    return tracker;
  }

  /**
   * D-LIFE（2026-09-17）：会话删除 → 释放其执行阶段追踪器（防 per-session Map 永久驻留）
   */
  public deleteTracker(sessionId: string): void {
    this._executionPhaseTrackers.delete(sessionId);
  }

  /**
   * D-LIFE（2026-09-17）：清空会话 → 同步释放全部执行阶段追踪器
   */
  public clearTrackers(): void {
    this._executionPhaseTrackers.clear();
  }

  /**
   * T-1 修复（2026-08-23）：标题精化 in-flight 标记——首轮精化进行中（LLM 生成耗时
   * 2~30s）拒绝后续占位/精化，防止"非首轮标题被下一轮覆盖"竞态。精化完成/失败后
   * 由 autoGenerateTitle 删除。见 dev_docs/20260823/会话标题生成问题-排查报告-20260823.md。
   */
  private readonly _titleInFlight = new Set<string>();

  /**
   * E-3（2026-08-23，方案 D2-B）：是否需要生成/精化标题
   *
   * 返回 false 的条件：titleStage=final/manual，或存量 titleAutoGenerated=true（视为 final）。
   */
  public shouldAutoTitle(sessionId: string): boolean {
    // T-1 修复：精化 in-flight 期间不触发占位/新精化（竞态守卫）
    if (this._titleInFlight.has(sessionId)) return false;
    const session = this.deps
      .getChatManager()
      .getSessions()
      .find((s) => s.id === sessionId);
    if (!session) return false;
    const meta = session.metadata as Record<string, unknown> | undefined;
    // #1988：all-prompts 策略允许对 AI final 标题随新提示词刷新，但永不覆盖 manual 用户标题
    if (isAutoTitleAllPromptsEnabled(session)) {
      return meta?.titleStage !== 'manual';
    }
    // 方案 A：终态单向锁（titleLocked）优先放行即拒绝——占位/精化都不再改写
    if (meta?.titleLocked === true) return false;
    const stage = meta?.titleStage;
    if (stage === 'final' || stage === 'manual') return false;
    // 存量迁移：titleAutoGenerated=true 且无 titleStage → 视为 final
    if (stage === undefined && meta?.titleAutoGenerated === true) return false;
    return true;
  }

  /**
   * D5（2026-08-24）：追加 session/title 事件（标题事件化，log-only 回放审计）。
   *
   * 与 metadata.titleStage 快照双写：运行时读取仍走 metadata（性能），
   * 事件提供完整标题变更轨迹（对齐 deepseek-harness session/title）。
   * 写事件失败不阻断标题主流程（fire-and-forget + catch）。
   */
  private async _appendTitleEvent(
    sessionId: string,
    title: string,
    source: 'preliminary' | 'final' | 'manual',
    attribution?: SessionTitleAttribution
  ): Promise<void> {
    try {
      const data: Record<string, unknown> = { title, source };
      if (attribution?.messageSeqs && attribution.messageSeqs.length > 0) {
        data.messageSeqs = attribution.messageSeqs;
      }
      if (attribution?.model) data.model = attribution.model;
      if (attribution?.providerId) data.providerId = attribution.providerId;
      if (attribution?.route) data.route = attribution.route;
      await this.deps.getChatManager().appendStreamEvent(sessionId, {
        type: 'session/title',
        // seq 0 ⇒ 交 `EventLog.append` 在 mutex 内原子分配（标题写入是后台异步，
        // 与用户轮次写者并发，tail+1 会撞号被幂等丢弃）
        seq: 0,
        time: Date.now(),
        sessionId,
        data,
      } as LiriEvent);
    } catch (e) {
      logger.debug('session/title 事件写入失败（不影响标题主流程）', {
        sessionId,
        title,
        source,
        error: String(e),
      });
    }
  }

  /** #1618：追加 plan/artifact 事件（log-only；失败不阻断元数据写入） */
  private async _appendPlanArtifactEvent(
    sessionId: string,
    data: {
      action: 'submitted' | 'approved' | 'revision_requested' | 'rejected';
      planId: string;
      revision: number;
      status: 'pending_review' | 'revision_requested' | 'rejected' | 'approved';
      title?: string;
      feedback?: string;
      rejectionReason?: string;
    }
  ): Promise<void> {
    try {
      const chatManager = this.deps.getChatManager();
      if (typeof chatManager.appendStreamEvent !== 'function') return;
      await chatManager.appendStreamEvent(sessionId, {
        type: 'plan/artifact',
        schemaVersion: 1,
        seq: 0,
        time: Date.now(),
        sessionId,
        data: { ...data, at: Date.now() },
      } as LiriEvent);
    } catch (e) {
      logger.debug('plan/artifact 事件写入失败（不阻断元数据更新）', {
        sessionId,
        error: String(e),
      });
    }
  }

  /** #1618：追加 workMode 切换事件（log-only；失败不阻断元数据写入） */
  private async _appendWorkModeChangedEvent(
    sessionId: string,
    workMode: 'plan' | 'do',
    previous?: string
  ): Promise<void> {
    try {
      const chatManager = this.deps.getChatManager();
      if (typeof chatManager.appendStreamEvent !== 'function') return;
      await chatManager.appendStreamEvent(sessionId, {
        type: 'session/work_mode_changed',
        schemaVersion: 1,
        seq: 0,
        time: Date.now(),
        sessionId,
        data: {
          workMode,
          ...(previous === 'plan' || previous === 'do' ? { previous } : {}),
          at: Date.now(),
        },
      } as LiriEvent);
    } catch (e) {
      logger.debug(
        'session/work_mode_changed 事件写入失败（不阻断元数据更新）',
        {
          sessionId,
          error: String(e),
        }
      );
    }
  }

  /**
   * 更新会话元数据（模型绑定、工作空间等）
   */
  async updateSessionMeta(
    sessionId: string,
    meta: {
      model?: string;
      workspaceId?: string | null;
      projectId?: string | null;
      moduleType?: string | null;
      providerId?: string;
      tasksOverride?: Record<string, string>;
      pinned?: boolean;
      /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`；输入区开关写入） */
      workMode?: 'plan' | 'do';
      /** #1618：对当前计划产物请求修订（写入 feedback 并置 revision_requested） */
      planRevisionFeedback?: string;
      /** #1618：明确拒绝当前计划产物（写入 rejectionReason 并置 rejected；空串拒绝） */
      planRejectionReason?: string;
      /** B1（2026-11-09）：会话自主度（`demand` = 许愿式；缺省 === interactive） */
      autonomy?: 'interactive' | 'demand';
      /** P4b（2026-10-16）：会话级工具 profile 能力标签（`media` / `coding` 等）⇒ 追加对应工具类别 */
      toolProfile?: string[];
      /** PR-3（2026-10-23）：会话级审批模式（`auto-local` = 只读 + 工作区内本地写自动执行） */
      approvalMode?: 'ask' | 'auto-local';
      /** 2026-12-19（P0 默认安全）：会话级沙箱权限位（三档 preset 写入） */
      sandboxPermissionLevel?: 'readonly' | 'standard' | 'full';
      /**
       * P1（2026-11-04）：会话级**权限模式**（UI 第三层；9 档白名单）。
       * `null` ⇒ 清除会话覆盖、跟随进程默认档（`PERMISSION_MODE`）。
       */
      permissionMode?: PermissionMode | null;
      /** §九（2026-11-03）：项目重新定位时同步会话工作区（绝对路径）；`null` = 清除会话覆盖 */
      workspacePath?: string | null;
      lastReadSeq?: number;
      lastReadAt?: number;
      archivedAt?: string | null;
      /** 2026-12-25：会话分区标签；null 清除（不 touch updatedAt） */
      section?: string | null;
      /** 2026-12-25：乐观并发期望的 metadataRevision；不匹配抛冲突且不落盘 */
      expectedMetadataRevision?: number;
      /** 2026-12-25：会话级附件成员；null 清除 */
      attachments?:
        | import('@modules/session/kernel/SessionAttachments').SessionAttachment[]
        | null;
      /** 2026-12-25：崩溃恢复策略（resume|ask|off） */
      autoResumeMode?: 'resume' | 'ask' | 'off';
      autoResumeAttempts?: number;
      autoResumeLastAttemptAt?: number;
      autoResumeSettled?: boolean;
    }
  ): Promise<void> {
    // 2026-11-11：自主度 × 权限档一致性 —— **写入口唯一拦截点**，且必须早于任何
    // 内存 / 落盘写入（校验失败不得留下半写状态）。只在本请求确实要改这两个字段时
    // 校验：仅改 model / pinned 等字段不受历史脏组合影响。
    if (meta.autonomy !== undefined || meta.permissionMode !== undefined) {
      const memorySession = this.deps
        .getChatManager()
        .getSessions()
        .find((s) => s.id === sessionId);
      let currentMeta = memorySession?.metadata as
        | Record<string, unknown>
        | undefined;
      if (!currentMeta) {
        // 会话未载入内存：读持久层同一份 metadata（冷会话首写）
        const gateway = this.deps.getChatManager().getSessionGateway();
        const stored = gateway ? await gateway.getSession(sessionId) : null;
        currentMeta = stored?.metadata as Record<string, unknown> | undefined;
      }
      assertCoherentAutonomyPermission({
        currentAutonomy: currentMeta?.autonomy,
        currentPermissionMode: currentMeta?.permission_mode,
        nextAutonomy: meta.autonomy,
        nextPermissionMode: meta.permissionMode,
      });
    }

    const memorySessionForRevision = this.deps
      .getChatManager()
      .getSessions()
      .find((s) => s.id === sessionId);
    let currentRevision: number | undefined = memorySessionForRevision
      ? readMetadataRevision(memorySessionForRevision.metadata)
      : undefined;
    if (
      meta.expectedMetadataRevision !== undefined &&
      currentRevision === undefined
    ) {
      const gateway = this.deps.getChatManager().getSessionGateway();
      const stored = gateway ? await gateway.getSession(sessionId) : null;
      currentRevision = readMetadataRevision(stored?.metadata);
    }
    if (meta.expectedMetadataRevision !== undefined) {
      assertMetadataRevision(
        meta.expectedMetadataRevision,
        currentRevision ?? 0,
        sessionId
      );
    }

    // 2026-12-27 Issue #1307：空 metadata 更新（仅 expectedMetadataRevision 或 {}）
    // 不得提升 metadataRevision / 写盘 / touch updatedAt；expected 失配仍在校验处抛错。
    const hasAnyUpdateField = Object.entries(meta).some(
      ([key, value]) =>
        key !== 'expectedMetadataRevision' && value !== undefined
    );
    if (!hasAnyUpdateField) return;

    // M1-T1.3（2026-08-31）：pinned 仅改列表分组标记，**不 touch updatedAt**——
    // 对齐 openworker conversations.py set_flags 语义：置顶/取消置顶不应导致
    // 会话在列表中因"最近更新"而重排（标题自动生成同理，由 rename 路径单独控制）。
    // 2026-10-04：workMode 属"配置类"字段（同 model/workspaceId/tasksOverride），
    // 计入 hasMetaField → 会 touch updatedAt。
    // P4b（2026-10-16）：toolProfile 同属"配置类"字段（会改变后续轮次的可见工具面）。
    const hasMetaField =
      meta.model !== undefined ||
      meta.workspaceId !== undefined ||
      meta.projectId !== undefined ||
      meta.moduleType !== undefined ||
      meta.providerId !== undefined ||
      meta.tasksOverride !== undefined ||
      meta.workMode !== undefined ||
      meta.planRevisionFeedback !== undefined ||
      meta.planRejectionReason !== undefined ||
      // B1（2026-11-09）：自主度属"配置类"字段（改变后续轮次的执行契约）
      meta.autonomy !== undefined ||
      meta.toolProfile !== undefined ||
      // PR-3：审批模式属"配置类"字段（改变后续轮次的授权行为）
      meta.approvalMode !== undefined ||
      // 2026-12-19（P0 默认安全）：会话沙箱权限位同属配置类
      meta.sandboxPermissionLevel !== undefined ||
      // P1（2026-11-04）：权限模式同属配置类（null = 清除覆盖，也算一次配置变更）
      meta.permissionMode !== undefined ||
      meta.attachments !== undefined ||
      meta.autoResumeMode !== undefined;
    const shouldTouchUpdatedAt = hasMetaField;

    let workModeEvent: { previous?: string; next: 'plan' | 'do' } | undefined;
    let planArtifactEvent:
      | {
          action: 'submitted' | 'approved' | 'revision_requested' | 'rejected';
          planId: string;
          revision: number;
          status:
            | 'pending_review'
            | 'revision_requested'
            | 'rejected'
            | 'approved';
          title?: string;
          feedback?: string;
          rejectionReason?: string;
        }
      | undefined;

    const toArtifactEvent = (
      action: 'approved' | 'revision_requested' | 'rejected',
      artifact: ReturnType<typeof resolvePlanArtifactFromMetadata>
    ): typeof planArtifactEvent => {
      if (!artifact) return undefined;
      return {
        action,
        planId: artifact.id,
        revision: artifact.revision,
        status: artifact.status,
        ...(artifact.title !== undefined ? { title: artifact.title } : {}),
        ...(artifact.feedback !== undefined
          ? { feedback: artifact.feedback }
          : {}),
        ...(artifact.rejectionReason !== undefined
          ? { rejectionReason: artifact.rejectionReason }
          : {}),
      };
    };

    // 1. 更新内存中的会话 metadata
    const session = this.deps
      .getChatManager()
      .getSessions()
      .find((s) => s.id === sessionId);
    // #2382：持久化失败时回滚内存 metadata，并向调用方传播失败
    const previousMetadataSnapshot = session
      ? structuredClone(session.metadata)
      : undefined;
    const previousUpdatedAtSnapshot = session?.updatedAt;
    let nextRevision: number | undefined;
    if (session) {
      const previousWorkMode =
        typeof session.metadata.workMode === 'string'
          ? session.metadata.workMode
          : undefined;
      const base = readMetadataRevision(session.metadata);
      nextRevision = nextMetadataRevision(base);
      session.metadata.metadataRevision = nextRevision;
      if (meta.model !== undefined) session.metadata.model = meta.model;
      if (meta.providerId !== undefined)
        session.metadata.providerId = meta.providerId;
      if (meta.tasksOverride !== undefined)
        session.metadata.tasksOverride = meta.tasksOverride;
      if (meta.pinned !== undefined) session.metadata.pinned = meta.pinned;
      if (meta.workMode !== undefined) {
        session.metadata.workMode = meta.workMode;
        if (previousWorkMode !== meta.workMode) {
          workModeEvent = { previous: previousWorkMode, next: meta.workMode };
        }
      }
      if (meta.workMode === 'do') {
        const approved = applyPlanArtifactApproval(
          session.metadata as unknown as Record<string, unknown>
        );
        if (approved) {
          planArtifactEvent = toArtifactEvent(
            'approved',
            resolvePlanArtifactFromMetadata(session.metadata)
          );
        }
      }
      if (meta.planRevisionFeedback !== undefined) {
        const requested = requestPlanArtifactRevision(
          session.metadata as unknown as Record<string, unknown>,
          meta.planRevisionFeedback
        );
        if (requested) {
          planArtifactEvent = toArtifactEvent(
            'revision_requested',
            resolvePlanArtifactFromMetadata(session.metadata)
          );
        }
      }
      if (meta.planRejectionReason !== undefined) {
        const rejected = rejectPlanArtifact(
          session.metadata as unknown as Record<string, unknown>,
          meta.planRejectionReason
        );
        if (rejected) {
          planArtifactEvent = toArtifactEvent(
            'rejected',
            resolvePlanArtifactFromMetadata(session.metadata)
          );
        }
      }
      applySessionMetaTailFields(
        session.metadata as unknown as Record<string, unknown>,
        meta as unknown as Record<string, unknown>
      );
      if (shouldTouchUpdatedAt) session.updatedAt = new Date();
    }

    // 2. 持久化到存储
    try {
      const gateway = this.deps.getChatManager().getSessionGateway();
      if (gateway) {
        const storedSession = await gateway.getSession(sessionId);
        if (storedSession) {
          if (meta.model !== undefined)
            storedSession.metadata.model = meta.model;
          if (meta.providerId !== undefined)
            storedSession.metadata.providerId = meta.providerId;
          if (meta.tasksOverride !== undefined)
            storedSession.metadata.tasksOverride = meta.tasksOverride;
          if (meta.pinned !== undefined)
            storedSession.metadata.pinned = meta.pinned;
          if (meta.workMode !== undefined) {
            const storedPrevious =
              typeof storedSession.metadata.workMode === 'string'
                ? storedSession.metadata.workMode
                : undefined;
            storedSession.metadata.workMode = meta.workMode;
            if (!session && storedPrevious !== meta.workMode) {
              workModeEvent = { previous: storedPrevious, next: meta.workMode };
            }
          }
          if (meta.workMode === 'do') {
            const approved = applyPlanArtifactApproval(
              storedSession.metadata as unknown as Record<string, unknown>
            );
            if (!session && approved) {
              planArtifactEvent = toArtifactEvent(
                'approved',
                resolvePlanArtifactFromMetadata(storedSession.metadata)
              );
            }
          }
          if (meta.planRevisionFeedback !== undefined) {
            const requested = requestPlanArtifactRevision(
              storedSession.metadata as unknown as Record<string, unknown>,
              meta.planRevisionFeedback
            );
            if (!session && requested) {
              planArtifactEvent = toArtifactEvent(
                'revision_requested',
                resolvePlanArtifactFromMetadata(storedSession.metadata)
              );
            }
          }
          if (meta.planRejectionReason !== undefined) {
            const rejected = rejectPlanArtifact(
              storedSession.metadata as unknown as Record<string, unknown>,
              meta.planRejectionReason
            );
            if (!session && rejected) {
              planArtifactEvent = toArtifactEvent(
                'rejected',
                resolvePlanArtifactFromMetadata(storedSession.metadata)
              );
            }
          }
          applySessionMetaTailFields(
            storedSession.metadata as unknown as Record<string, unknown>,
            meta as unknown as Record<string, unknown>
          );
          if (
            meta.expectedMetadataRevision !== undefined &&
            nextRevision === undefined
          ) {
            assertMetadataRevision(
              meta.expectedMetadataRevision,
              readMetadataRevision(storedSession.metadata),
              sessionId
            );
          }
          storedSession.metadata.metadataRevision =
            nextRevision ??
            nextMetadataRevision(readMetadataRevision(storedSession.metadata));
          if (
            (typeof storedSession.title !== 'string' ||
              !storedSession.title.trim()) &&
            typeof (storedSession.metadata as { title?: unknown }).title ===
              'string'
          ) {
            const metaTitle = (storedSession.metadata as { title: string })
              .title;
            if (metaTitle.trim()) storedSession.title = metaTitle;
          }
          await gateway.updateSession(storedSession);
        }
      }
      // #1618：模式切换 / 计划审阅状态变化落可回放事件（log-only）
      if (workModeEvent) {
        await this._appendWorkModeChangedEvent(
          sessionId,
          workModeEvent.next,
          workModeEvent.previous
        );
      }
      if (planArtifactEvent) {
        await this._appendPlanArtifactEvent(sessionId, planArtifactEvent);
      }
    } catch (e) {
      if (session && previousMetadataSnapshot !== undefined) {
        session.metadata = previousMetadataSnapshot as typeof session.metadata;
        if (previousUpdatedAtSnapshot !== undefined) {
          session.updatedAt = previousUpdatedAtSnapshot;
        }
      }
      if (e instanceof SessionMetadataConflictError) throw e;
      await handleError(e, {
        module: 'runtime:api',
        action: 'update_session_meta',
        context: { sessionId },
      });
      throw e;
    }
  }

  async generateSessionTitle(
    sessionId: string,
    userMessage: string,
    assistantResponse: string
  ): Promise<string | null> {
    try {
      // 子批 F `runtime -> agent` 收口：唯一取用点；P39（2026-11-06）改为注入端口
      // （包内不再直连 `@modules/agent`，未注册时按「标题生成不可用」降级）。
      const titleGenerator = getRuntimeTitleGenerator();
      if (!titleGenerator) {
        logger.warning('标题生成器未注册（保留占位标题）', { sessionId });
        return null;
      }
      const title = await titleGenerator.generateTitle(
        userMessage,
        assistantResponse,
        async (messages) => {
          const llmClient = this.deps.getChatManager().getLLMClient() as {
            sendMessage(
              messages: unknown[],
              options?: object
            ): Promise<{ content?: string } | null | undefined>;
          };
          const response = await llmClient.sendMessage(messages, {});
          return response?.content || null;
        }
      );
      return title;
    } catch (error) {
      logger.warning('Failed to generate session title', error);
      return null;
    }
  }

  public autoGenerateTitle(
    sessionId: string,
    userMessage: string,
    assistantResponse: string
  ): void {
    // 后台 fire-and-forget：不影响流式响应速度
    setImmediate(async () => {
      // T-1 修复：精化开始前标记 in-flight（防后续占位/精化竞态覆盖）
      if (!this.shouldAutoTitle(sessionId)) {
        return;
      }
      this._titleInFlight.add(sessionId);
      try {
        // 2.1/2.8 根治（2026-09-16）：精化素材改从会话**首条**消息取，
        // 阻断"当轮消息喂 LLM → 标题跟最后一轮走"的直接机制。
        // 崩溃恢复会话（roundCount>1 仍 preliminary）同样基于首条对话精化，
        // 不再因"第 N 轮恢复触发精化"而生成第 N 轮标题。
        const session = this.deps
          .getChatManager()
          .getSessions()
          .find((s) => s.id === sessionId);
        const useAllPrompts = isAutoTitleAllPromptsEnabled(session);
        const refineUser =
          (useAllPrompts ? allUserText(session) : firstUserText(session)) ??
          userMessage;
        const refineAssistant =
          (useAllPrompts
            ? lastAssistantText(session)
            : firstAssistantText(session)) ?? assistantResponse;
        const title =
          (await this.generateSessionTitle(
            sessionId,
            refineUser,
            refineAssistant
          )) ??
          // BUG-B 修复：generateSessionTitle 内部 catch 返回 null（从不抛异常），
          // 原 catch 分支的"首条消息前 30 字符"兜底永远不会执行。
          // 降级标题直接在此生成，LLM 失败时不再停留在"新对话"。
          refineUser.slice(0, 30) + (refineUser.length > 30 ? '…' : '');
        // P3-2 修复（前端交互专项 2026-08-30）：提交前复查 titleStage——
        // shouldAutoTitle 只在生成前检查（起点），LLM 生成期间（2~30s）用户手动
        // 重命名会把 titleStage 置为 manual，此时无条件 rename 会用 AI 标题覆盖
        // 用户标题。此处复查不能用 shouldAutoTitle（自身 _titleInFlight 会自阻塞），
        // 直接读 titleStage：manual/final 均跳过 AI 提交。
        const aiSession = this.deps
          .getChatManager()
          .getSessions()
          .find((s) => s.id === sessionId);
        const aiMeta = aiSession?.metadata as
          | Record<string, unknown>
          | undefined;
        const aiStage = aiMeta?.titleStage;
        if (
          aiStage === 'manual' ||
          (!isAutoTitleAllPromptsEnabled(aiSession) &&
            (aiStage === 'final' || aiMeta?.titleLocked === true))
        ) {
          logger.info('Auto title skipped: user renamed during generation', {
            sessionId,
            stage: aiStage,
          });
          return;
        }
        // AI 精化完成 → source='ai' → titleStage='final'（不再覆盖）
        // 2026-12-25：写入标题事件来源归因（消息 seq/模型/provider，未知不造值）
        await this.renameSession(
          sessionId,
          title,
          'ai',
          collectSessionTitleAttribution(
            this.deps
              .getChatManager()
              .getSessions()
              .find((s) => s.id === sessionId)
          )
        );
        logger.info('Auto-generated session title', { sessionId, title });
      } catch (_error) {
        // 仅 renameSession 等异常走到这里（标题已保证非空），不重复兜底
        logger.debug('Auto title generation skipped', { sessionId });
      } finally {
        // T-1 修复：精化结束（成功/失败）清除 in-flight，允许后续新一轮占位/精化
        this._titleInFlight.delete(sessionId);
      }
    });
  }
}
