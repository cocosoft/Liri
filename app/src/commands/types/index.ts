// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 命令类型 —— **转发出口**（2026-12-01，packages 独立化 P2）
 *
 * 实现已迁入 `packages/infra/src/utils/commandContract/index.ts`（与 `utils/toolContract/` 同法）：
 * `packages/docs` 需要 `Command` 类型，留在 app 会让 docs 反向依赖 app/src。
 * 本路径保持既有 `@modules/commands/types` 出口，app 内消费者零改动。
 */

export * from '@openliri/infra/utils/commandContract';
