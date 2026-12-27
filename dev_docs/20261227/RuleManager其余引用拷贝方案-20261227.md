# RuleManager 其余引用拷贝方案

- Issue: [#1171](https://github.com/cocosoft/Liri/issues/1171) `[security][permission] RuleManager loadRules 返回值/getRuleById/addRule 入参仍暴露内部规则引用，可绕过持久化篡改规则（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/RuleManager.ts`、`app/tests/permission/ruleManagerGetRulesImmutability.test.ts`（扩展）

## 目标

loadRules 返回值、getRuleById 返回值和 addRule 入参均隔离拷贝，调用方无法绕过持久化修改内部规则；内部加载/判定行为保持。

## 方案

### Task 1（TDD）：三处拷贝

**Files:**
- Modify: `packages/infra/src/permission/RuleManager.ts`
- Test: `app/tests/permission/ruleManagerGetRulesImmutability.test.ts`

**Interfaces:**
- `loadRules()` 末尾：`return this.rules.map((rule) => ({ ...rule }));`
- `getRuleById(ruleId)`：
  ```ts
  const rule = this.rules.find((r) => r.id === ruleId);
  return rule ? { ...rule } : undefined;
  ```
- `addRule(rule)`：`nextRules.push({ ...rule });`

**Steps:**
- [ ] **Step 1: 写失败测试**（扩展 ruleManagerGetRulesImmutability.test）：
  - 构造 ruleObj 调用 manager.addRule(ruleObj)；修改 `ruleObj.behavior=DENY`, `ruleObj.contentPattern='^rm '` ⇒ getRules()/getRuleById(id) 仍 ALLOW/'^git '、磁盘不变（当前可能泄漏失败）；
  - `const byId = manager.getRuleById(id)!; byId.behavior=DENY;` ⇒ getRuleById/getRules 仍 ALLOW；
  - `const loaded = manager.loadRules(); loaded[0].behavior=DENY; loaded.push(...)` ⇒ getRules 仍原规则且长度不变；
  - 原 getRules 测试保持。
- [ ] **Step 2: 验证失败**：修改泄漏。
- [ ] **Step 3: 最小实现**：三处拷贝。
- [ ] **Step 4: 验证通过**：ruleManagerGetRulesImmutability / ruleManagerReloadStale / toolRuleCrud / 权限回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 addRule 入参/getRuleById 返回/loadRules 返回均不影响内部规则、getRules、磁盘；
- 内部加载/迁移/去重/判定行为不变；
- 既有权限/规则测试全部通过。

## Review Focus

- loadRules 返回值类型/数组长度不变；内部调用 ensureSnapshotBeforeWrite 仍忽略返回值；
- addRule 去重比较使用原入参逻辑不变，仅存储副本；
- Date 字段浅拷贝引用不影响字段级行为（测试验证 behavior/contentPattern）；
- 不改变排序/过滤。
