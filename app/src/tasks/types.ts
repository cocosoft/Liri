/**
 * 原址转出 shim（2026-12-10，S4 期 1）
 *
 * 任务类型契约已下沉 `@openliri/tasks/types`（`packages/tasks`），
 * 使 `packages/tool-task` 等包可依赖契约而不 import app/src（R00-001 / R46）。
 * 本文件原样再导出，既有导入面不变。
 */
export * from '@openliri/tasks/types';
