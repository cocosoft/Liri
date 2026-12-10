/**
 * Extended Thinking 配置类型（infra 层，2026-12-10，S3 期 2 前置）
 *
 * 从 `app/src/ai/clients/thinking.ts` **下沉**纯类型部分（零运行时依赖），
 * 供 `AIProvider` 契约引用；app 侧原文件原样再导出（运行时函数仍留 app）。
 */

export type ThinkingEffort = 'low' | 'medium' | 'high';

export type ThinkingConfig =
  | { type: 'adaptive' }
  | { type: 'enabled'; budgetTokens: number }
  | { type: 'disabled' };

export interface ThinkingOptions {
  effort?: ThinkingEffort;
  budgetTokens?: number;
  enabled?: boolean;
}
