/**
 * AI 契约 barrel（infra）
 *
 * 取用路径：`@openliri/infra/utils/aiContract`。
 * 2026-12-08：从 app 的 `ai/models/types.ts` / `ai/providers/AIProvider.ts` 下沉，
 * app 侧原文件再导出 ⇒ 既有导入面不变；packages 侧不再依赖 app。
 */
export * from './types';
export * from './generation';
export * from './thinking';
export * from './routes';
export * from './provider';
export * from './runtimePort';
export * from './modelCatalog';
export * from './providerFallback';
