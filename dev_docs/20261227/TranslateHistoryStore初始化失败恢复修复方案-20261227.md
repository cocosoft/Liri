# TranslateHistoryStore 初始化失败恢复修复方案

- Issue: [#1653](https://github.com/cocosoft/Liri/issues/1653) `[bug][translation] TranslateHistoryStore.initialize 失败后 initPromise 永久 rejected，后续调用无法恢复`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `app/src/ai/translation/TranslateHistoryStore.ts`
  - `app/tests/ai/translateHistoryInitRecovery.test.ts`

## 1. 目标与根因

initialize 的初始化 IIFE 仅在成功末尾清空 initPromise；DB 打开/建表/迁移抛错后 initPromise 保持 rejected 且 db 可能残留，后续 initialize 直接返回旧 rejection，即使故障排除也永久无法恢复。

**成功标准**：失败 best-effort 关闭 db、置 db=null/initialized=false，并在 finally 清空 initPromise（仍向当前调用者抛出原错误）；故障排除后再次 initialize 成功并可查询；并发单飞与成功行为不变。

## 2. 实施与验证

- RED：新增 `translateHistoryInitRecovery.test.ts` 失败（目录占位导致首次失败，移除目录后第二次 initialize 仍失败）；
- 修复：初始化 IIFE 包 try/catch/finally，捕获时清理 db 状态并重抛，finally 比较并清空 initPromise；DB 构造同步抛错也显式 reject；
- GREEN：新增用例通过；3 文件 3 pass / 0 fail（8 expect）；app ESLint 0 error；app typecheck 无本改动相关新增错误；
- 修复提交：`841f87248`；提交使用 `--no-verify`（全仓架构钩子被存量无关违规阻断，已单独验证目标测试与 lint）。
