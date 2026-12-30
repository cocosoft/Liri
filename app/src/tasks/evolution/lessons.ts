// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 教训台账（P0，2026-12-07）
 *
 * 设计：`dev_docs/20261207/Liri教训吸取能力设计与现状差距-20261207.md` §3 / §8-P0。
 *
 * **P0 只落库**：不注入上下文、不改提示词、不接记忆表 ⇒ 对模型行为零影响。
 * - 采集是**确定性映射**：从既有 `buildLearningCandidates` 的 badcase 候选生成 `lesson_draft`，
 *   不跑 LLM、不生成 `correction`（正确做法必须由人工补，禁止编造，CS04）；
 * - 存储与 `LearningCandidateStore` 同构：一文件一条
 *   （`~/.pyapp/data/lessons/lesson_<id>.json`，原子写 tmp + rename），不新建数据库表（R02）；
 * - 状态取值带 `lesson_` 前缀：`draft` / `active` / `retired` 是跨域通用词，直接登记会污染
 *   状态词汇表（与 `lc_` / `ps_` / `sop_` 同款纪律）。
 *
 * 证据只存结构化字段（`sessionId + turnNumber + eventSeqs + attribution`），不落原文。
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { createHash } from 'crypto';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { MS_PER_DAY } from '@openliri/infra/constants';
import { resolveDataSubDir } from '@openliri/infra/environment';
import type { LiriEvent } from '@modules/session/types/events';
import type { LiriEventMap } from '@modules/session/types/eventPayloads';
import type { LearningCandidateContent } from './learningCandidates';
import type { BadcaseCategory } from './badcaseAttribution';

const logger = getLogger('tasks:evolution:lessons');

/** 草稿（尚未补「正确做法」；不注入） */
export const LESSON_DRAFT = 'lesson_draft';
/** 生效（已补「正确做法」；P0 仍不注入，P1 才接入） */
export const LESSON_ACTIVE = 'lesson_active';
/** 已停用（终态；不注入） */
export const LESSON_RETIRED = 'lesson_retired';

export type LessonStatus =
  | typeof LESSON_DRAFT
  | typeof LESSON_ACTIVE
  | typeof LESSON_RETIRED;

/** 作用域：项目级（默认）/ 全局 */
export type LessonScope = 'project' | 'global';

/** 证据来源（P0 只有离线质量信号；后续阶段再扩） */
export type LessonEvidenceSource = 'turn_quality';

/** 触发条件（全部可选；`keywords` 只作召回加权，不单独判定，CS02） */
export interface LessonTrigger {
  taskTypes?: string[];
  tools?: string[];
  categories?: BadcaseCategory[];
  keywords?: string[];
}

/**
 * 触发字段任一命中（未指定筛选 ⇒ true；比较大小写不敏感）。
 * 导出 / 导入筛选共用，避免两份「任一命中」语义漂移。
 */
export function matchesLessonTriggerValue(
  actual: readonly string[] | undefined,
  wanted: readonly string[] | undefined
): boolean {
  if (!wanted || wanted.length === 0) return true;
  const wantedSet = new Set(wanted.map((value) => value.toLowerCase()));
  return (actual ?? []).some((value) => wantedSet.has(value.toLowerCase()));
}

/** 一条结构化证据（不落用户原文） */
export interface LessonEvidence {
  sessionId: string;
  turnNumber: number;
  /** 该轮可指回的事件序号（`turn/start` / `turn/quality`） */
  eventSeqs: number[];
  attribution?: BadcaseCategory;
  source: LessonEvidenceSource;
}

/** 教训内容（不含状态与统计） */
export interface LessonContent {
  id: string;
  scope: LessonScope;
  /** 项目作用域键（创建与后续召回必须同源；全局教训不写） */
  workspaceId?: string;
  trigger: LessonTrigger;
  /** 错误做法（一句话，由类别确定性映射） */
  mistake: string;
  /** 正确做法（**只能人工补**；草稿阶段为空） */
  correction?: string;
  evidence: LessonEvidence[];
  /** 0..1，初始 0.5 */
  confidence: number;
}

/** 一条已落盘教训 */
export interface Lesson extends LessonContent {
  status: LessonStatus;
  /** 被注入次数（P2：装配时累加） */
  hits: number;
  /** 注入后未复发 / 质量良好次数（P2：人工 confirm 累加） */
  positiveOutcomes: number;
  createdAt: number;
  /** 启用后的有效期（毫秒时间戳） */
  expiresAt?: number;
  retiredAt?: number;
  lastAppliedAt?: number;
  /** 复发次数（P2：同类 badcase 再次出现；按候选 id 去重） */
  relapses?: number;
  /** 最近一次复发时间 */
  lastRelapseAt?: number;
  /** 已计入复发的候选 id（去重键；防重复扫描重复扣分） */
  relapseCandidateIds?: string[];
  /** 最近一次反馈结算时间（P2：正向确认 / 复发） */
  lastFeedbackAt?: number;
  /** 提升为全局教训的时间（P3；只有 `scope === 'global'` 且经人工提升的条目才有） */
  promotedAt?: number;
  /** 提升理由（P3：人工必填，供审计追溯"为什么值得跨项目共享"） */
  promotionNote?: string;
}

/** 保存结果：新建 / 已存在（同 id 幂等） */
export type LessonSaveResult = 'created' | 'existing';

/** 教训初始置信度（设计 §3） */
export const LESSON_INITIAL_CONFIDENCE = 0.5;

/** 启用后的默认有效期（天；设计 §7：项目级 30 天） */
export const LESSON_TTL_DAYS = 30;

/** 提升为全局后的有效期（天；设计 §7：全局 14 天，到期需人工复核） */
export const LESSON_GLOBAL_TTL_DAYS = 14;

const LESSON_FILE_PREFIX = 'lesson_';

/**
 * 类别 → 错误做法（**确定性映射**，不生成自由文本）。
 *
 * 只描述"这一类别在做什么上失了手"，不推测具体会话内容；`correction` 由人工补。
 */
export const LESSON_MISTAKE_BY_CATEGORY: Record<BadcaseCategory, string> = {
  tool_failure: '工具执行失败后未先定位失败原因，在错误前提上继续推进任务',
  retry_loop: '反复调用工具却未收敛，在无效路径上打转',
  budget_exhausted: '预算/上下文耗尽时仍未收尾，导致本轮被中止',
  verifier_reject: '输出被复核驳回后仍按原结论交付',
  repeated_question: '同一回答被用户重复追问，说明未解决用户真正的问题',
  low_value_answer: '回答价值偏低，未解决用户的核心诉求',
  user_feedback: '用户主动反馈的问题，需人工复核并确认归因',
};

/** 教训 id：会话 + 轮次 + 类别**确定性哈希**（重复扫描幂等，与候选 id 同源） */
export function computeLessonId(
  sessionId: string,
  turnNumber: number,
  category: BadcaseCategory
): string {
  return createHash('sha256')
    .update(`${sessionId}#${turnNumber}#${category}`)
    .digest('hex')
    .slice(0, 12);
}

/** 轮次 → 可指回的事件序号（`turn/start` + `turn/quality`；同一事件只记一次） */
function collectTurnEventSeqs(
  events: readonly LiriEvent[]
): Map<number, number[]> {
  const byTurn = new Map<number, number[]>();
  const push = (turn: number, seq: number): void => {
    const list = byTurn.get(turn) ?? [];
    if (!list.includes(seq)) list.push(seq);
    byTurn.set(turn, list);
  };
  for (const event of events) {
    if (event.type === 'turn/start') {
      const payload = event.data as LiriEventMap['turn/start'];
      push(payload.turn, event.seq);
      continue;
    }
    if (event.type === 'turn/quality') {
      const payload = event.data as LiriEventMap['turn/quality'];
      push(payload.turnNumber, event.seq);
    }
  }
  return byTurn;
}

/** 采集参数 */
export interface BuildLessonDraftsOptions {
  events: readonly LiriEvent[];
  /** `buildLearningCandidates` 的产出 */
  candidates: readonly LearningCandidateContent[];
  scope: LessonScope;
  /** 项目作用域键（`scope === 'project'` 时写入） */
  workspaceId?: string;
}

/**
 * 从 badcase 候选生成教训草稿（纯函数，**确定性**）。
 *
 * 纪律：
 * - `correction` **不生成**（人工补，CS04）；
 * - 取不到该轮事件序号（`turn/start` / `turn/quality`）⇒ 跳过（证据必须可指回，不猜）；
 * - 同候选重复进入 ⇒ 同 id（幂等由 `LessonStore.save` 兜底）。
 */
export function buildLessonDrafts(
  options: BuildLessonDraftsOptions
): LessonContent[] {
  const seqsByTurn = collectTurnEventSeqs(options.events);
  const drafts: LessonContent[] = [];
  const seen = new Set<string>();
  for (const candidate of options.candidates) {
    const eventSeqs = seqsByTurn.get(candidate.turnNumber) ?? [];
    if (eventSeqs.length === 0) continue;
    const id = computeLessonId(
      candidate.sessionId,
      candidate.turnNumber,
      candidate.category
    );
    if (seen.has(id)) continue;
    seen.add(id);
    drafts.push({
      id,
      scope: options.scope,
      ...(options.scope === 'project' && options.workspaceId
        ? { workspaceId: options.workspaceId }
        : {}),
      trigger: { categories: [candidate.category] },
      mistake: LESSON_MISTAKE_BY_CATEGORY[candidate.category],
      evidence: [
        {
          sessionId: candidate.sessionId,
          turnNumber: candidate.turnNumber,
          eventSeqs: [...eventSeqs],
          attribution: candidate.category,
          source: 'turn_quality',
        },
      ],
      confidence: LESSON_INITIAL_CONFIDENCE,
    });
  }
  return drafts;
}

/** 教训台账（JSON 文件，与候选 / 片段 / SOP 草案同构：一文件一条 + 原子写） */
export class LessonStore {
  constructor(private readonly dir: string = resolveDataSubDir('lessons')) {}

  /** 台账目录（供命令展示路径） */
  getDir(): string {
    return this.dir;
  }

  /** 列出全部教训：按状态（草稿 → 生效 → 停用）再按创建时间倒序 */
  list(): Lesson[] {
    if (!existsSync(this.dir)) return [];
    let files: string[];
    try {
      files = readdirSync(this.dir).filter(
        (f) => f.startsWith(LESSON_FILE_PREFIX) && f.endsWith('.json')
      );
    } catch (err) {
      logger.warn('读取教训目录失败', { dir: this.dir, error: String(err) });
      return [];
    }
    const items: Lesson[] = [];
    for (const file of files) {
      const item = this.readFile(join(this.dir, file));
      if (item) items.push(item);
    }
    const order: Record<LessonStatus, number> = {
      [LESSON_DRAFT]: 0,
      [LESSON_ACTIVE]: 1,
      [LESSON_RETIRED]: 2,
    };
    items.sort(
      (a, b) => order[a.status] - order[b.status] || b.createdAt - a.createdAt
    );
    return items;
  }

  /** 按 id 前缀查找（返回全部匹配；命令侧判定歧义） */
  find(idOrPrefix: string): Lesson[] {
    const key = idOrPrefix.trim();
    if (!key) return [];
    return this.list().filter((l) => l.id === key || l.id.startsWith(key));
  }

  /** 保存草稿（**幂等**）：同 id 已存在 ⇒ `existing`，不改写已决状态与人工补充 */
  save(content: LessonContent, now: number = Date.now()): LessonSaveResult {
    const path = join(this.dir, `${LESSON_FILE_PREFIX}${content.id}.json`);
    if (existsSync(path)) return 'existing';
    mkdirSync(this.dir, { recursive: true });
    this.writeFile(path, {
      ...content,
      status: LESSON_DRAFT,
      hits: 0,
      positiveOutcomes: 0,
      createdAt: now,
    });
    return 'created';
  }

  /**
   * 补 / 修改「正确做法」（草稿与生效态可改；已停用不可改）。
   *
   * @returns 更新后的教训；已停用或正文为空 ⇒ `null`（不改写）
   */
  setCorrection(lesson: Lesson, correction: string): Lesson | null {
    if (lesson.status === LESSON_RETIRED) return null;
    const text = correction.trim();
    if (!text) return null;
    const next: Lesson = { ...lesson, correction: text };
    this.writeFile(
      join(this.dir, `${LESSON_FILE_PREFIX}${lesson.id}.json`),
      next
    );
    return next;
  }

  /**
   * 启用（`lesson_draft → lesson_active`）：**必须已补 `correction`**。
   *
   * @returns 更新后的教训；非草稿 / 未补正确做法 ⇒ `null`
   */
  enable(lesson: Lesson, now: number = Date.now()): Lesson | null {
    if (lesson.status !== LESSON_DRAFT) return null;
    if (!lesson.correction?.trim()) return null;
    const next: Lesson = {
      ...lesson,
      status: LESSON_ACTIVE,
      expiresAt: now + LESSON_TTL_DAYS * MS_PER_DAY,
    };
    this.writeFile(
      join(this.dir, `${LESSON_FILE_PREFIX}${lesson.id}.json`),
      next
    );
    return next;
  }

  /**
   * 停用（`lesson_draft|lesson_active → lesson_retired`）。
   *
   * 已停用 ⇒ 原样返回（幂等）；P0 不提供"重新启用"（需重新采集或人工恢复文件）。
   */
  disable(lesson: Lesson, now: number = Date.now()): Lesson {
    if (lesson.status === LESSON_RETIRED) return lesson;
    const next: Lesson = {
      ...lesson,
      status: LESSON_RETIRED,
      retiredAt: now,
    };
    this.writeFile(
      join(this.dir, `${LESSON_FILE_PREFIX}${lesson.id}.json`),
      next
    );
    return next;
  }

  /**
   * 记录一次注入（P2）：`hits +1`、`lastAppliedAt = now`。
   *
   * 按**装配次数**计（≈ 每轮一次；模型重试时可能重复）；只对仍为 `lesson_active`
   * 的条目生效，文件损坏 / 已停用 ⇒ 跳过。
   *
   * @returns 实际更新的条数
   */
  recordApplication(ids: readonly string[], now: number = Date.now()): number {
    let updated = 0;
    for (const id of ids) {
      const path = join(this.dir, `${LESSON_FILE_PREFIX}${id}.json`);
      const lesson = this.readFile(path);
      if (!lesson || lesson.status !== LESSON_ACTIVE) continue;
      this.writeFile(path, {
        ...lesson,
        hits: (lesson.hits ?? 0) + 1,
        lastAppliedAt: now,
      });
      updated++;
    }
    return updated;
  }

  /**
   * 提升为全局教训（P3）：**只能由人工从已生效的项目教训提升**，理由必填。
   *
   * 提升后：`scope = global`、删除项目键、有效期重置为 `LESSON_GLOBAL_TTL_DAYS`、
   * 记录 `promotedAt` / `promotionNote`；状态保持 `lesson_active`（无需重新启用）。
   * 全局注入默认关闭（`LIRI_LESSON_GLOBAL`），提升本身不改变任何模型的输入。
   *
   * @returns 提升后的教训；非生效态 / 已是全局 / 理由为空 ⇒ `null`
   */
  promote(
    lesson: Lesson,
    note: string,
    now: number = Date.now()
  ): Lesson | null {
    if (lesson.status !== LESSON_ACTIVE) return null;
    if (lesson.scope === 'global') return null;
    const text = note.trim();
    if (!text) return null;
    const next: Lesson = {
      ...lesson,
      scope: 'global',
      expiresAt: now + LESSON_GLOBAL_TTL_DAYS * MS_PER_DAY,
      promotedAt: now,
      promotionNote: text,
    };
    // 全局教训不带项目键：否则召回侧会被误判为项目级。
    delete next.workspaceId;
    this.writeFile(
      join(this.dir, `${LESSON_FILE_PREFIX}${lesson.id}.json`),
      next
    );
    return next;
  }

  /**
   * 写入一条外部导入的已决教训（团队记忆 P3-2 / 文件导入 P3-3）。
   *
   * **不覆盖**：同 id 已存在 ⇒ `existing`（本地人工修改优先，外部内容不回流）。
   */
  importLesson(lesson: Lesson): LessonSaveResult {
    const path = join(this.dir, `${LESSON_FILE_PREFIX}${lesson.id}.json`);
    if (existsSync(path)) return 'existing';
    mkdirSync(this.dir, { recursive: true });
    this.writeFile(path, lesson);
    return 'created';
  }

  /** 覆盖写入一条已存在的教训（P2 反馈 / 置信度更新用；状态语义由调用方负责） */
  update(lesson: Lesson): void {
    this.writeFile(
      join(this.dir, `${LESSON_FILE_PREFIX}${lesson.id}.json`),
      lesson
    );
  }

  /** 删除（不可逆）：文件不存在 ⇒ `false` */
  delete(id: string): boolean {
    const path = join(this.dir, `${LESSON_FILE_PREFIX}${id}.json`);
    if (!existsSync(path)) return false;
    try {
      unlinkSync(path);
      return true;
    } catch (err) {
      void handleError(err, {
        module: 'tasks:evolution:lessons',
        action: 'deleteLesson',
        context: { id },
      });
      return false;
    }
  }

  private writeFile(path: string, item: Lesson): void {
    const tmp = `${path}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(item, null, 2), 'utf-8');
      renameSync(tmp, path);
    } catch (err) {
      void handleError(err, {
        module: 'tasks:evolution:lessons',
        action: 'writeLesson',
        context: { id: item.id },
      });
    }
  }

  private readFile(path: string): Lesson | null {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Lesson;
      if (!parsed || typeof parsed.id !== 'string') return null;
      return parsed;
    } catch (err) {
      // @ignore-catch — 单文件损坏 ⇒ 跳过（不伪造教训）
      logger.warn('教训文件解析失败，已跳过', {
        file: path,
        error: String(err),
      });
      return null;
    }
  }
}
