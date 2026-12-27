# createProvider 生效 isActive / sortIndex 修复方案

- Issue: [#257](https://github.com/cocosoft/Liri/issues/257) `[bug] createProvider 忽略 isActive/sortIndex：INSERT 写死启用与排序 0`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ProviderManager.ts`
  - `app/tests/ai/providerMutationAtomicity.test.ts`（追加用例）

## 1. 目标与根因

`CreateProviderParams` 声明并提供 `isActive` / `sortIndex`（`ProviderAPI.toCreateProviderParams` 已透传），但 `ProviderManager.createProvider()` 的 INSERT 将 `is_active`/`sort_index` 写死为 `1`/`0`，参数被忽略。

**成功标准**：`createProvider({isActive:false, sortIndex:7})` 返回并落库 `isActive=false`、`sortIndex=7`；缺省仍为 `true`/`0`；不影响凭据写入顺序（#199）与事务顺序（#192）。

## 2. 实施原则

- 仅改 INSERT 的两列参数绑定，新增 `is_active` 占位符与 `params.isActive === false ? 0 : 1`、`params.sortIndex ?? 0` 绑定值。
- TDD 先写真实临时 DB 用例。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 在 `app/tests/ai/providerMutationAtomicity.test.ts` 追加用例（复用现有临时 DB manager）：
  - `createProvider({ name:'Inactive', providerType:'openai', baseUrl:'https://example.invalid/v1', isActive:false, sortIndex:7 })`；
  - 断言返回 `isActive === false`、`sortIndex === 7`；
  - 再创建缺省参数 provider，断言 `isActive === true`、`sortIndex === 0`。
- 先运行确认失败（RED）。

### Task 2：实现

- `ProviderManager.createProvider()` INSERT：
  - 列不变，VALUES 中 `is_active` 改为 `?`；
  - 参数按顺序插入 `params.isActive === false ? 0 : 1`、`params.sortIndex ?? 0`。

### Task 3：验证与交付

- 运行 `providerMutationAtomicity.test.ts` + `providerCreateFields` / `providerManagerOwnerScope`；`app` typecheck、改动文件 ESLint；提交修复（`Fixes #257`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 真实 DB 断言落库字段生效与缺省值；既有 stale/删除顺序/凭据顺序用例继续通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 参数占位符错位 | 测试覆盖字段与既有 providers 字段断言；SQL 列与值一一对齐 |
| 老调用方未传 | `??`/`=== false` 保持既有默认 true/0 |

## 6. 明确不做

- 不改 `updateProvider` / `toggleProvider`（已支持）。
- 不改 API 映射层（#247 已透传）。
- 不改排序 UI/查询逻辑。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #257）
- `ProviderManager.createProvider()` INSERT：`is_active` / `sort_index` 改为参数绑定 `params.isActive === false ? 0 : 1`、`params.sortIndex ?? 0`；缺省保持启用/0。
- `providerMutationAtomicity.test.ts` 追加断言：`isActive:false, sortIndex:7` 落库生效，缺省为 `true`/`0`。
- 验证：后端定向回归 **19 pass / 0 fail**；`app` typecheck 通过；改动文件 ESLint 0 error。
