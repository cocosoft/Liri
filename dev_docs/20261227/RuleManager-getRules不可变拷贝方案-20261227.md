# RuleManager.getRules 不可变拷贝方案

- Issue: [#1017](https://github.com/cocosoft/Liri/issues/1017) `[security][permission] RuleManager.getRules 返回内部规则对象引用，调用方可绕过写前守卫/持久化修改规则行为（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/RuleManager.ts`、`app/tests/permission/ruleManagerGetRulesImmutability.test.ts`（新增）

## 目标

getRules 返回数组及规则浅拷贝，调用方修改不污染内部规则/判定/磁盘；内部流程与既有调用方行为保持。

## 方案

### Task 1（TDD）：拷贝返回

**Files:**
- Modify: `packages/infra/src/permission/RuleManager.ts`
- Test: 新建 `app/tests/permission/ruleManagerGetRulesImmutability.test.ts`

**Interfaces:**
- `getRules(source?, behavior?)`：
  ```ts
  let filteredRules = this.rules.map((rule) => ({ ...rule }));
  ...
  return filteredRules.sort((a, b) => b.priority - a.priority);
  ```
  - 数组与元素均为浅拷贝，不暴露内部规则对象；
  - 其他过滤/排序/外部变化检查逻辑不变。

**Steps:**
- [x] **Step 1: 写失败测试**：
  - 临时 ruleSource 文件；manager.loadRules；`manager.addRule({... allow bash contentPattern '^git ', priority 1 ...})`；读取磁盘原内容；
  - `const rules = manager.getRules(); rules[0].behavior = PermissionBehavior.DENY; rules[0].contentPattern='^rm '; rules[0].priority=999;`
  - 断言再次 `manager.getRules()[0]` 仍 behavior allow、contentPattern '^git '、priority 1；磁盘内容不变；规则行为判定（如 `isRuleMatch`/`manager` 相关读取）不受影响；
  - `getRules(PermissionRuleSource.RULE_STORE)` 同样返回拷贝。
- [x] **Step 2: 验证失败**：修改泄漏到内部规则。
- [x] **Step 3: 最小实现**：返回 map 拷贝。
- [x] **Step 4: 验证通过**：新测试 + ruleManagerReloadStale/ruleManagerAtomicWrite/RuleManager/规则 CRUD/权限判定回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 getRules 返回值不影响内部规则、后续 getRules、磁盘与判定；
- 内部 add/remove/update/save/load/checkExternalChanges 行为保持；
- 既有权限/规则测试全部通过。

## Review Focus

- 规则字段为原始类型与 Date；浅拷贝不共享可写引用变化风险（Date 未修改）；
- 拷贝发生在过滤/排序前或后均可，保持排序/过滤语义；
- 不把内部调用（如 addRule 等直接读 this.rules）改为经 getRules；
- 测试临时目录清理。
