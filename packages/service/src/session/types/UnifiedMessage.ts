/**
 * 会话消息模型出口（原实现已下沉 `shared/types/unified-message.ts`，2026-12-01）
 *
 * 为什么下沉：`packages/channels` 的消息路由需要 `MessageType` / `MessageRole`，
 * 而 `packages/service` 已依赖 channels ⇒ 若 channels 反向取本模块即形成包级双向依赖。
 * 下沉到 `shared/`（两者共同下界）后环被拆开；本文件保留原路径出口
 * `@openliri/service/session/types/UnifiedMessage` / `@modules/session/types/UnifiedMessage`，
 * 既有消费者零改动。
 */
export * from '@shared/types/unified-message';
