/**
 * 计划相关能力职责边界（#1618，2026-12-28）
 *
 * 统一 Plan 模式审阅产物、会话待办、团队看板与历史计划入口的唯一口径，
 * 供系统提示、/plan 命令与文档复用（CS01：禁止各处各写一份漂移文案）。
 */
export const PLAN_SURFACE_GUIDANCE = [
  '【计划职责边界】',
  '- Plan 模式审阅的唯一事实源：`plan` 工具 `action="submit"` 提交的 Markdown 产物（会话 metadata.planArtifact；含 revision/feedback/history）。',
  '- 会话内多步待办跟踪：`todo_write`（只表示执行进度，不是计划审批产物）。',
  '- 跨会话/团队任务看板：`kanban`（`kanban_cards` 持久化事实源）。',
  '- `/plan` 命令与旧 `plan` CRUD（create/update/execute 等）是历史兼容入口，不能替代 submit 作为 Plan 模式审阅产物。',
].join('\n');
