// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `lesson` 动态段（P1，2026-12-07）
 *
 * 设计：`dev_docs/20261207/Liri教训吸取能力设计与现状差距-20261207.md` §6 / §8-P1。
 * 注入形态复用 `prompt_snippet` 红线（`.trae/specs/prompt-snippet-injection-redline.md`）：
 * - **默认关闭**：只有 `LIRI_LESSON=1|true` 才注入；未设置/其它值 ⇒ `null`（零行为变更）；
 * - **只在动态区**：`DANGEROUS_uncachedSystemPromptSection`（`cacheBreak: true`），稳定前缀逐字不变；
 * - **只增不改**：作为 `extraDynamicSections` 的追加项，不触碰 `SECTION_NAMES`；
 * - **只读**：不写台账、不调模型；停用/到期在下一轮装配时自然消失。
 *
 * 审计复用既有 `onSectionsResolved` 快照（不新增事件类型）：块内带 `LESSON:BEGIN id=…`，
 * 模型输入快照可追溯到具体教训 id。
 */

import { configManager } from '@openliri/infra/config';
import {
  DANGEROUS_uncachedSystemPromptSection,
  type SystemPromptSection,
} from '@openliri/infra/constants/systemPromptSections';
import {
  clearLessonApplication,
  LessonStore,
  recordLessonApplication,
  renderLessonSection,
  selectActiveLessons,
} from '@modules/tasks';
import { promptSnippetWorkspaceId } from './promptSnippetSection';

/** 总开关环境变量名（缺省关闭；仅 `1` / `true` 视为打开） */
export const LESSON_ENABLE_ENV = 'LIRI_LESSON';

/**
 * 全局教训开关环境变量名（P3；缺省关闭）。
 *
 * 与总开关**叠加**生效：`LIRI_LESSON=1` 且 `LIRI_LESSON_GLOBAL=1|true` 时才纳入全局教训。
 * 提升（`/lesson promote`）本身不改动任何模型的输入。
 */
export const LESSON_GLOBAL_ENABLE_ENV = 'LIRI_LESSON_GLOBAL';

/** 动态段名（不进 `SECTION_NAMES`，只作 extra 段标识） */
export const LESSON_SECTION_NAME = 'lesson';

/** 是否启用（kill switch；读统一配置门面，不直接读 `process.env`） */
export function isLessonInjectionEnabled(): boolean {
  const raw = configManager.env(LESSON_ENABLE_ENV)?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** 是否纳入全局教训（P3 kill switch；缺省关闭） */
export function isLessonGlobalEnabled(): boolean {
  const raw = configManager.env(LESSON_GLOBAL_ENABLE_ENV)?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * 构建教训动态段（关闭 / 无可用教训 / 渲染为空 ⇒ `null`，调用方不追加）。
 *
 * @param options.store 测试注入（缺省 `~/.pyapp/data/lessons/`）
 * @param options.workspaceId 项目作用域键（缺省按项目根归一，与创建侧同源）
 * @param options.taskTypes / options.tools 仅在提供时按触发条件过滤
 */
export function buildLessonSection(options?: {
  store?: LessonStore;
  workspaceId?: string;
  now?: number;
  taskTypes?: readonly string[];
  tools?: readonly string[];
  /** 会话 id（P2：登记本轮注入的教训，供工具前提示 / 收尾检查使用） */
  sessionId?: string;
}): SystemPromptSection | null {
  const sessionId = options?.sessionId;
  if (!isLessonInjectionEnabled()) {
    // 开关关闭 ⇒ 本轮没有教训可用，清掉上一轮的登记（避免陈旧提示）。
    clearLessonApplication(sessionId);
    return null;
  }
  const store = options?.store ?? new LessonStore();
  const workspaceId = options?.workspaceId ?? promptSnippetWorkspaceId();
  const selected = selectActiveLessons(store.list(), {
    workspaceId,
    ...(options?.now !== undefined ? { now: options.now } : {}),
    ...(options?.taskTypes ? { taskTypes: options.taskTypes } : {}),
    ...(options?.tools ? { tools: options.tools } : {}),
    // P3：全局教训默认不注入，仅在 `LIRI_LESSON_GLOBAL` 打开时纳入。
    includeGlobal: isLessonGlobalEnabled(),
  });
  const rendered = renderLessonSection(selected);
  if (!rendered.text) {
    clearLessonApplication(sessionId);
    return null;
  }
  const now = options?.now ?? Date.now();
  // P2：记录本次注入（hits +1 / lastAppliedAt）。按**装配次数**计（≈ 每轮一次；
  // 模型重试时可能重复）—— 足够驱动复发/正向反馈，不额外新增埋点。
  store.recordApplication(
    rendered.injected.map((entry) => entry.id),
    now
  );
  const injectedIds = new Set(rendered.injected.map((entry) => entry.id));
  recordLessonApplication(
    sessionId,
    selected.filter((lesson) => injectedIds.has(lesson.id)),
    now
  );
  return DANGEROUS_uncachedSystemPromptSection(
    LESSON_SECTION_NAME,
    () => `## 教训（来自历史失败，人工启用，带有效期）\n${rendered.text}`,
    '教训随启用/停用/到期变化；放动态区以免击穿稳定前缀缓存'
  );
}
