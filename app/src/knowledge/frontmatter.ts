// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * frontmatter 解析 —— **转发出口**（2026-12-01，packages 独立化 P2）
 *
 * 实现已下沉 `shared/utils/frontmatter.ts`（零依赖纯函数）：
 * `packages/docs` 的 FileDocsProvider 需要 `parseTags`，留在 app 会让 docs 反向依赖 app/src。
 * 本路径仍是 R03-002 登记的规范子入口（`knowledge/frontmatter`），消费者零改动。
 */

export * from '@shared/utils/frontmatter';
