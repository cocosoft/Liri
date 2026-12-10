/**
 * 原址转出 shim（2026-12-10，P1 context 核心下沉）。
 *
 * 实现已迁入 `packages/context-engine`；本文件仅按原路径再导出，使 app 侧既有
 * 相对/子路径导入零改动。新代码请直接依赖 `@openliri/context-engine`。
 */ export type { SystemPromptParts } from '@modules/context-engine/types/SystemPromptParts';
