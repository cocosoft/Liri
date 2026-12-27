# FineGrainedPermissionManager 缓存版本异常 fail-closed 方案

- Issue: [#987](https://github.com/cocosoft/Liri/issues/987) `[security][permission] FineGrainedPermissionManager.checkPermission 的 getCacheVersion 异常在 try/catch 外抛出，未按 fail-closed 返回 DENY（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/FineGrainedPermissionManager.ts`、`app/tests/permission/fineGrainedCacheVersionError.test.ts`（新增）

## 目标

getCacheVersion 异常被捕获并返回 `{action: DENY, reason: 'Error checking permission'}`，不向调用方抛出；正常缓存语义保持。

## 方案

### Task 1（TDD）：版本获取纳入 fail-closed

**Files:**
- Modify: `packages/infra/src/permission/FineGrainedPermissionManager.ts`
- Test: 新建 `app/tests/permission/fineGrainedCacheVersionError.test.ts`

**Interfaces:**
- `checkPermission`：
  ```ts
  try {
    const storageVersion = this.storage.getCacheVersion
      ? await this.storage.getCacheVersion()
      : '';
    const cacheKey = `${this.generateCacheKey(context)}:${storageVersion}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    ... 原有读取规则/条件/决策/缓存逻辑 ...
  } catch (error) {
    await handleError(error, { module: 'permission:fine_grained', action: 'check_permission' });
    return { action: PermissionAction.DENY, reason: 'Error checking permission' };
  }
  ```
  （缓存键/缓存读取也移入 try；逻辑其余不变。）

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 FilePermissionStorage + createFineGrainedPermissionManager）：
  - 替换 `storage.getCacheVersion = async () => { throw new Error('stat-fail'); }`（TypeScript 存储接口允许可选方法）；
  - `await expect(manager.checkPermission(context)).resolves.toMatchObject({ action: PermissionAction.DENY })`（当前 rejects 失败）；
  - 恢复 getCacheVersion 后同一 context 正常按规则求值（如 ALLOW）并可命中缓存；
  - 错误存储仍返回 DENY（`handleError` 路径）。
- [ ] **Step 2: 验证失败**：异常抛出。
- [ ] **Step 3: 最小实现**：版本/缓存移入 try。
- [ ] **Step 4: 验证通过**：新测试 + FineGrained/权限回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- getCacheVersion 抛错 ⇒ checkPermission resolve DENY 不 reject；
- 正常缓存命中/失效与规则判定语义保持；
- 既有 FineGrained 测试全部通过。

## Review Focus

- 缓存键生成也在 try 内（stableSerialize 异常同样 fail-closed）；
- 错误原因保持 'Error checking permission' 文案契约；
- 测试 stub 后恢复原方法，避免影响其他测试；
- 不改变正常缓存 TTL/版本拼接格式。
