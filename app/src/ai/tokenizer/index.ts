/**
 * 原址转出 shim（2026-12-10，P1 context 拆包前置）。
 *
 * 实现已下沉 `packages/tokenBudget`（token 计量属预算域），本文件仅按原路径再导出，
 * 使 app 侧既有导入面零改动；packages 侧请直接依赖
 * `@modules/tokenBudget/tokenizer/*`。
 */
export * from '@modules/tokenBudget/tokenizer';
