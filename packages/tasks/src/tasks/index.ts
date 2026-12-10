/**
 * 任务核心包 barrel（2026-12-10，S4 期 1）
 *
 * 只承载**纯任务契约**：类型 / 状态、任务基类、注释任务、任务注册表与其持久化最小投影。
 * 任务子域（lro / evolution / cron / db / sources / 定时器装配）仍留在 app，
 * 待 `packages/ai` 与 `packages/agent` 就位后按分析报告 §8.1 分期迁入。
 */

export * from './types';
export * from './BaseTask';
export * from './NoteTask';
export * from './TaskRegistry';
export * from './taskStateStore';
