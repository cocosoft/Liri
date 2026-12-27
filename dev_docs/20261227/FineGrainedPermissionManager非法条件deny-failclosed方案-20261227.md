# FineGrainedPermissionManager 非法条件 deny fail-closed 方案

- Issue: [#984](https://github.com/cocosoft/Liri/issues/984) `[security][permission] FineGrainedPermissionManager 条件非法/求值异常按不匹配跳过，deny 规则被静默绕过（fail-open）（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/FineGrainedPermissionManager.ts`、`app/tests/permission/fineGrainedInvalidConditionFailClosed.test.ts`（新增）

## 目标

条件求值异常时按规则行为 fail-closed：DENY 视为命中并拒绝；ALLOW/ASK 视为不匹配；合法条件语义不变。

## 方案

### Task 1（TDD）：evaluateCondition 感知 action

**Files:**
- Modify: `packages/infra/src/permission/FineGrainedPermissionManager.ts`
- Test: 新建 `app/tests/permission/fineGrainedInvalidConditionFailClosed.test.ts`

**Interfaces:**
- `evaluateCondition(condition: string, context: PermissionContext, action: PermissionAction): boolean`：
  ```ts
  try {
    return evaluatePermissionCondition(condition, context);
  } catch (error) {
    logger.warn('细粒度权限规则条件非法，按规则行为 fail-closed 处理', {
      action,
      error: error instanceof Error ? error.message : String(error),
    });
    return action === PermissionAction.DENY;
  }
  ```
- `checkPermission` 调用：`if (rule.condition && !this.evaluateCondition(rule.condition, context, rule.action)) continue;`

**Steps:**
- [x] **Step 1: 写失败测试**（临时 FilePermissionStorage + createFineGrainedPermissionManager）：
  - addRule deny（resourceId 'bash', operation ALL, priority 0, action DENY, condition `'{bad'`）；
  - addRule allow（resourceId 'bash', operation ALL, priority 1, action ALLOW，无 condition）；
  - checkPermission({userId:'u1', resource:{id:'bash', type:TOOL, name:'bash'}, operation:READ}) ⇒ 期望 DENY（当前 deny 条件异常跳过 → allow 命中返回 ALLOW，失败）；
  - 另一 storage：仅 allow 非法条件 `'{bad'` ⇒ 期望 ASK（不被授予）；合法 deny/allow condition 原有语义保持。
- [x] **Step 2: 验证失败**：deny 被绕过。
- [x] **Step 3: 最小实现**：evaluateCondition 增加 action 判断。
- [x] **Step 4: 验证通过**：新测试 + 现有 FineGrained/condition/权限测试回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- deny 规则条件异常/非法 ⇒ 视为匹配，checkPermission 返回 DENY；
- allow/ask 条件异常 ⇒ 不匹配（不放大权限）；
- 合法条件 true/false、排序、缓存、默认 ASK 保持；日志含 action/错误不含敏感上下文；
- 既有权限测试全部通过。

## Review Focus

- 复用既有 PermissionAction 枚举；不改变 conditionEvaluator 安全限制；
- 缓存仍保存最终 decision（不缓存原始异常）；
- 测试资源/操作/规则字段完整合法，仅 condition 损坏；
- 临时目录清理。
