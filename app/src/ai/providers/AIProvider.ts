/**
 * 原址转出 shim（2026-12-10，S3 期 2）
 *
 * Provider 契约（`AIProvider` / `ChatOptions` / `ProviderConfig` / 生成与视觉类型）
 * 已下沉 `@openliri/infra/utils/aiContract`（`provider.ts` / `generation.ts`），
 * 使 `packages/*` 可依赖契约而不 import app/src。本文件原样再导出，既有导入面不变。
 */
export * from '@openliri/infra/utils/aiContract/provider';
export * from '@openliri/infra/utils/aiContract/generation';
export * from '@openliri/infra/utils/aiContract/types';
