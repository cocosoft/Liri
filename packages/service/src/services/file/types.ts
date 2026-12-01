/**
 * MIT License
 * Copyright (c) 2026 190615273@qq.com
 *
 * 文件管理系统 — 类型出口
 *
 * 2026-12-01（packages 独立化 P2）：实现已整表下沉 `shared/types/file-registry.ts`
 * （`packages/channels` 入站文件需要这些类型，service 不得与 channels 形成包级双向依赖）。
 * 本文件保留原路径出口 `@openliri/service/services/file/types`，消费者零改动。
 */
export * from '@shared/types/file-registry';
