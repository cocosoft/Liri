/**
 * 原址转出 shim（2026-12-10，S5 期 1）
 *
 * 纯类型契约已下沉 `shared/types/orchestrationSnapshot`，供 `packages/agent` 依赖
 * 而不 import app/src（R00-001）。本文件原样再导出，既有导入面不变。
 */
export * from '@shared/types/orchestrationSnapshot';
