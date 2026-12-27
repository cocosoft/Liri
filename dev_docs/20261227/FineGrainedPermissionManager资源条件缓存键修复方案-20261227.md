# FineGrainedPermissionManager 资源条件缓存键修复方案

- Issue: [#902](https://github.com/cocosoft/Liri/issues/902) `[security][permission] FineGrainedPermissionManager 缓存键忽略 resource 其余字段，resource.* 条件规则可命中错误缓存决策（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/FineGrainedPermissionManager.ts`、`app/tests/permission/fineGrainedCacheResourceCondition.test.ts`（新增）

## 目标

缓存键覆盖完整 resource 对象，使基于 `resource.*` 任意字段的声明式条件在不同 resource 上下文下不共享错误缓存；既有无扩展字段检查行为保持。

## 方案

### Task 1（TDD）：缓存键包含完整 resource

**Files:**
- Modify: `packages/infra/src/permission/FineGrainedPermissionManager.ts`
- Test: 新建 `app/tests/permission/fineGrainedCacheResourceCondition.test.ts`

**Interfaces:**
- `generateCacheKey(context)` payload 中：
  ```ts
  resource: context.resource ?? null,
  ```
  替换现有仅 `{id,type,name,path}` 子集（stableSerialize 已支持对象键排序、深度/环保护）。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时目录 FilePermissionStorage + createFineGrainedPermissionManager）：
  - `await manager.addRule({ id:'owner-allow', resourceId:'doc1', operation: OperationType.ALL, action: PermissionAction.ALLOW, condition: JSON.stringify({path:'resource.owner',op:'eq',value:'alice'}), priority:0, createdAt:1, updatedAt:1 })`；
  - context1 `{ userId:'u1', resource: {id:'doc1', type:ResourceType.FILE, name:'doc', path:'/doc', owner:'alice'} as Resource, operation: OperationType.READ }` ⇒ decision ALLOW；
  - context2 resource 仅 owner 改 'bob'（id/type/name/path 相同）⇒ decision 必须 ASK（当前缓存键相同命中 ALLOW 失败）；
- [ ] **Step 2: 验证失败**：bob 错误得到 ALLOW。
- [ ] **Step 3: 最小实现**：完整 resource 纳入 key。
- [ ] **Step 4: 验证通过**：新测试 + FineGrained/条件求值/权限判定回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- resource 扩展字段不同 ⇒ 不共享缓存，条件按真实上下文求值；
- 相同完整上下文仍命中缓存；缺失 resource 安全序列化为 null；
- 既有细粒度权限/条件/缓存测试全部通过。

## Review Focus

- stableSerialize 已排序键/处理环；完整 resource 中额外字段不会导致缓存键不稳定（对象键顺序稳定化）；
- 不改变 conditionEvaluator 的允许路径/安全限制；
- 测试临时目录清理；
- 不改变默认 ASK 与错误 DENY 语义。
