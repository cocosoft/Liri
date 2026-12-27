# Provider 乐观锁版本单调递增修复方案

- Issue: [#421](https://github.com/cocosoft/Liri/issues/421) `[bug] 同一秒内供应商乐观锁失效：updated_at 秒级不递增导致 stale 写入成功`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ProviderManager.ts`
  - `app/tests/ai/providerMutationAtomicity.test.ts`（追加用例）

## 1. 目标与根因

`updateProvider()` 的版本 token 为秒级 `updated_at`，更新时直接写 `now`；同一秒内两次更新版本值不变，携带旧 `expectedRevision` 的 stale 写入仍能通过 WHERE 校验。

**成功标准**：每次成功更新后 `updated_at` 严格大于更新前值（`Math.max(now, existing.updatedAt + 1)`）；同一秒内旧 expectedRevision 的第二次写入抛 `PROVIDER_STALE_WRITE` 且不覆盖第一次结果；既有更新/乐观锁语义保持。

## 2. 实施原则

- 仅改 `updateProvider` 的 `updated_at` 绑定为单调递增；不迁移 schema、不改前端。
- 版本漂移仅在极端高频写入时出现少量秒级前移，日期展示不受影响。
- TDD：spy `Date.now` 冻结同一秒，确定性复现同秒碰撞。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 在 `app/tests/ai/providerMutationAtomicity.test.ts` 追加用例：
  - import `spyOn`；
  - `const dateSpy = spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);`（固定秒值）；
  - create Provider（apiKey 可空/默认）得到 `rev0 = rec.updatedAt`；
  - try/finally 内：
    1. `updated = await as(() => manager.updateProvider(id, { name:'Rapid 1', expectedRevision: rev0 }))`；断言 `updated.updatedAt > rev0`；
    2. 第二次 `updateProvider(id, { name:'Rapid 2', expectedRevision: rev0 })` ⇒ 期望抛 `PROVIDER_STALE_WRITE`（当前不抛，RED）；
    3. 断言 `getProvider(id).name === 'Rapid 1'`；
  - finally `dateSpy.mockRestore()`。
- 先运行确认失败（RED）。

### Task 2：实现

- `ProviderManager.updateProvider`（约 line 648）：
  ```ts
  const nextUpdatedAt = Math.max(now, existing.updatedAt + 1);
  fields.push('updated_at = ?');
  values.push(nextUpdatedAt);
  ```
  其余 stale WHERE / changes 检查 / pendingCredential 顺序不变。

### Task 3：验证与交付

- 运行 `providerMutationAtomicity.test.ts` + `providerManagerOwnerScope` / `providerSyncIdempotent` / `providerExactModelMapping`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #421`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 冻结时钟确定性测试同秒 stale 拒绝与版本递增；既有 stale key/delete/owner 测试继续通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 高频写入 updated_at 略领先当前时间 | 仅当同一秒多次写入时 +1 秒；显示格式按日期/秒不敏感；版本语义优先 |
| 无 expectedRevision 的更新 | 无条件更新仍成功；版本继续单调递增便于后续客户端使用 |
| 旧客户端预期 updatedAt===now | 测试/接口未承诺等于当前时间，仅作版本 token |

## 6. 明确不做

- 不改 `updated_at` 存储单位（避免影响前端 `new Date(ts*1000)` 与所有读取方）。
- 不改 `createProvider` 初始 `updated_at`。
- 不改 D9 API 错误码/响应。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #421）
- `ProviderManager.updateProvider`：`updated_at` 改为 `Math.max(now, existing.updatedAt + 1)`，每次成功更新版本严格递增，同秒旧 expectedRevision 写入被 WHERE 校验拒绝（409）。
- `providerMutationAtomicity.test.ts` 追加用例（spy `Date.now` 冻结同一秒）：首更新版本递增、携带 rev0 第二次更新抛 `PROVIDER_STALE_WRITE` 且名称保持第一次结果。
- 验证：定向回归 **21 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`src/entrypoints/mcp-memory.ts` 既有类型错误）阻断，本次改动文件无类型报错。
