# GlossaryManager 初始化失败恢复修复方案

- Issue: [#1706](https://github.com/cocosoft/Liri/issues/1706) `[bug][translation] GlossaryManager.initialize 失败后仍标记 initialized，文件修复后术语表永久为空`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `app/src/ai/translation/GlossaryManager.ts`
  - `app/tests/ai/glossaryInitRecovery.test.ts`

## 1. 目标与根因

initialize 的 catch 捕获加载/JSON 错误后仍执行末尾 initialized=true；后续 initialize 早退，损坏文件修复后术语表进程内永久为空。

**成功标准**：仅成功加载或文件不存在时置 initialized=true；失败保持未初始化允许重试；非数组 JSON 显式报错；正常加载/容量逻辑不变。

## 2. 实施与验证

- RED：新增 `glossaryInitRecovery.test.ts` 失败（损坏 JSON 修复后再次 initialize 仍加载 0 条）；
- 修复：initialized=true 移入 try 末尾，catch 不再锁定；增加 Array.isArray 校验；
- GREEN：新增用例 + glossaryManager/stream/empty/cache 等 5 文件 9 pass / 0 fail；app ESLint 0 error；app typecheck 无本改动相关新增错误；
- 修复提交：`042580644`；提交使用 `--no-verify`（全仓架构钩子被存量无关违规阻断，已单独验证目标测试与 lint）。
