# SecurityPermissionView 条件异常 fail-closed 方案

- Issue: [#964](https://github.com/cocosoft/Liri/issues/964) `[security][permission] SecurityPermissionView.checkPermission 未捕获规则 condition 异常，异常规则导致权限判定抛错而非 fail-closed（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/security/PermissionManager.ts`、`app/tests/security/securityPermissionViewConditionError.test.ts`（新增）

## 目标

规则 condition 抛异常时日志记录并直接返回 false（fail-closed），不向调用方抛错；正常条件/默认语义保持不变。

## 方案

### Task 1（TDD）：condition try/catch fail-closed

**Files:**
- Modify: `packages/infra/src/security/PermissionManager.ts`
- Test: 新建 `app/tests/security/securityPermissionViewConditionError.test.ts`

**Interfaces:**
- `checkPermission` 内：
  ```ts
  let conditionError = false;
  const matchingRules = Array.from(this.rules.values()).filter((rule) => {
    if (rule.type !== type) return false;
    if (rule.name !== '*' && rule.name !== name) return false;
    if (rule.expiresAt && rule.expiresAt < new Date()) return false;
    if (rule.condition) {
      try {
        if (!rule.condition(context)) return false;
      } catch (error) {
        conditionError = true;
        logger.warn('权限规则条件执行异常（fail-closed）', {
          ruleId: rule.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    }
    return true;
  });
  if (conditionError) {
    logger.warn(
      `Permission check for ${type}:${name} - denied (condition error, fail-closed)`
    );
    return false;
  }
  ```
- 其余排序/匹配/默认返回逻辑不变；conditionError 优先于任何 allow 规则/defaultAllow。

**Steps:**
- [ ] **Step 1: 写失败测试**（import SecurityPermissionView/PermissionType from PermissionManager）：
  - view defaultAllow=true；addRule allow bash condition `() => { throw new Error('boom') }`；
  - `expect(() => view.checkToolPermission('bash')).not.toThrow()` 且 `view.checkToolPermission('bash') === false`（当前抛错失败）；
  - 正常 condition true allow 规则仍返回 true；condition false 返回 defaultAllow；同步 deny 等既有测试不回归。
- [ ] **Step 2: 验证失败**：异常抛出。
- [ ] **Step 3: 最小实现**：上述 catch/fail-closed。
- [ ] **Step 4: 验证通过**：新测试 + securityPermissionViewRefresh / LazySync / Immutability / 权限回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 任意匹配候选规则 condition 抛错 ⇒ checkPermission 返回 false 且不抛异常；
- 正常 condition/过期/类型/名称/排序/默认行为不变；
- 既有 SecurityPermissionView 测试全部通过。

## Review Focus

- catch 只记录 ruleId/错误消息，不输出上下文敏感数据；
- conditionError 一旦置位即使后续有 allow 规则也最终返回 false；
- 不修改规则对象/同步逻辑；
- 测试不依赖内部实现细节。
