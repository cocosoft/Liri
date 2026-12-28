// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PdcaLaunchCoordinator —— PDCA 自动启动簇（ChatManager 拆分批 U-22/S1）
 *
 * **来源**：从 `ChatManager.ts` 外移「自动建项目 → PDCA launch → 决策轨迹落盘」整簇
 * （`_escalateToPdcaViaBareSession` / `onLongTaskSignal` / `_maybeLaunchPdca` /
 * `_persistPatternDecision` / `_persistPdcaSnapshot` / `_autoCreateProject` /
 * `_extractKeywords` / `_jaccardSimilarity`）。
 *
 * **职责（单一：把「本轮该不该起 PDCA」落成动作）**：
 *   ① 长任务信号升级（裸会话 ⇒ 建项目 ⇒ launch）
 *   ② 研究 / 验证模式分流（`selectPattern` → `instantiatePattern`）
 *   ③ 决策轨迹（SSE 事件 + `task_audit_log` + `assistant/pdca_workflow` 快照）
 *
 * **行为等价**：日志 module 名保持 `chat:manager`；launch 锁、分流顺序、`.catch` 兜底语义
 * 逐字未变（仅把 `this.` 换成注入的 deps）。
 *
 * **注入依赖**（`PdcaLaunchDeps`，全 getter/闭包 ⇒ 无字段初始化顺序陷阱）。
 */

import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { statSync } from 'node:fs';

import { getLogger } from '@openliri/infra/monitoring';
import { patternFeatureFlag, selectPattern } from '@modules/query/patterns';
import { instantiatePattern, resolveFeatureGate } from '@modules/query';
import type { ChatSession } from '@modules/session/types/session.js';
import type { LiriEvent, LiriEventData } from '@modules/session/types/events';
// 2026-11-28：决策轨迹三条链路（事件 / 审计 / 卡片快照）的类型单一来源
import type {
  PdcaLiveCore,
  PdcaLiveData,
  PdcaLiveEventType,
} from '../../tasks/PdcaLiveEvents';

import {
  hasResearchIntent,
  isConsultOnlyIntent,
  isConversationalClosing,
} from '../taskIntent';
import { shouldEscalateLongTask } from '../longTaskEscalation';
// P2-1（2026-11-28）：升级描述只取**本轮**助手正文（结构判定，见 sessionAccessors 头注）
import { lastAssistantTextInCurrentTurn } from './sessionAccessors';
import { isDemandSession } from '../autonomy';
import { createProjectStore } from '../../workspace/ProjectStore.js';
import { WorkItemStore } from '../../workspace/WorkItemStore.js';
import { resolveDataDir } from '@openliri/infra/environment';
// P3-3（2026-12-03）：影子模式冻结 PDCA 系统级续跑（只记录不执行）
import {
  isLoopShadowObserve,
  recordLoopShadow,
} from '@openliri/infra/system/loopShadow';
import { eventNotificationService } from '../services/EventNotificationService.js';
// N-4（2026-11-06）：项目沙箱与会话工具 cwd 同一事实源（裸会话不再指向不存在的默认目录）
import { resolveToolCwd } from '../services/toolCwdScope.js';
import type { PdcaLauncher } from '../launchers/PdcaLauncher';
import { recordRouteDecision } from '@openliri/infra/utils/contracts/routeDecisionRecorder';
// P2-2（2026-11-06）：项目目标摘要（短指令 ⇒ 取助手计划标题）
import { buildProjectGoalSummary } from '../launchers/planSource';
// B6（2026-11-09）：中途发言并入当前计划（设计稿 §5-1）
import { appendSupplementToSession } from '@modules/tasks';

const logger = getLogger('chat:manager');

/**
 * P2-1（2026-11-06）：会话已有**显式工作区**时返回它（绝对路径 + 真实目录）。
 *
 * 真机缺陷（`session_mw458fpp3ea32a050e`）：会话工作区 `E:\…\PY_APP`（产物 `output/tetris`），
 * 自动建项目却用默认 `~/Documents/LiriProjects/<id>` ⇒ 项目沙箱是**空目录**；前端跳转后
 * `metadata.workspacePath` 被改成空目录，模型下一轮再也找不到本轮产物。
 * 口径：只用**客户端显式选择**且**真实存在**的目录；否则回退既有默认（零行为变更）。
 */
export function resolveExistingSessionWorkspace(
  session: ChatSession
): string | undefined {
  const value = session.metadata?.workspacePath;
  if (typeof value !== 'string' || !value || !isAbsolute(value))
    return undefined;
  try {
    return statSync(value).isDirectory() ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * N-4（2026-11-06）：自动建项目的**沙箱目录** —— 与会话工具的实际 cwd 同一事实源。
 *
 * 真机缺陷（`session_mw4vwtmp38957bec2f`）：裸会话（无显式工作区）的产物落在工具 cwd，
 * 但自动建项目用的是默认 `~/Documents/LiriProjects/<id>`（`delaySandbox` ⇒ 目录从未创建）
 * ⇒ 项目是**空指向**：`sandboxPath` 不存在，`output/mario` 一件产物都进不来。
 *
 * 优先级：
 *   ① 会话显式工作区（真实目录，P2-1）；
 *   ② `resolveToolCwd()` —— 与工具执行**同一个解析器**（裸会话：开发版 = 项目根、
 *      编译版 = `<data>/workspace/sessions/<id>`，目录按需创建）。
 *
 * @param resolveCwd 仅单测注入；生产走 `resolveToolCwd`（按当前请求身份分治）
 */
export function resolveProjectSandboxPath(
  session: ChatSession,
  resolveCwd: (sessionId: string) => string | undefined = (sessionId) =>
    resolveToolCwd(undefined, undefined, { sessionId }).cwd
): { sandboxPath?: string; source: 'session-workspace' | 'tool-cwd' } {
  const explicit = resolveExistingSessionWorkspace(session);
  if (explicit) return { sandboxPath: explicit, source: 'session-workspace' };
  return { sandboxPath: resolveCwd(session.id), source: 'tool-cwd' };
}

/**
 * 项目名/描述防护（2026-10-31 P1-4）：系统提示类文本（`你是 …` / `You are …` 模板句）
 * **不得**成为项目名 —— 真机事故里垃圾项目名就是 AlwaysOn 提示词原文。
 */
const SYSTEM_PROMPT_LIKE_RE = /^\s*(你是|You are)/i;

/** 项目名最大字符数（超出截断，避免把整段提示词落库） */
const MAX_PROJECT_NAME_CHARS = 60;

/** 纯路径（Win 盘符 / UNC / POSIX 绝对路径）⇒ 无意义项目名，回退 fallback */
const PURE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s]*$/;

/** 成对括号/引号（用于安全截断：不把名字切在未闭合符号中间） */
const BRACKET_PAIRS: Record<string, string> = {
  '（': '）',
  '(': ')',
  '【': '】',
  '[': ']',
  '《': '》',
  '「': '」',
  '“': '”',
  '"': '"',
  "'": "'",
};
const CLOSER_TO_OPENER: Record<string, string> = Object.fromEntries(
  Object.entries(BRACKET_PAIRS).map(([open, close]) => [close, open])
);

/** 截断后若仍有未闭合括号/引号，回退到最早未闭合开启符之前（避免产出残缺符号） */
function trimUnclosedBrackets(text: string): string {
  const stack: Array<{ open: string; index: number }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const closerOpener = CLOSER_TO_OPENER[ch];
    if (closerOpener) {
      const top = stack[stack.length - 1];
      if (top?.open === closerOpener) stack.pop();
      else if (closerOpener === '"' || closerOpener === "'") {
        stack.push({ open: closerOpener, index: i });
      }
      continue;
    }
    if (ch in BRACKET_PAIRS) {
      // 对称引号：再次遇到同一字符视为闭合
      const top = stack[stack.length - 1];
      if (top?.open === ch && (ch === '"' || ch === "'")) stack.pop();
      else stack.push({ open: ch, index: i });
    }
  }
  if (stack.length === 0) return text;
  const earliest = Math.min(...stack.map((item) => item.index));
  return text.slice(0, earliest).trimEnd();
}

function looksLikeSystemPrompt(text: string | undefined): boolean {
  return Boolean(text && SYSTEM_PROMPT_LIKE_RE.test(text));
}

/**
 * 归一化项目名（P2-3 后端侧 + #42）：
 * - 去掉 `<system-info>` / `<snip-boundary>` 等标记片段；
 * - 去掉成对/孤立 Markdown 粗体、行内代码与代码围栏；
 * - 去掉 `【…】` 引用块（含被截断未闭合的 `【…` 尾部）；
 * - 纯路径/空/系统提示类 ⇒ 回退；连续重复短句压缩；
 * - 超长 ⇒ 按字符截断，不切在未闭合括号/引号中间（#42）。
 *
 * 导出仅供单测；业务调用仍走 `launch` 内部。
 */
export function sanitizeProjectName(
  raw: string | undefined,
  fallback: string
): string {
  const text = (raw ?? '')
    .replace(/<\/?[^>\n]{1,60}>/g, ' ')
    // 反引号用 \x60 表示，避免门禁的 JS 掩码器把字面量误判为模板串起点
    .replace(/\x60{3}[\s\S]*?\x60{3}/g, ' ')
    .replace(/\x60{3}[\s\S]*$/, ' ')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/\*\*|__/g, '')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/【[^【】]*】/g, ' ')
    .replace(/【[\s\S]*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\/]+$/, '')
    .trim();
  if (!text || looksLikeSystemPrompt(text) || PURE_PATH_RE.test(text)) {
    return fallback;
  }

  const deduped = text
    .split(' ')
    .filter((part, i, parts) => part !== parts[i - 1])
    .join(' ');
  if (deduped.length <= MAX_PROJECT_NAME_CHARS) return deduped;
  const cut = trimUnclosedBrackets(
    deduped.slice(0, MAX_PROJECT_NAME_CHARS)
  ).replace(/[\\/]+$/, '');
  return cut ? `${cut}…` : fallback;
}

/**
 * 最近一条用户消息的 id（`undefined` = 会话里没有可归属的用户请求）。
 *
 * 用于「同一请求只自动接管一次」的幂等键：id 是持久化标记，不依赖文案。
 * 导出仅供单测。
 */
export function lastUserMessageId(session: ChatSession): string | undefined {
  const messages = session.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    return typeof message.id === 'string' && message.id
      ? message.id
      : undefined;
  }
  return undefined;
}

/**
 * 启动请求类别（S1，`.trae/specs/pdca-orchestration-contract-convergence.md` §S1）。
 *
 * - `auto`：运行中长任务信号 / 回合起点的裸会话升级 —— **同一请求只放行一次**；
 * - `explicit`：用户显式触发 —— 同一指令消息只放行一次，新消息可再次启动；
 * - `resume`：系统级续跑（审批后 / 崩溃恢复）—— **不做请求幂等**，只受并发锁约束：
 *   同一计划在一次任务生命周期里本来就会被多次续跑（每次审批后一次），
 *   按 planId 记账会把第二次续跑拦死（真机审批后续跑即依赖这条路径）。
 */
export type LaunchRequestKind = 'auto' | 'explicit' | 'resume';

/** 协调器注入依赖（全 getter/闭包 ⇒ 无字段初始化顺序陷阱） */
export interface PdcaLaunchDeps {
  /** 会话级 launch 锁（宿主持有；防同会话重复卡片） */
  launchingSessions: Set<string>;
  /** PDCA launcher（惰性装配，可能为 null） */
  getPdcaLauncher: () => PdcaLauncher | null;
  /** 分流判定：PDL 快速路径门 */
  shouldUsePlanDrivenLoop: (message: string) => boolean;
  /** Code Mode 判定（长任务信号闸门） */
  shouldUseCodeMode: (message: string) => boolean;
  /** 事件写入（宿主唯一入口；`seq` 传 0 ⇒ 由 `EventLog.append` 原子分配） */
  appendStreamEvent: (sessionId: string, event: LiriEvent) => Promise<unknown>;
  /** 持久化会话 metadata（projectId 落盘） */
  persistSessionMetadata: (session: ChatSession) => Promise<void>;
  /** 最近 N 条用户文本 */
  recentUserText: (session: ChatSession, n?: number) => string;
  /**
   * BUG-A（2026-10-27）：最近一条 assistant 消息是否为「空输出兜底」投影。
   * 未注入 ⇒ 视为 false（测试替身/无 UI 场景保持旧行为）。
   */
  isLastAssistantOutputFallback?: (session: ChatSession) => boolean;
  /**
   * LRO-11（2026-10-26）：给用户一条**可见**消息（"仍在普通对话循环"等执行模式告知）。
   * 未注入 ⇒ 只记日志（测试替身/无 UI 场景保持旧行为）。
   */
  notifyUser?: (
    sessionId: string,
    text: string,
    metadata?: Record<string, unknown>
  ) => void;
  /**
   * 决策轨迹①：PDCA 实时事件广播（默认懒加载 `PdcaLiveEvents`；测试可注入）。
   * 失败不得影响另外两条链路（审计 / 聊天卡片）。
   */
  emitDecisionEvent?: (
    type: PdcaLiveEventType,
    core: PdcaLiveCore,
    data: PdcaLiveData
  ) => Promise<void>;
  /**
   * 决策轨迹②：审计库写入（默认懒加载 `sharedTaskStore`；测试可注入）。
   * 失败不得影响聊天卡片快照（2026-11-28：此前二者串在一条 `.then` 链上）。
   */
  writeDecisionAudit?: (entry: {
    taskId: string;
    eventType: string;
    oldStatus: string | null;
    newStatus: string;
    detail?: string | null;
    timestamp: number;
  }) => Promise<void>;
}

/** 决策轨迹①的默认实现：懒加载实时事件通道（失败由调用方留痕） */
async function defaultEmitDecisionEvent(
  type: PdcaLiveEventType,
  core: PdcaLiveCore,
  data: PdcaLiveData
): Promise<void> {
  const { emitPdcaLiveEvent } = await import('../../tasks/PdcaLiveEvents');
  await emitPdcaLiveEvent(type, core, data);
}

/** 决策轨迹②的默认实现：懒加载审计库（`SqliteTaskStore` 单例） */
async function defaultWriteDecisionAudit(entry: {
  taskId: string;
  eventType: string;
  oldStatus: string | null;
  newStatus: string;
  detail?: string | null;
  timestamp: number;
}): Promise<void> {
  const mod = await import('../../tasks/db/sharedTaskStore');
  const store = await mod.getSharedSqliteTaskStore();
  await store.writeAuditLogWithDetail(entry);
}

export class PdcaLaunchCoordinator {
  /** LRO-11：已提示过"仍在普通对话循环"的会话（每会话一次，防刷屏） */
  private readonly _longTaskHinted = new Set<string>();

  /**
   * 2026-12-11（S1）：**编排启动的唯一门** —— 已放行的请求记账（`<sessionId>|<kind>|<key>`）。
   *
   * 现场：同一条提问在 4 分钟内被自动接管 4 次（同一 `planId` 4 份步骤清单、4 条快照）
   * ⇒ 聊天流里同一提问下多出多张任务卡与多串输出。此前幂等只做在 `onLongTaskSignal` 一处，
   * `maybeLaunch` / 系统续跑各有一套锁 ⇒ 同一请求仍可被不同入口重复启动。
   *
   * 用持久化消息 id（而非文案）做键：同一句话可以是两个不同请求（CS02）。
   */
  private readonly _launchedRequests = new Set<string>();

  /** 启动资格判定（只读；入口据此在"建项目/分解"等副作用之前早退，不记账） */
  private _hasLaunched(
    sessionId: string,
    kind: LaunchRequestKind,
    key: string | undefined
  ): boolean {
    if (!key || kind === 'resume') return false;
    return this._launchedRequests.has(`${sessionId}|${kind}|${key}`);
  }

  /**
   * 取得启动资格：**并发锁 + 请求幂等**的唯一判定点。
   *
   * - 并发锁（`launchingSessions`）：同一会话同时只允许一个启动在途（旧语义逐字保留）；
   * - 请求幂等：`auto` / `explicit` 记账，`resume` 不记账（见 `LaunchRequestKind` 注释）。
   *
   * @returns `false` ⇒ 已有在途启动或该请求已放行过（调用方必须直接返回）
   */
  private _acquireLaunch(
    sessionId: string,
    kind: LaunchRequestKind,
    key: string | undefined
  ): boolean {
    if (this.deps.launchingSessions.has(sessionId)) return false;
    if (this._hasLaunched(sessionId, kind, key)) return false;
    this.deps.launchingSessions.add(sessionId);
    if (key && kind !== 'resume') {
      this._launchedRequests.add(`${sessionId}|${kind}|${key}`);
    }
    return true;
  }

  /** 释放启动资格（与 `_acquireLaunch` 成对；失败/成功都必须调用） */
  private _releaseLaunch(sessionId: string): void {
    this.deps.launchingSessions.delete(sessionId);
  }

  constructor(private readonly deps: PdcaLaunchDeps) {}

  /**
   * D3（2026-09-25，`.trae/specs/long-task-routing.md` §3.6）：**运行中长任务信号**触发的升级入口
   * （由 `streamMessageFlow` 在回合收尾时经 `host.onLongTaskSignal` 调用）。
   *
   * 闸门（纯判定 `shouldEscalateLongTask`，与既有裸会话分支同口径）：长任务信号 + 裸会话
   * （无 projectId/workspaceId）+ **轮次闸 ≥2 轮** + 非 Code Mode（互斥，CM-6）。
   */
  async onLongTaskSignal(
    session: ChatSession,
    fact: { pendingTodoCount: number; consumedTurns: number }
  ): Promise<void> {
    const lastUserContent = this.deps.recentUserText(session, 3);
    const userMessageCount = (
      session.messages?.filter((m) => m.role === 'user') ?? []
    ).length;
    // P2-1（2026-11-28）：升级**目标**只取最后一条用户消息 ——
    // 旧实现把最近 3 条用户话都拼进计划源，目标里混入已完成的历史请求。
    const lastUserOnly = this.deps.recentUserText(session, 1).trim();
    const shouldEscalate = shouldEscalateLongTask({
      longTask: true,
      hasProjectContext: Boolean(
        session.metadata?.projectId ?? session.metadata?.workspaceId
      ),
      codeMode: this.deps.shouldUseCodeMode(lastUserContent),
      userMessageCount,
    });
    if (!shouldEscalate) {
      logger.debug('pdca:long_task_signal_skipped', {
        sessionId: session.id,
        pendingTodoCount: fact.pendingTodoCount,
        consumedTurns: fact.consumedTurns,
        userMessageCount,
      });
      // LRO-11（2026-10-26）：**用户可见**告知"仍在普通对话循环"——此前只在日志里，
      // 用户会以为长任务已被编排接管。
      // P2（2026-12-06）：不只打印提示——给出**显式选择**（继续 / 升级 /goal / 收尾），
      // 避免用户不知道该回复什么而让长任务继续无边界空转。每会话只提示一次（防刷屏）。
      if (!this._longTaskHinted.has(session.id)) {
        this._longTaskHinted.add(session.id);
        this.deps.notifyUser?.(
          session.id,
          `🧭 检测到长任务信号（未完成待办 ${fact.pendingTodoCount} 个 / 已耗 ${fact.consumedTurns} 轮）。` +
            '本次未自动切换编排，请选择下一步：\n' +
            '- 回复「继续」：在当前对话循环继续推进；\n' +
            '- 发送 `/goal start <描述>`：改为分步执行 + 逐步验收；\n' +
            '- 回复「先收尾」：我立即汇总当前进展与未完成项。',
          { taskType: 'pdca-mode', isTaskMessage: false }
        );
      }
      return;
    }
    // 2026-12-11（S1）：同一请求只自动接管**一次**（唯一门见 `_acquireLaunch`）。
    // 现场：同一提问 4 分钟内被接管 4 次，同一 planId 写入 4 份步骤清单 ⇒ 聊天流里同一提问
    // 下多出多张任务卡与多串输出（用户读作"AI 返回了两个"）。
    const turnKey = lastUserMessageId(session);
    if (this._hasLaunched(session.id, 'auto', turnKey)) {
      logger.info('pdca:long_task_signal_skipped', {
        sessionId: session.id,
        reason: 'already_escalated_for_turn',
        userMessageId: turnKey,
        pendingTodoCount: fact.pendingTodoCount,
        consumedTurns: fact.consumedTurns,
      });
      return;
    }
    logger.info('pdca:long_task_signal_escalation', {
      sessionId: session.id,
      pendingTodoCount: fact.pendingTodoCount,
      consumedTurns: fact.consumedTurns,
      userMessageCount,
    });
    // P2-1（2026-11-28，真机 `session_mwz477wj251057474e`）：升级描述只能取**本轮**助手正文
    //（旧实现跨轮取"最近一条非空正文"，把上一轮图片解读当成"已确认的计划"并入本轮目标）。
    const assistantText = this.deps.isLastAssistantOutputFallback?.(session)
      ? ''
      : lastAssistantTextInCurrentTurn(session);
    const description = assistantText.trim() ? assistantText : lastUserOnly;
    if (!description.trim()) {
      logger.info('pdca:long_task_signal_skipped', {
        sessionId: session.id,
        reason: 'empty_description',
        pendingTodoCount: fact.pendingTodoCount,
        consumedTurns: fact.consumedTurns,
        userMessageCount,
      });
      return;
    }
    // 记账在唯一门内完成（`maybeLaunch._acquireLaunch`）：本入口只做"开工前早退"，
    // 避免在建项目/分解之后才发现请求已接管。
    await this.escalateViaBareSession({
      session,
      // BUG-A（2026-10-27）：兜底文案是**系统文案**而非模型产出 ⇒ 用用户任务原句作描述
      //（判定走结构化标记，禁止文案匹配 —— CS02）。
      assistantContent: description,
      lastUserContent: lastUserOnly,
      // LRO-11：信号已证明是长任务 ⇒ 不允许被"消息长度 ≤60"判成单步直执行
      forceDecompose: true,
    });
  }

  /**
   * B6（2026-11-09，设计稿 §5-1）：demand 会话**执行中**收到新消息 ⇒ 作为补充需求
   * 并入当前计划（不切模式、不重开任务）。
   *
   * 命中活跃编排器 ⇒ 并入 + 告知用户 + 本次 launch 直接短路；
   * 未命中（无在跑任务）⇒ 返回 false，调用方照常走既有判定（行为不变）。
   */
  private _mergeDemandSupplement(session: ChatSession): boolean {
    if (!isDemandSession(session.metadata)) return false;
    const text = this.deps.recentUserText(session, 1).trim();
    if (!text || !appendSupplementToSession(session.id, text)) return false;
    logger.info('pdca:demand_supplement_merged', {
      sessionId: session.id,
      length: text.length,
    });
    this.deps.notifyUser?.(
      session.id,
      '📎 已把这条补充需求并入当前任务，继续按原计划推进。',
      { taskType: 'pdca-mode' }
    );
    return true;
  }

  /**
   * 裸会话 ⇒ PDCA 编排升级（**单一动作入口**）：建项目 → `maybeLaunch`。
   */
  async escalateViaBareSession(params: {
    session: ChatSession;
    assistantContent: string;
    lastUserContent: string;
    /** 2026-12-06：分流判定用的本轮消息（缺省回退 lastUserContent） */
    routingUserContent?: string;
    /** LRO-11：长任务信号升级 ⇒ 强制分解 */
    forceDecompose?: boolean;
  }): Promise<void> {
    const { session, assistantContent, lastUserContent } = params;
    const routingUserContent = params.routingUserContent ?? lastUserContent;
    // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：纯咨询/讨论轮不建项目、不起编排。
    if (isConsultOnlyIntent(routingUserContent)) {
      logger.info('pdca:bare_session_escalation_skipped', {
        sessionId: session.id,
        reason: 'consult_only',
        intent: routingUserContent.slice(0, 60),
      });
      return;
    }
    // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：收尾/确认类短句不建项目、不启动编排。
    // 真机用户说"可以了，仅仅是测试验证。"后仍建项目并启动阶段链（约 10 分钟）。
    if (isConversationalClosing(routingUserContent)) {
      logger.info('pdca:bare_session_escalation_skipped', {
        sessionId: session.id,
        reason: 'conversational_closing',
        intent: routingUserContent.slice(0, 60),
      });
      return;
    }
    // P0（2026-11-24）：空描述**不得**建项目 / 建任务（真机空目标 3 阶段链事故）。
    // 放在自动建项目之前，避免留下一个无人认领的空项目。
    const description = assistantContent.trim()
      ? assistantContent
      : lastUserContent.trim();
    if (!description) {
      logger.info('pdca:bare_session_escalation_skipped', {
        sessionId: session.id,
        reason: 'empty_description',
      });
      return;
    }
    // B6：已在执行的 demand 任务 ⇒ 补充需求并入，不建新项目、不重开任务
    if (this._mergeDemandSupplement(session)) return;
    // P2-2（2026-11-06）：短指令（"按计划执行"）时项目名取助手计划的标题，
    // 避免出现「按计划直接执行 全部执行 P0-P6 …」这类拼接式项目名。
    const goalSummary = buildProjectGoalSummary(lastUserContent, description);
    const projectId = await this.autoCreateProject(session, undefined, {
      hasGoal: true,
      deliverables: 1,
      goalSummary,
    });
    if (projectId) {
      this.maybeLaunch(session, description, projectId, lastUserContent, {
        forceDecompose: params.forceDecompose,
        routingUserContent,
      });
    }
  }

  /**
   * D3 三期（2026-11-14）：**系统级续跑**既有计划。
   *
   * 与 `maybeLaunch` 的区别：不重新分解、不新建计划，直接把 `planId` 交给
   * `PlanDrivenLoop`（`opts.resumePlanId`）采纳既有计划继续执行。
   *
   * @returns 是否已交给 launcher（`false` = 未装配 launcher / 会话已有 launch 在途；
   *   `'frozen'` = 影子模式冻结，只记录不执行）
   */
  resumePlan(params: {
    sessionId: string;
    planId: string;
    /** 计划描述（作为本次 PDL 的"计划源"，用于步骤 prompt 回锚） */
    description: string;
  }): boolean | 'frozen' {
    // P3-3（2026-12-03）：影子模式**最先判定** —— 若先走装配/忙检查并返回 false，
    // recovery 会回退"消息注入"把计划继续跑起来，等于没冻结。
    if (isLoopShadowObserve()) {
      void recordLoopShadow({
        at: Date.now(),
        loopType: 'pdca',
        loopKey: params.planId,
        sessionId: params.sessionId,
        triggerKind: 'system',
        detail: { action: 'resume' },
      });
      logger.info('计划系统级续跑冻结：影子模式只记录不执行', {
        sessionId: params.sessionId,
        planId: params.planId,
      });
      return 'frozen';
    }
    const launcher = this.deps.getPdcaLauncher();
    if (!launcher) {
      logger.warn('计划系统级续跑跳过：PDCA launcher 未装配', {
        sessionId: params.sessionId,
        planId: params.planId,
      });
      return false;
    }
    // S1：续跑只受**并发锁**（`resume` 不记账）—— 审批后续跑/恢复本来就会对同一计划多次续跑
    if (!this._acquireLaunch(params.sessionId, 'resume', params.planId)) {
      logger.warn('计划系统级续跑跳过：会话已有 launch 在途', {
        sessionId: params.sessionId,
        planId: params.planId,
      });
      return false;
    }
    void launcher
      .launch(
        // projectId：启动期无请求作用域 ⇒ 空串（PDL 内部仍会用会话解析 workspaceId）
        '',
        params.description,
        params.sessionId,
        params.description,
        true,
        { resumePlanId: params.planId }
      )
      .catch((err: unknown) => {
        logger.warn('计划系统级续跑失败', {
          sessionId: params.sessionId,
          planId: params.planId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this._releaseLaunch(params.sessionId);
      });
    return true;
  }

  /**
   * P0-1（2026-09-06，A1）：PDCA launch 统一出口（同轮串联）。
   *
   * 含：会话级 launch 锁（防重复卡片）、分流决策 trace（SSE + task_audit_log）、
   * `_pdcaLauncher.launch` 双路径（PDL 快速 / 阶段链）调用。
   */
  maybeLaunch(
    session: ChatSession,
    assistantContent: string,
    projectId: string,
    lastUserContent: string | undefined,
    /** LRO-11：长任务信号升级 ⇒ 强制分解 */
    opts?: {
      forceDecompose?: boolean;
      /** 2026-12-06：分流判定用的本轮消息（缺省回退 lastUserContent） */
      routingUserContent?: string;
      /** S1：请求键（缺省 = 最后一条用户消息 id；无 id ⇒ 只受并发锁约束） */
      requestKey?: string;
      /** S1：请求类别（缺省 `auto`：同一请求只放行一次） */
      requestKind?: LaunchRequestKind;
    }
  ): void {
    const launcher = this.deps.getPdcaLauncher();
    // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：收尾/确认类短句不启动编排。
    // 描述仍可用 lastUserContent（上下文），但**分流判定**必须只读本轮消息。
    const routingText = opts?.routingUserContent ?? lastUserContent ?? '';
    if (isConversationalClosing(routingText)) {
      logger.info('pdca:launch_skip_conversational_closing', {
        sessionId: session.id,
        projectId,
        intent: routingText.slice(0, 60),
      });
      return;
    }
    // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：纯咨询/讨论轮不启动编排。
    if (isConsultOnlyIntent(routingText)) {
      logger.info('pdca:launch_skip_consult_only', {
        sessionId: session.id,
        projectId,
        intent: routingText.slice(0, 60),
      });
      return;
    }
    // P0（2026-11-24）：描述为空不得进入编排（真机空目标 3 阶段链事故）。
    // 工具型收尾的 `assistantContent` 常为 `''`（S6 既有注释），此处回退最近用户文本；
    // 两者都空 ⇒ 放弃本次 launch（不建任务、不留空项目）。
    const description = assistantContent.trim()
      ? assistantContent
      : (lastUserContent ?? '').trim();
    if (!description) {
      logger.warn('pdca:launch_skip_empty_description', {
        sessionId: session.id,
        projectId,
      });
      return;
    }
    // #1619：PDCA 入口同样落一条统一路由决策事件（source=pdca，可回放）
    void recordRouteDecision({
      sessionId: session.id,
      text: routingText,
      source: 'pdca',
    });
    // B6：已在执行的 demand 任务 ⇒ 补充需求并入，不重开任务
    if (this._mergeDemandSupplement(session)) return;
    // S1：**唯一启动门**（并发锁 + 请求幂等）。建项目/决策轨迹都发生在门之前，
    // 因此重复请求在这里被拦下时不会留下第二份项目与快照。
    const requestKey = opts?.requestKey ?? lastUserMessageId(session);
    const requestKind = opts?.requestKind ?? 'auto';
    if (!this._acquireLaunch(session.id, requestKind, requestKey)) {
      logger.warn('pdca:launch_skip_duplicate', {
        sessionId: session.id,
        projectId,
        requestKind,
        requestKey: requestKey ?? 'none',
      });
      return;
    }
    // P0-3（2026-09-06，Teamwork）：研究模式分流——研究型意图 && COMPETITIVE_STRATEGY
    // feature 开启时优先走候选生成 + 对抗评审编排（launchResearch），不占用 PDCA 阶段链；
    // 与 Code Mode 互斥（研究任务由编排直接回复，不进 code_run 沙箱）。成本门控：feature 默认关。
    //
    // A1（2026-10-01，`.trae/specs/pattern-executable-assembly.md` §3.3）：模式规则收敛到
    // `selectPattern`（单一事实源）——本层不再重述「研究 → competitive_strategy」，只
    // ① 用任务特征构造 spec ② 读装配入口标识决定去向。
    //
    // #4（2026-11-15，`.trae/specs/self-verify-turn-surface.md` §3.4）：**验证线路**（verify /
    // refine）的判定与配方应用已前移到**每轮入口**（`chat/manager/verifyRecipeTurn.ts`）——
    // 同一 `lastUserContent` ⇒ 结论相同，故本层只承担研究分流，不再重复判定/应用。
    const researchIntent = hasResearchIntent(routingText);
    const researchPattern = selectPattern({
      complexity: 'complex',
      research: researchIntent,
    });
    // A8 最后一公里（2026-10-04，`.trae/specs/pattern-assembly-runtime.md` §4.1）：
    // 装配描述不再由本层**裸读 assembler 字符串比较**，改经装配入口 `instantiatePattern`
    // 解析为可执行路由（未接线者显式 `unavailable`）。行为不变。
    const researchInstantiation = researchPattern
      ? instantiatePattern(researchPattern)
      : null;
    const patternFeature = researchPattern
      ? patternFeatureFlag(researchPattern.name)
      : undefined;
    // 2026-11-03：门控读用户设置（env 优先）—— `coreFeature` 只看 env/变体/默认，
    // 设置页写入的 `features.selfVerifyPattern` 会被忽略（死开关）。
    const patternGateEnabled = patternFeature
      ? resolveFeatureGate(patternFeature)
      : true;
    const researchMode =
      patternGateEnabled &&
      researchInstantiation?.status === 'ready' &&
      researchInstantiation.route === 'research';
    if (researchIntent) {
      this.persistPatternDecision(session.id, {
        site: 'research_dispatch',
        selected: researchPattern?.name ?? null,
        ...(researchInstantiation
          ? researchInstantiation.status === 'ready'
            ? { status: 'ready' as const, route: researchInstantiation.route }
            : { status: 'unavailable' as const }
          : {}),
        ...(patternFeature
          ? {
              featureGate: {
                flag: patternFeature,
                enabled: patternGateEnabled,
              },
            }
          : {}),
        applied: researchMode,
      }).catch((e: unknown) => {
        // @ignore-catch — 轨迹落盘失败不影响编排分流（CS03）
        logger.debug('pattern:decision_persist_failed', { error: String(e) });
      });
    }
    if (researchMode) {
      logger.info('研究模式分流（P0-3）', {
        sessionId: session.id,
        projectId,
        messagePreview: (lastUserContent || '').slice(0, 50),
      });
      this._traceDecision({
        session,
        projectId,
        decision: 'research',
        message: '研究模式：候选生成 + 对抗评审',
        reasons: ['research-intent', 'competitive-feature'],
        // 研究分流的决策轨迹不写审计库（与改动前逐字一致）
        writeAudit: false,
      });
      launcher!
        .launchResearch(projectId, description, session.id, lastUserContent)
        .catch(() => {
          /* 研究模式失败不阻塞消息流 */
        })
        .finally(() => {
          this._releaseLaunch(session.id);
        });
      return;
    }
    // P0-1（2026-11-10，demand 准入门）：demand **不再无条件**走经典阶段链。
    // B2 当初的理由是"PDL 不产出验收标准"，该缺口已由 `TaskDecomposer` 的
    // `acceptanceCriteria` + `PlanDrivenLoop` 的 fail-closed 前置补齐 ⇒ 现在与交互会话
    // 共用同一个复杂度门：简单目标走 PDL 快路径（省掉两段子 PDCA），复杂/危险才上阶段链。
    const demandMode = isDemandSession(session.metadata);
    // OBS（M3a）：分流决策 trace——记录走 PDL 快速路径还是经典阶段链
    const usePlanDriven = this.deps.shouldUsePlanDrivenLoop(routingText);
    const decisionReasons = demandMode
      ? usePlanDriven
        ? ['demand-goal', 'simple']
        : ['demand-goal', 'complex-or-dangerous']
      : usePlanDriven
        ? ['simple', 'no-dangerous-tool']
        : ['complex-or-dangerous'];
    const decisionMsg = demandMode
      ? usePlanDriven
        ? '许愿式：跳过计划待确认，快速路径执行（验收标准前置）'
        : '许愿式：跳过阶段审批，走经典 PDCA 阶段链'
      : usePlanDriven
        ? '简单任务走 PlanDrivenLoop 快速路径'
        : '复杂/危险任务走经典 PDCA 阶段链';
    this._traceDecision({
      session,
      projectId,
      decision: usePlanDriven ? 'pdl' : 'stage-chain',
      message: decisionMsg,
      reasons: decisionReasons,
      writeAudit: true,
    });
    launcher!
      .launch(
        projectId,
        description,
        session.id,
        lastUserContent || undefined,
        // S3（P1-5 §5 S3）：两层分流决策（复杂度门 + 危险工具 + message 粒度 hash 10%）
        usePlanDriven,
        // LRO-11：长任务信号升级 ⇒ 强制分解（压过消息长度门）；
        // B2（2026-11-09）：demand 会话把自主度交给启动器（阶段审批自动放行）
        { ...opts, demand: demandMode }
      )
      .catch(() => {
        /* 隐性引擎失败不阻塞消息流 */
      })
      .finally(() => {
        this._releaseLaunch(session.id);
      });
  }

  /**
   * 编排模式**决策轨迹**落 session 事件（log-only，**不入消息 surface**）。
   *
   * 与 `persistPdcaSnapshot` 同法：写入走**唯一入口** `appendStreamEvent`；`seq` 传 **0**
   * 交 `EventLog.append` 在 mutex 内原子分配（自行 `tail+1` 会与并发写者撞号，
   * 撞号按幂等丢弃 ⇒ 轨迹静默丢失；2026-11-15 修正）。
   */
  private async persistPatternDecision(
    sessionId: string,
    data: LiriEventData<'pattern/decision'>
  ): Promise<void> {
    await this.deps.appendStreamEvent(sessionId, {
      type: 'pattern/decision',
      seq: 0,
      time: Date.now(),
      sessionId,
      data,
    } as LiriEvent);
  }

  /**
   * 分流决策轨迹：**三条互不阻塞的落盘**（2026-11-28，台账「自动升级未写 pdca_workflow 快照」）。
   *
   * 此前三条链路被串成一条 `.then` 链（事件广播 → 审计库 → 聊天卡片快照），且末尾 `.catch`
   * 全静默：审计库（SQLite）写失败就**整条链中止** ⇒ 用户可见的 `pdca_workflow` 卡片静默丢失，
   * 而同一链前面的徽标/事件看起来一切正常 —— 与真机「升级成功但消息流没有卡片」的表现一致
   * （原现场日志已轮转，无法逐条复验；此处按**读码可证的耦合**解耦，并给每条链路留痕）。
   *
   * 现在三条各自独立发起、各自 `catch`：
   * ① 实时事件（前端 banner/徽标）失败 ⇒ `debug`；
   * ② 审计库失败 ⇒ `warn`（不影响卡片）；
   * ③ 聊天卡片快照失败 ⇒ `warn`（带上原因，不再无声）。
   */
  private _traceDecision(input: {
    session: ChatSession;
    projectId?: string;
    decision: 'pdl' | 'stage-chain' | 'research';
    message: string;
    reasons?: string[];
    /** 是否同时写审计库（研究分支不写，与改动前一致） */
    writeAudit: boolean;
  }): void {
    const { session, projectId, decision, message, reasons } = input;
    const core: PdcaLiveCore = {
      sessionId: session.id,
      ...(projectId ? { projectId } : {}),
    };

    // ① 实时事件：自动启动信号 + 决策轨迹（供前端 banner/徽标）
    const emitEvent = this.deps.emitDecisionEvent ?? defaultEmitDecisionEvent;
    void emitEvent('pdca:auto_launched', core, { decision, message })
      .then(() =>
        emitEvent('pdca:decision', core, {
          decision,
          message,
          ...(reasons ? { reasons } : {}),
        })
      )
      .catch((e: unknown) => {
        // @ignore-catch — 实时事件属可观测性旁路，不影响分流与卡片
        logger.debug('pdca:decision_event_failed', {
          sessionId: session.id,
          error: String(e),
        });
      });

    // ② 审计库（原 `new SqliteTaskStore()` 但从未 `init()` ⇒ 审计一直抛错，台账 D-100）
    if (input.writeAudit) {
      const writeAudit =
        this.deps.writeDecisionAudit ?? defaultWriteDecisionAudit;
      void writeAudit({
        taskId: `session:${session.id}`,
        eventType: 'pdca_decision',
        oldStatus: null,
        newStatus: decision,
        detail: JSON.stringify({
          reasons: reasons ?? [],
          message,
          projectId: projectId ?? null,
        }),
        timestamp: Date.now(),
      }).catch((e: unknown) => {
        logger.warn('pdca:decision 审计写入失败（不影响聊天卡片）', {
          sessionId: session.id,
          error: String(e),
        });
      });
    }

    // ③ 聊天卡片快照（用户可见）：独立链路，失败必须留痕
    void this.persistPdcaSnapshot(
      session,
      projectId,
      decision,
      message,
      reasons
    ).catch((e: unknown) => {
      logger.warn('pdca_workflow 快照写入失败（消息流将无卡片）', {
        sessionId: session.id,
        error: String(e),
      });
    });
  }

  /**
   * P2-A（2026-09-17）：PDCA 自动启动 → 聊天正文内嵌卡片（只存启动快照）。
   *
   * 2026-11-28：`appendStreamEvent` **不抛错**，失败以 `{ok:false, reason}` 返回 ⇒
   * 必须显式检查并留痕，否则卡片丢失仍然无声。
   */
  private async persistPdcaSnapshot(
    session: ChatSession,
    projectId: string | undefined,
    decision: 'pdl' | 'stage-chain' | 'research',
    message: string,
    reasons?: string[]
  ): Promise<void> {
    const result = await this.deps.appendStreamEvent(session.id, {
      type: 'assistant/pdca_workflow',
      seq: 0,
      time: Date.now(),
      sessionId: session.id,
      data: {
        decision,
        stage: 'plan',
        status: 'started',
        message,
        ...(projectId ? { projectId } : {}),
        ...(reasons ? { reasons } : {}),
      },
    } as LiriEvent);
    // 事件层拒绝（未知类型 / 非法载荷 / 写盘失败）以返回值表达，不抛错 ⇒ 必须检查
    const refused =
      typeof result === 'object' &&
      result !== null &&
      (result as { ok?: unknown }).ok === false;
    if (refused) {
      logger.warn('pdca_workflow 快照被事件层拒绝（消息流将无卡片）', {
        sessionId: session.id,
        decision,
        reason: (result as { reason?: unknown }).reason ?? 'no-reason',
      });
    }
  }

  /**
   * P0: 自动建项目 — 检测到 goal + deliverables 时静默创建项目。
   * 返回值 = projectId（成功新建/关联）或 null（失败）；失败仅告警，不阻塞消息流（CS03）。
   *
   * 2026-10-31 P1（会话/项目隔离缺陷 R1）：归属写入**一律带守卫**，禁止无守卫覆写。
   * 真机事故：`proj_1793402819293_54c217`（项目名 = 系统提示词原文）把 3 个不同目录的会话
   * 全部改写成同一个 projectId。守卫见下 ①-⑤。
   */
  async autoCreateProject(
    session: ChatSession,
    workspaceId: string | undefined,
    result: { hasGoal: boolean; deliverables: number; goalSummary?: string }
  ): Promise<string | null> {
    try {
      // 守卫 ①（P1-5）：无产出物 ⇒ 不建项目（避免把"只有目标"的一轮当成项目）
      if (!(result.deliverables > 0)) {
        logger.warn('P0 自动建项目跳过：本轮无产出物', {
          sessionId: session.id,
          deliverables: result.deliverables,
        });
        return null;
      }

      const dataDir = resolveDataDir();
      const workItemStore = new WorkItemStore(dataDir);
      const projectStore = createProjectStore(dataDir, workItemStore);

      // 已有归属与会话工作区（守卫用）：metadata 优先，其次调用方传入
      const existingProjectId =
        typeof session.metadata?.projectId === 'string' &&
        session.metadata.projectId.trim()
          ? session.metadata.projectId
          : undefined;
      const metadataWorkspaceId =
        typeof session.metadata?.workspaceId === 'string' &&
        session.metadata.workspaceId.trim()
          ? session.metadata.workspaceId
          : undefined;
      const bindingWorkspaceId = workspaceId ?? metadataWorkspaceId;

      // 项目名：优先使用引擎提取的 goal 摘要，否则用产出物数生成默认名
      // 守卫 ②（P1-4）：系统提示类文本（「你是 …」模板句）不得成为项目名；超长截断
      const fallbackName = `项目 ${result.deliverables} 个产出`;
      const projectName = sanitizeProjectName(result.goalSummary, fallbackName);
      const descriptionText =
        result.goalSummary && !looksLikeSystemPrompt(result.goalSummary)
          ? result.goalSummary
          : `自动创建：${result.deliverables} 个产出物`;
      const newKeywords = this.extractKeywords(projectName);
      if (newKeywords.size > 0) {
        const existingProjects = projectStore.list(
          bindingWorkspaceId ?? 'default'
        );
        const matched = existingProjects.find((p) => {
          // 2026-10-31：**名称也参与匹配** —— 原实现读 `p.description ?? p.name`，而
          // `ProjectStore.create` 的 `description` 默认是**空串**（不是 `undefined`）⇒
          // 只填了 name 的项目永远按空描述匹配（相似度恒 0），跨会话去重形同失效。
          const pKeywords = this.extractKeywords(
            `${p.name} ${p.description ?? ''}`
          );
          return this.jaccardSimilarity(newKeywords, pKeywords) >= 0.6;
        });
        if (matched) {
          // 守卫 ③（P1-2）：已有归属且与命中项不一致 ⇒ **不覆盖**，保留原归属
          if (existingProjectId && existingProjectId !== matched.id) {
            logger.warn('项目归属冲突，保留原归属', {
              sessionId: session.id,
              existing: existingProjectId,
              incoming: matched.id,
            });
            return existingProjectId;
          }
          // 守卫 ④（P1-1）：会话工作区与命中项目不一致 ⇒ 不跨工作区关联
          if (
            bindingWorkspaceId &&
            matched.workspaceId !== bindingWorkspaceId
          ) {
            logger.warn('项目归属冲突，保留原归属', {
              sessionId: session.id,
              existing: existingProjectId ?? null,
              incoming: matched.id,
              workspaceId: bindingWorkspaceId,
              projectWorkspaceId: matched.workspaceId,
            });
            return existingProjectId ?? null;
          }
          if (existingProjectId === matched.id) return existingProjectId;
          // 命中已有项目：关联 session，不新建
          if (!session.metadata) {
            (session as unknown as Record<string, unknown>).metadata = {};
          }
          session.metadata.projectId = matched.id;
          logger.info('P0 跨会话去重 — 关联到已有项目', {
            existingProjectId: matched.id,
            sessionId: session.id,
          });
          // P0-D: 持久化 projectId 到 gateway 存储，防止重启后丢失
          await this.deps.persistSessionMetadata(session);
          return matched.id;
        }
      }

      // 守卫 ⑤（P1-3）：未命中任何项目但会话已有归属 ⇒ 不新建（避免"每轮多一个项目"）
      if (existingProjectId) {
        logger.warn('已有项目归属，跳过自动新建', {
          sessionId: session.id,
          existing: existingProjectId,
        });
        return existingProjectId;
      }

      // P2-1（2026-11-06）：会话已有显式工作区 ⇒ 项目沙箱落在同一目录，
      // 避免"新项目 = 空目录 + 工作区被切走"导致本轮产物失联（真机会话实证）。
      // N-4（2026-11-06）：**裸会话**（无显式工作区）不再落到从未创建的默认目录，
      // 改用工具实际执行的 cwd（同一解析器）——否则项目是空指向、产物一件都进不来。
      const sandbox = resolveProjectSandboxPath(session);
      const project = projectStore.create({
        workspaceId: bindingWorkspaceId ?? 'default',
        name: projectName,
        description: descriptionText,
        ...(sandbox.sandboxPath ? { sandboxPath: sandbox.sandboxPath } : {}),
        delaySandbox: true,
      });

      // 关联 session 到新项目
      if (!session.metadata) {
        (session as unknown as Record<string, unknown>).metadata = {};
      }
      session.metadata.projectId = project.id;

      // P0-D: 持久化 projectId 到 gateway 存储，防止重启后丢失
      await this.deps.persistSessionMetadata(session);

      // S5b: 项目上下文文件由 ProjectStore.create() 统一写入
      // P0: 迁移已有 context/artifacts 到新项目目录
      try {
        const {
          mkdirSync,
          copyFileSync,
          existsSync: _exists,
        } = await import('fs');
        const projDir = join(dataDir, 'projects', project.id);
        mkdirSync(projDir, { recursive: true });

        // P0 context 迁移：复制 ImplicitEngineHook 已写入的 rules/artifacts
        // S2 上线前：物理复制（S2 后改为 items.db 引用）
        if (workspaceId) {
          const srcDir = join(homedir(), '.pyapp', 'projects', workspaceId);
          for (const file of ['rules.md', 'artifacts.json']) {
            const srcPath = join(srcDir, file);
            const dstPath = join(projDir, file);
            if (_exists(srcPath) && !_exists(dstPath)) {
              copyFileSync(srcPath, dstPath);
            }
          }
        }
      } catch {
        /* 写上下文文件失败不影响主流程 */
      }

      logger.info('P0 自动建项目', {
        projectId: project.id,
        sessionId: session.id,
        deliverables: result.deliverables,
        sandboxPath: project.sandboxPath,
        sandboxSource: sandbox.source,
        reusedSessionWorkspace: sandbox.source === 'session-workspace',
      });

      // P0 增强：通知前端导航到新项目
      const autoCreatedPayload = {
        projectId: project.id,
        name: project.name,
        sandboxPath: project.sandboxPath,
      };
      logger.info('P0 自动建项目事件：emitCustomEvent 发出', {
        event: 'project:auto_created',
        ...autoCreatedPayload,
      });
      eventNotificationService.emitCustomEvent(
        'project:auto_created',
        autoCreatedPayload
      );
      // P0b-3: 同步广播到全局 SSE 事件总线，前端 worktree 同步创建
      try {
        const { broadcastEvent } = await import('@modules/infrastructure');
        await broadcastEvent('project:auto_created', autoCreatedPayload);
        logger.info('P0 自动建项目事件：SSE 广播完成', autoCreatedPayload);
      } catch (e) {
        logger.warn('P0 自动建项目 SSE 广播失败', {
          error: (e as Error)?.message ?? String(e),
        });
        /* SSE 广播失败不影响主流程 */
      }
      return project.id;
    } catch (e) {
      logger.warn('P0 自动建项目失败', {
        error: (e as Error)?.message ?? String(e),
      });
      return null;
    }
  }

  /** P0 跨会话去重：提取关键词集合（归一化后分词） */
  private extractKeywords(text: string): Set<string> {
    if (!text) return new Set();
    const normalized = text
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1)
      .slice(0, 10);
    return new Set(normalized);
  }

  /** P3-2: Jaccard 相似度 — 替代精确 hash 匹配，语义相近项目可被识别 */
  private jaccardSimilarity(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 && b.size === 0) return 1;
    if (a.size === 0 || b.size === 0) return 0;
    let intersection = 0;
    for (const k of a) {
      if (b.has(k)) intersection++;
    }
    return intersection / (a.size + b.size - intersection);
  }
}
