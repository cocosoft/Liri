/**
 * 隐性引擎钩子
 *
 * 规则驱动的 post-process：分析 AI/用户消息文本，检测 Plan/Do/Check/Act 意图，
 * 自动写入项目内容存储 items.db（Plan 类上下文 / Do 类产物）。
 *
 * 触发策略：仅对"有产出意图"的消息触发（规则匹配命中），普通闲聊跳过。
 */

import { join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { isSafePathSegment, resolveDataDir } from '@openliri/infra/environment';
import { randomUUID } from 'crypto';
import type { ProjectContextType } from '@shared/types/project-context';
import { createProjectHistoryStore } from './ProjectHistoryStore';
import {
  createRequirementTracker,
  type RequirementType,
} from './RequirementTracker';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
// 2026-12-01（packages 独立化 P2）：条目存储改经**推送注入端口**（实现在 app 组合根），
// 不再 import `@modules/workspace/ProjectItemStore`（app/src）。
import {
  getProjectWorkspacePorts,
  type ProjectItemStoreLike,
} from './projectWorkspacePorts';

const logger = getLogger('project:ImplicitEngine');

/** 意图分类（架构归一 B1-B6：单一真源 re-export） */
import { type ImplicitIntent } from '@shared/types/implicit-intent';
export type { ImplicitIntent };

/** 规则匹配结果 */
export interface IntentMatch {
  intent: ImplicitIntent;
  /** 提取出的上下文类型 */
  contextType?: ProjectContextType;
  /** 提取出的内容 */
  content: string;
  /** 置信度 0-1 */
  confidence: number;
}

// ──── Plan 检测规则（通道 1：冒号/标签句式，如"目标：…"）────
const PLAN_PATTERNS: Array<{ regex: RegExp; type: ProjectContextType }> = [
  { regex: /目标[是为：:]\s*(.+)/, type: 'goal' },
  { regex: /项目目标[是为：:]\s*(.+)/, type: 'goal' },
  { regex: /核心目标[是为：:]\s*(.+)/, type: 'goal' },
  // S6（2026-09-06）：补全高频目标标签——"任务：写个xx"此前不命中 goal → Y 信号（hasGoal）漏判
  { regex: /任务[是为：:]\s*(.+)/, type: 'goal' },
  { regex: /目的[是为：:]\s*(.+)/, type: 'goal' },
  { regex: /范围[是为：:]\s*(.+)/, type: 'scope' },
  // 不包含/只做：捕获完整限定短语，保留否定/限定语义（原合并正则仅"仅限"带捕获组）
  { regex: /((?:不[包括含做]|只做)\s*[：:]?\s*.+)/, type: 'scope' },
  // 仅限：保持既有提取——仅取关键词后的内容
  { regex: /仅限[于]?\s*[：:]?\s*(\S+)/, type: 'scope' },
  { regex: /约束[是为：:]\s*(.+)/, type: 'constraint' },
  { regex: /限制[是为：:]\s*(.+)/, type: 'constraint' },
  { regex: /需求[是为：:]\s*(.+)/, type: 'requirement' },
  { regex: /知识[是为：:]\s*(.+)/, type: 'knowledge' },
];

// ──── Plan 检测规则（通道 2：词库/动词请求句式，S6 2026-09-06）────
// 无标签的明确"请求产出"句（"帮我做个记账软件"）→ goal。仅强信号动词集（与
// ChatManager taskIntent 词汇同源），闲聊/分析类动词（看看/分析/检查/修改…）不命中，
// 避免误伤（防过度设计边界：弱信号仍走 ChatManager A+B 分档，不在引擎扩逻辑）。
const GOAL_REQUEST_PATTERNS: Array<{
  regex: RegExp;
  type: ProjectContextType;
}> = [
  {
    // 前缀(请/帮我/我要…) + 可选二次求助(帮我/给我) + 强产出动词 + 对象；
    // 支持"请帮我做个xx / 帮我写个xx"，排除分析/闲聊动词（看看/分析/检查/修改…）
    regex:
      /(?:帮我|请(?:你)?|麻烦你?|我要|我想)\s*(?:帮我|给我)?\s*(?:做一个?|做|开发|编写|写|构建|搭建|实现|创建|生成|整理|设计|规划)\s*(.+)/,
    type: 'goal',
  },
];

/** Plan 规则全局化：遍历每行/多处重复标签，避免 text.match 仅取第一处 */
const PLAN_PATTERNS_GLOBAL = [...PLAN_PATTERNS, ...GOAL_REQUEST_PATTERNS].map(
  ({ regex, type }) => ({
    regex: new RegExp(
      regex.source,
      regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
    ),
    type,
  })
);

// ──── Do 检测规则 ────
const DO_PATTERNS = [
  /生成[了]?\s*(.+)/,
  /创建[了]?\s*(.+)/,
  /产出[了：:]\s*(.+)/,
  /交付[了：:]\s*(.+)/,
  /完成[了：:]\s*(.+)/,
  /已[经]?\s*实现[了：:]\s*(.+)/,
];

/** Do 规则全局化：遍历所有行/所有规则匹配，避免只取首个匹配漏掉后续产物 */
const DO_PATTERNS_GLOBAL = DO_PATTERNS.map(
  (pattern) => new RegExp(pattern.source, `${pattern.flags}g`)
);

const BACKTICK_DELIVERABLE_RE =
  /`([^`\r\n]+?\.(?:docx|pptx|pdf|html|xlsx|md|png|jpe?g|svg))`/i;
const WINDOWS_DELIVERABLE_RE =
  /([A-Za-z]:[\\/][^`（）()\r\n]*?\.(?:docx|pptx|pdf|html|xlsx|md|png|jpe?g|svg))(?![.\w/\\-])/i;
const FALLBACK_DELIVERABLE_RE =
  /([^\s`（）()]*\.(?:docx|pptx|pdf|html|xlsx|md|png|jpe?g|svg))/i;

const BACKTICK_DELIVERABLE_GLOBAL_RE = new RegExp(
  BACKTICK_DELIVERABLE_RE.source,
  'gi'
);
const WINDOWS_DELIVERABLE_GLOBAL_RE = new RegExp(
  WINDOWS_DELIVERABLE_RE.source,
  'gi'
);
const FALLBACK_DELIVERABLE_GLOBAL_RE = new RegExp(
  FALLBACK_DELIVERABLE_RE.source,
  'gi'
);

/** 提取文本中所有产物路径（保持出现顺序、去重，并避免 fallback 截断重复） */
function extractDeliverablePaths(content: string): string[] {
  const structured: Array<{ index: number; value: string }> = [];
  for (const m of content.matchAll(BACKTICK_DELIVERABLE_GLOBAL_RE)) {
    const value = m[1]?.trim();
    if (value) structured.push({ index: m.index ?? 0, value });
  }
  for (const m of content.matchAll(WINDOWS_DELIVERABLE_GLOBAL_RE)) {
    const value = m[1]?.trim();
    if (value) structured.push({ index: m.index ?? 0, value });
  }
  structured.sort((a, b) => a.index - b.index);

  const results: string[] = [];
  const push = (raw?: string): void => {
    const value = raw?.trim();
    if (value && value.length >= 3 && !results.includes(value)) {
      results.push(value);
    }
  };
  for (const item of structured) push(item.value);
  for (const m of content.matchAll(FALLBACK_DELIVERABLE_GLOBAL_RE)) {
    const value = m[1]?.trim();
    if (!value) continue;
    if (
      results.some((existing) => existing !== value && existing.includes(value))
    ) {
      continue;
    }
    push(value);
  }
  return results;
}

// ──── Check 检测规则 ────
const CHECK_PATTERNS = [/检查|验证|对照|审核|比对|核实/];

// ──── Act 检测规则 ────
const ACT_PATTERNS = [/调整|修改|改进|优化|纠正|修复/];

/** 迁移态：将本次解析出的上下文去重写入 items.db，返回实际新增条目 */
async function writeContextsToItemsDb(
  itemStore: ProjectItemStoreLike,
  projectId: string,
  contexts: Array<{ type: ProjectContextType; content: string }>
): Promise<Array<{ type: ProjectContextType; content: string }>> {
  await itemStore.initialize();
  const existingItems = await itemStore.list('context');
  const existingKeys = new Set(
    existingItems.map((i) => `${i.type ?? ''}\0${i.content}`)
  );
  const written: Array<{ type: ProjectContextType; content: string }> = [];
  for (const ctx of contexts) {
    const key = `${ctx.type}\0${ctx.content}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    await itemStore.upsert({
      id: randomUUID(),
      projectId,
      kind: 'context',
      type: ctx.type,
      title: ctx.content,
      content: ctx.content,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    written.push(ctx);
  }
  return written;
}

export class ImplicitEngineHook {
  /**
   * 分析消息文本，检测意图并提取内容
   */
  static analyze(text: string): IntentMatch[] {
    const matches: IntentMatch[] = [];

    // Plan 检测（通道 1 标签句式 + 通道 2 词库句式，S6 双通道；全局匹配多行重复标签）
    const seenPlanKeys = new Set<string>();
    for (const { regex, type } of PLAN_PATTERNS_GLOBAL) {
      for (const m of text.matchAll(regex)) {
        if (!m[1]) continue;
        const content = m[1].trim().slice(0, 200);
        // 方案七 7b：跳过明显误提取片段（如从"附件:【…】"误判出的"附件目录"）
        const key = `${type}\0${content}`;
        if (
          content.length >= 2 &&
          !/^附件|^【/.test(content) &&
          !seenPlanKeys.has(key)
        ) {
          seenPlanKeys.add(key);
          matches.push({
            intent: 'plan',
            contextType: type,
            content,
            confidence: 0.7,
          });
        }
      }
    }

    // Do 检测（遍历全部规则的全部匹配，按内容去重）
    const seenDoContents = new Set<string>();
    for (const pattern of DO_PATTERNS_GLOBAL) {
      for (const m of text.matchAll(pattern)) {
        const content = (m[1] ?? '').trim().slice(0, 200);
        if (content.length < 3 || seenDoContents.has(content)) continue;
        seenDoContents.add(content);
        matches.push({ intent: 'do', content, confidence: 0.6 });
      }
    }

    // Check 检测
    for (const pattern of CHECK_PATTERNS) {
      if (pattern.test(text)) {
        matches.push({
          intent: 'check',
          content: text.slice(0, 100),
          confidence: 0.5,
        });
        break;
      }
    }

    // Act 检测
    for (const pattern of ACT_PATTERNS) {
      if (pattern.test(text)) {
        matches.push({
          intent: 'act',
          content: text.slice(0, 100),
          confidence: 0.4,
        });
        break;
      }
    }

    return matches;
  }

  /**
   * 判断是否有产出意图（非闲聊）
   */
  static hasIntent(text: string): boolean {
    return this.analyze(text).length > 0;
  }

  /**
   * S6 修正（2026-09-06）：goal 意图判定（仅 Y 信号口径，不提取 content）——
   * 对任意文本（含用户请求句）用 goal 双通道判定是否含明确目标。
   * 供 persist(userText) 与上层把"用户最后一条消息"纳入 hasGoal 判定：
   * persist 输入是助手回复，而"帮我做xx"请求句在用户消息里（走查实证 S6 漏判根因）。
   */
  static hasGoalIntent(text: string): boolean {
    for (const { regex, type } of [
      ...PLAN_PATTERNS,
      ...GOAL_REQUEST_PATTERNS,
    ]) {
      if (type !== 'goal') continue;
      const m = text.match(regex);
      if (m?.[1]) {
        const content = m[1].trim().slice(0, 200);
        if (content.length >= 2 && !/^附件|^【/.test(content)) return true;
      }
    }
    return false;
  }

  /**
   * 处理消息：分析意图并返回需要写入的数据
   * 由调用方负责 HTTP 写入（避免模块耦合 HTTP）
   */
  static process(text: string): {
    contexts: Array<{ type: ProjectContextType; content: string }>;
    deliverables: string[];
  } {
    const matches = this.analyze(text);
    const contexts: Array<{ type: ProjectContextType; content: string }> = [];
    const seenContexts = new Set<string>();
    const deliverables: string[] = [];

    for (const match of matches) {
      if (match.intent === 'plan' && match.contextType) {
        const key = `${match.contextType}\0${match.content}`;
        if (!seenContexts.has(key)) {
          seenContexts.add(key);
          contexts.push({ type: match.contextType, content: match.content });
        }
      }
      if (match.intent === 'do') {
        // 方案七 7a：产出识别锚定真实文件路径/文件名（含交付类扩展名），
        // 丢弃纯文本碎片（如"**文件**：`E:\...pptx`（363"的截断片段）
        for (const del of extractDeliverablePaths(match.content)) {
          if (!deliverables.includes(del)) {
            deliverables.push(del);
          }
        }
      }
    }

    return { contexts, deliverables };
  }

  /**
   * 分析消息并持久化到 items.db
   *
   * @param projectId 项目 ID（worktree ID）
   * @param text 消息文本（助手回复；goal 上下文/产物均由此提取）
   * @param projectsDir 项目根目录（默认 resolveDataDir()/projects）
   * @param sessionId 会话 ID
   * @param userText S6（2026-09-06）：用户最后一条消息——仅参与 goal 判定
   *        （"帮我做xx"请求句命中引擎词库），不参与 contexts/deliverables 写入
   * @returns 写入的 contexts/deliverables 数量，以及是否检测到 goal（可用于升级为完整 PDCA）
   */
  static async persist(
    projectId: string,
    text: string,
    projectsDir?: string,
    sessionId?: string,
    userText?: string
  ): Promise<{
    contexts: number;
    deliverables: number;
    hasGoal: boolean;
    goalSummary?: string;
    /** D3/M5：本次注册的需求（goal/requirement 上下文）数 */
    registeredRequirements: number;
  }> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ImplicitEngineHook.persist');
    span?.setAttribute('projectId', projectId);

    try {
      const result = {
        contexts: 0,
        deliverables: 0,
        hasGoal: false,
        goalSummary: undefined as string | undefined,
        registeredRequirements: 0,
      };
      // S6：用户请求句也参与 goal 判定（不参与写入）；空回复 + 无产物 + 用户无目标 → 早退
      const userGoalHit =
        !!userText && ImplicitEngineHook.hasGoalIntent(userText);
      const { contexts, deliverables } = this.process(text);
      // 无上下文/产物可写：仅返回 goal 信号，不创建目录/items.db（含仅 userGoalHit 场景）
      if (contexts.length === 0 && deliverables.length === 0) {
        result.hasGoal = userGoalHit;
        if (userGoalHit) {
          logger.info('隐性引擎无写入内容（仅用户目标信号）', {
            projectId,
            hasGoal: true,
          });
        }
        span?.setStatus({ code: SpanStatusCode.OK });
        return result;
      }

      // S6：hasGoal = 助手文本命中 goal 标签/句式 OR 用户请求句命中（消除上层 fallback 依赖）
      result.hasGoal = contexts.some((c) => c.type === 'goal') || userGoalHit;
      const goalCtx = contexts.find((c) => c.type === 'goal');
      if (goalCtx) {
        result.goalSummary = goalCtx.content
          .replace(/^goal\s*/i, '')
          .slice(0, 40);
      }

      const root = projectsDir || join(resolveDataDir(), 'projects');
      // P0（issue #2596）：projectId 直接参与 `join(root, projectId)` 并被 mkdir ⇒ 必须是安全路径段
      if (!isSafePathSegment(projectId)) {
        throw new AppError(
          `projectId 非法（必须是单一安全路径段）：${projectId}`,
          ErrorCategory.VALIDATION,
          ErrorSeverity.HIGH,
          'PROJECT_IMPLICIT_INVALID_PROJECT_ID'
        );
      }
      const projectDir = join(root, projectId);

      if (!existsSync(projectDir)) {
        mkdirSync(projectDir, { recursive: true });
      }

      // D3/M5：需求追踪 — goal/requirement 上下文注册 requirementId（同内容去重复用）
      const requirementTracker = createRequirementTracker(projectId, root);
      const requirementIds: string[] = [];
      for (const ctx of contexts) {
        if (ctx.type === 'goal' || ctx.type === 'requirement') {
          try {
            // BUG-9 修复：仅"本次新注册"才计数（原实现去重命中仍无条件自增 → 计数虚高）
            const isNew = !requirementTracker.isRegistered(ctx.content);
            const req = requirementTracker.register({
              type: ctx.type as RequirementType,
              content: ctx.content,
              sessionId,
            });
            if (!requirementIds.includes(req.id)) requirementIds.push(req.id);
            if (isNew) result.registeredRequirements++;
          } catch (err) {
            void handleError(err, {
              module: 'project:ImplicitEngine',
              action: 'registerRequirement',
            });
          }
        }
      }
      const primaryRequirementId = requirementIds[0];

      // 写入 items.db（唯一项目内容存储）
      let writtenContexts: Array<{
        type: ProjectContextType;
        content: string;
      }> = [];
      let writtenDeliverables: string[] = [];
      {
        const itemStore = getProjectWorkspacePorts().createProjectItemStore(
          projectId,
          resolveDataDir()
        );
        try {
          writtenContexts = await writeContextsToItemsDb(
            itemStore,
            projectId,
            contexts
          );
          result.contexts = writtenContexts.length;
        } finally {
          await itemStore.close().catch(() => {});
        }
      }

      // 写入 artifacts 到 items.db（唯一项目内容存储）
      {
        const itemStore = getProjectWorkspacePorts().createProjectItemStore(
          projectId,
          resolveDataDir()
        );
        try {
          await itemStore.initialize();
          const existingItems = await itemStore.list('artifact');
          for (const del of deliverables) {
            const dup = existingItems.some((a) => a.title === del.slice(0, 80));
            if (!dup) {
              await itemStore.upsert({
                id: randomUUID(),
                projectId,
                kind: 'artifact',
                type: 'artifact',
                requirementId: primaryRequirementId,
                title: del.slice(0, 80),
                content: del,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              });
              writtenDeliverables.push(del);
              result.deliverables++;
            }
          }
        } finally {
          await itemStore.close().catch(() => {});
        }
      }

      // 记录讨论历史（只记录本次实际新增条目，避免把去重跳过的旧上下文写成更新）
      if (
        sessionId &&
        (writtenContexts.length > 0 || writtenDeliverables.length > 0)
      ) {
        const history = createProjectHistoryStore(projectId);
        for (const ctx of writtenContexts) {
          history.append({
            sessionId,
            type: 'context_change',
            summary: `资料更新 [${ctx.type}]: ${ctx.content.slice(0, 60)}`,
            detail: ctx.content,
            internal: true,
          });
        }
        for (const del of writtenDeliverables) {
          history.append({
            sessionId,
            type: 'decision',
            summary: `产出: ${del.slice(0, 60)}`,
            detail: del,
            internal: true,
          });
        }
      }

      logger.info('隐性引擎持久化完成', {
        projectId,
        contexts: result.contexts,
        deliverables: result.deliverables,
        hasGoal: result.hasGoal,
      });
      span?.setAttribute('contexts', result.contexts);
      span?.setAttribute('deliverables', result.deliverables);
      span?.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (e) {
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      await handleError(e, {
        module: 'project:ImplicitEngine',
        action: 'persist',
      });
      return {
        contexts: 0,
        deliverables: 0,
        hasGoal: false,
        registeredRequirements: 0,
      };
    } finally {
      getOTelTracing().endSpanSafe(span);
    }
  }
}
