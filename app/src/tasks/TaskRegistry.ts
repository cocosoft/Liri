/**
 * 原址转出 shim（2026-12-10，S4 期 1）
 *
 * `TaskRegistry` / `taskRegistry` 单例已下沉 `@openliri/tasks/TaskRegistry`
 * （持久化经 `TaskStateStore` 最小投影注入，DB 装配仍留 app）。
 * 本文件原样再导出，既有导入面与单例身份不变。
 */
export * from '@openliri/tasks/TaskRegistry';
