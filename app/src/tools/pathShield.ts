// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 路径屏蔽 —— **转发出口**（2026-12-01，packages 独立化 P2）
 *
 * 实现已迁入 `packages/infra/src/security/pathShield.ts`（零依赖纯函数）：
 * `packages/evals` 需要同一份防泄题判据，留在 app 会让 evals 反向依赖 app/src。
 * 本路径保持既有消费者（`shieldGuard` / `ToolRegistry` / 测试）零改动。
 */

export * from '@openliri/infra/security/pathShield';
