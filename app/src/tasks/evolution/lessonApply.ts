// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 教训检索与渲染（P1，2026-12-07）
 *
 * 设计：`dev_docs/20261207/Liri教训吸取能力设计与现状差距-20261207.md` §6 / §8-P1。
 *
 * 三条纪律（与 `prompt_snippet` 红线同口径）：
 * - **只读纯函数**：不写台账、不调模型、不产生事件（可单测、可预览）；
 * - **宁缺毋滥**：只取 `lesson_active` + 作用域匹配 + 未过期 + 已补 correction；
 *   全局教训默认不注入（需 `includeGlobal`），超限**整条不注入**（不截断），
 *   条数 ≤3、单条 ≤300 字、总量 ≤800 字；
 * - **复用内容红线**：正文过一遍 `validatePromptSnippet`（禁止覆盖约束 / 越权 / 协议标签）。
 *
 * 注入面本身在 `app/src/context/promptSections/lessonSection.ts`，默认关闭。
 */

import { validatePromptSnippet } from './promptSnippet';
import type { BadcaseCategory } from './badcaseAttribution';
import { LESSON_ACTIVE, LESSON_RETIRED, type Lesson } from './lessons';
import type { AppliedLessonSummary } from './lessonApplicationRegistry';

/** 一次最多注入的教训条数 */
export const LESSON_MAX_ITEMS = 3;

/** 单条正文上限（字符；设计 §2 G2：≤300 字） */
export const LESSON_MAX_CHARS = 300;

/**
 * 一次注入的正文总量上限（字符；含包裹标记）。
 *
 * 设计 §6 的「上下文增量 ≤800 字」按**整段**计：这里为段标题与换行预留约 40 字，
 * 保证最终 system prompt 增量不超过 800。
 */
export const LESSON_TOTAL_MAX_CHARS = 760;

/** 教训块的格式版本（用于未来兼容；不是教训内容版本） */
export const LESSON_MARKER_VERSION = 1;

/** 检索上下文（缺失的字段不参与过滤；未知不是"不匹配"） */
export interface LessonMatchContext {
  /** 项目作用域键（与创建侧 `promptSnippetWorkspaceId()` 同源） */
  workspaceId: string;
  /** 当前时间（测试注入） */
  now?: number;
  /** 当前任务类型（可选；提供时才按 `trigger.taskTypes` 过滤） */
  taskTypes?: readonly string[];
  /** 当前可用工具名（可选；提供时才按 `trigger.tools` 过滤） */
  tools?: readonly string[];
  /**
   * 是否纳入全局教训（P3；缺省 `false`）。
   *
   * 全局教训由人工从项目教训提升，但**默认不注入**：只有显式传 `true`
   * （`LIRI_LESSON_GLOBAL=1|true`）才参与检索，避免跨项目影响悄悄扩大。
   */
  includeGlobal?: boolean;
}

/** 渲染跳过原因 */
export type LessonSkipReason =
  | 'missing_correction'
  | 'too_long'
  | 'content_redline'
  | 'total_limit';

/** 已注入条目（供预览/审计） */
export interface LessonInjectedEntry {
  id: string;
  chars: number;
}

/** 跳过条目（供预览/审计） */
export interface LessonSkippedEntry {
  id: string;
  reason: LessonSkipReason;
}

/** 渲染结果 */
export interface LessonRenderResult {
  text: string;
  injected: LessonInjectedEntry[];
  skipped: LessonSkippedEntry[];
}

function hasIntersection(
  required: readonly string[],
  available: readonly string[]
): boolean {
  return required.some((item) => available.includes(item));
}

/**
 * 选出本次可注入的教训（纯函数）。
 *
 * 过滤顺序：状态 → 作用域（项目键 / 全局开关）→ correction → 有效期 → 触发条件。
 * 排序：置信度降序 → 创建时间升序 → id 升序（确定性，刷新前后一致）。
 */
export function selectActiveLessons(
  items: readonly Lesson[],
  context: LessonMatchContext
): Lesson[] {
  const now = context.now ?? Date.now();
  return items
    .filter((lesson) => {
      if (lesson.status !== LESSON_ACTIVE) return false;
      if (lesson.scope === 'project') {
        if (lesson.workspaceId !== context.workspaceId) return false;
      } else {
        // P3：全局教训默认不注入；仅在开关显式打开时纳入（设计 §7 二次确认）。
        if (context.includeGlobal !== true) return false;
      }
      if (!lesson.correction?.trim()) return false;
      if (lesson.expiresAt !== undefined && lesson.expiresAt <= now)
        return false;
      if (
        lesson.trigger.taskTypes?.length &&
        context.taskTypes &&
        !hasIntersection(lesson.trigger.taskTypes, context.taskTypes)
      ) {
        return false;
      }
      if (
        lesson.trigger.tools?.length &&
        context.tools &&
        !hasIntersection(lesson.trigger.tools, context.tools)
      ) {
        return false;
      }
      return true;
    })
    .sort(
      (a, b) =>
        b.confidence - a.confidence ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id)
    )
    .slice(0, LESSON_MAX_ITEMS);
}

/**
 * 渲染教训块（纯函数）：超限整条跳过，不截断。
 *
 * 单条上限按**正文**计（`错误做法 + 正确做法`）；总量按**含标记的完整块**计。
 */
export function renderLessonSection(
  lessons: readonly Lesson[]
): LessonRenderResult {
  const blocks: string[] = [];
  const injected: LessonInjectedEntry[] = [];
  const skipped: LessonSkippedEntry[] = [];
  let total = 0;

  for (const lesson of lessons) {
    const correction = lesson.correction?.trim();
    if (!correction) {
      skipped.push({ id: lesson.id, reason: 'missing_correction' });
      continue;
    }
    const body = `错误做法：${lesson.mistake}\n正确做法：${correction}`;
    if (body.length > LESSON_MAX_CHARS) {
      skipped.push({ id: lesson.id, reason: 'too_long' });
      continue;
    }
    // 内容红线：禁止覆盖约束 / 越权 / 协议标签 / 模板占位等（拒绝而非清洗）。
    if (!validatePromptSnippet(body).ok) {
      skipped.push({ id: lesson.id, reason: 'content_redline' });
      continue;
    }
    const block = `<!-- LESSON:BEGIN id=${lesson.id} v=${LESSON_MARKER_VERSION} -->\n${body}\n<!-- LESSON:END -->`;
    if (total + block.length > LESSON_TOTAL_MAX_CHARS && injected.length > 0) {
      skipped.push({ id: lesson.id, reason: 'total_limit' });
      continue;
    }
    blocks.push(block);
    total += block.length;
    injected.push({ id: lesson.id, chars: block.length });
  }

  return { text: blocks.join('\n\n'), injected, skipped };
}

/** 单次复发的置信度扣减 */
export const LESSON_RELAPSE_CONFIDENCE_STEP = 0.1;

/** 一次正向确认的置信度增量 */
export const LESSON_POSITIVE_CONFIDENCE_STEP = 0.05;

/** 置信度上限（防止单条教训无限膨胀） */
export const LESSON_MAX_CONFIDENCE = 0.9;

/** 置信度下限（继续扣减已无意义） */
export const LESSON_MIN_CONFIDENCE = 0.1;

/** 低于该置信度 ⇒ 自动停用 */
export const LESSON_RETIRE_CONFIDENCE = 0.3;

/** 复发次数达到该值 ⇒ 自动停用 */
export const LESSON_RETIRE_RELAPSES = 3;

/** 复发去重键最多保留条数（只保留最近的；超过该量级早已停用） */
export const LESSON_MAX_RELAPSE_IDS = 100;

/** 反馈输入：一条新 badcase 候选（id 作去重键；time 用于排除注入前的旧候选） */
export interface LessonFeedbackCandidate {
  id: string;
  category: BadcaseCategory;
  /** 该轮质量事件的时间戳；缺失 ⇒ 不参与复发（无法证明发生在注入之后） */
  time?: number;
}

/** 复发结算输入 */
export interface LessonRelapseOptions {
  /** 当前项目作用域键（只结算同项目教训） */
  workspaceId: string;
  candidates: readonly LessonFeedbackCandidate[];
  now: number;
}

/** 一条教训的复发结算结果 */
export interface LessonRelapseChange {
  lesson: Lesson;
  /** 本次新增的复发次数（候选 id 去重后） */
  newRelapses: number;
  /** 是否因复发/低置信度被自动停用 */
  retired: boolean;
}

/**
 * 复发结算（纯函数，P2）：同类 badcase 再次出现 ⇒ 扣置信度，达到阈值自动停用。
 *
 * 基线：只认 `lastAppliedAt` **之后**发生的候选（从未被注入 ⇒ 不构成复发；
 * 候选时间缺失 ⇒ 保守跳过，不猜）。去重：候选 id（会话+轮次+类别的确定性哈希）
 * 记入 `relapseCandidateIds`，重复扫描同一批会话不会重复扣分。
 * 只结算 `lesson_active` + 项目匹配的教训。
 */
export function applyLessonRelapses(
  lessons: readonly Lesson[],
  options: LessonRelapseOptions
): LessonRelapseChange[] {
  const changes: LessonRelapseChange[] = [];
  for (const lesson of lessons) {
    if (lesson.status !== LESSON_ACTIVE) continue;
    // 复发按项目隔离结算：全局教训无项目键，跨项目的 badcase 不能算到它头上。
    if (lesson.scope !== 'project') continue;
    if (lesson.workspaceId !== options.workspaceId) continue;
    // 从未被注入 ⇒ 不构成复发（教训没有被模型看到，不能算它失效）。
    const appliedAt = lesson.lastAppliedAt;
    if (appliedAt === undefined) continue;
    const categories = lesson.trigger.categories ?? [];
    if (categories.length === 0) continue;

    const seen = new Set(lesson.relapseCandidateIds ?? []);
    const matched = new Map<string, LessonFeedbackCandidate>();
    for (const candidate of options.candidates) {
      if (!categories.includes(candidate.category)) continue;
      // 只认注入之后发生的 badcase；时间缺失 ⇒ 保守跳过（不猜）。
      if (candidate.time === undefined || candidate.time < appliedAt) continue;
      if (seen.has(candidate.id) || matched.has(candidate.id)) continue;
      matched.set(candidate.id, candidate);
    }
    if (matched.size === 0) continue;

    const relapses = (lesson.relapses ?? 0) + matched.size;
    const confidence = Math.max(
      LESSON_MIN_CONFIDENCE,
      lesson.confidence - LESSON_RELAPSE_CONFIDENCE_STEP * matched.size
    );
    const retired =
      relapses >= LESSON_RETIRE_RELAPSES ||
      confidence < LESSON_RETIRE_CONFIDENCE;
    const mergedIds = [...seen, ...matched.keys()].slice(
      -LESSON_MAX_RELAPSE_IDS
    );
    changes.push({
      lesson: {
        ...lesson,
        relapses,
        lastRelapseAt: options.now,
        lastFeedbackAt: options.now,
        relapseCandidateIds: mergedIds,
        confidence,
        ...(retired ? { status: LESSON_RETIRED, retiredAt: options.now } : {}),
      },
      newRelapses: matched.size,
      retired,
    });
  }
  return changes;
}

/**
 * 正向确认（纯函数，P2）：人工观察到"注入后确实有效" ⇒ `positiveOutcomes +1`、置信度上调。
 *
 * 只对 `lesson_active` 生效；置信度封顶 `LESSON_MAX_CONFIDENCE`。
 */
export function confirmLessonPositive(
  lesson: Lesson,
  now: number = Date.now()
): Lesson {
  if (lesson.status !== LESSON_ACTIVE) return lesson;
  return {
    ...lesson,
    positiveOutcomes: (lesson.positiveOutcomes ?? 0) + 1,
    confidence: Math.min(
      LESSON_MAX_CONFIDENCE,
      lesson.confidence + LESSON_POSITIVE_CONFIDENCE_STEP
    ),
    lastFeedbackAt: now,
  };
}

/** 工具执行前提示的单行上限（字符；审批卡里只占一行） */
export const LESSON_TOOL_HINT_MAX_CHARS = 160;

/** 收尾检查清单最多列出的教训条数 */
export const LESSON_CHECKLIST_MAX_ITEMS = 3;

/** 单条检查项的最大字符（避免收尾文案膨胀） */
export const LESSON_CHECKLIST_ITEM_MAX_CHARS = 80;

function oneLine(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > maxChars
    ? `${normalized.slice(0, maxChars)}…`
    : normalized;
}

/**
 * 工具执行前提示（纯函数，P2）：本轮注入的教训里若有 `trigger.tools` 命中该工具，
 * 生成一行提醒，附在审批卡文案里（不改变审批判定）。
 */
export function buildLessonToolHint(
  lessons: readonly AppliedLessonSummary[],
  toolName: string
): string | null {
  const match = lessons.find(
    (lesson) => lesson.correction && lesson.tools.includes(toolName)
  );
  if (!match) return null;
  const line = `上次此类操作失败过：${oneLine(
    match.mistake,
    60
  )}（建议：${oneLine(match.correction, 80)}）`;
  return line.length > LESSON_TOOL_HINT_MAX_CHARS
    ? `${line.slice(0, LESSON_TOOL_HINT_MAX_CHARS)}…`
    : line;
}

/**
 * 收尾检查清单（纯函数，P2）：本轮注入了教训 ⇒ 在最终正文后附一段自查项。
 *
 * 只列错误做法（正确做法模型已在 system prompt 里看到），最多 3 条。
 */
export function buildLessonChecklist(
  lessons: readonly AppliedLessonSummary[]
): string | null {
  const usable = lessons.filter((lesson) => lesson.correction);
  if (usable.length === 0) return null;
  const items = usable
    .slice(0, LESSON_CHECKLIST_MAX_ITEMS)
    .map(
      (lesson) =>
        `- 确认没有重犯：${oneLine(
          lesson.mistake,
          LESSON_CHECKLIST_ITEM_MAX_CHARS
        )}`
    );
  return `\n\n本轮已应用 ${usable.length} 条教训，收尾前请自查：\n${items.join(
    '\n'
  )}`;
}
