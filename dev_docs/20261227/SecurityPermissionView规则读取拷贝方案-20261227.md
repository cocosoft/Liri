# SecurityPermissionView 规则读取拷贝方案

- Issue: [#938](https://github.com/cocosoft/Liri/issues/938) `[security][permission] SecurityPermissionView getRule/getRules/exportRules 返回内部可变规则引用，可篡改 deny 规则 allowed/condition（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/security/PermissionManager.ts`、`app/tests/security/securityPermissionViewImmutability.test.ts`（新增或现有测试扩展）

## 目标

规则读取返回浅拷贝，修改返回值不影响内部规则与判定；内部写/同步行为不变。

## 方案

### Task 1（TDD）：读取拷贝

**Files:**
- Modify: `packages/infra/src/security/PermissionManager.ts`
- Test: 新建 `app/tests/security/securityPermissionViewImmutability.test.ts`

**Interfaces:**
- `getRules(): PermissionRule[]` ⇒ `Array.from(this.rules.values()).map((rule) => ({ ...rule }))`；
- `getRule(ruleId): PermissionRule | undefined` ⇒ `const rule = this.rules.get(ruleId); return rule ? { ...rule } : undefined;`；
- `exportRules(): PermissionRule[]` ⇒ 与 getRules 相同拷贝（继续先 ensureRulesSynced）；
- `addRule/updateRule/removeRule/importRules/clearRules/syncRulesFromMainModule` 内部不变。

**Steps:**
- [ ] **Step 1: 写失败测试**：
  - `const view = new SecurityPermissionView(true, 0)`（可注入 main source 或直接 addRule deny bash）；
  - `view.addRule({id:'deny-bash', type: PermissionType.TOOL, name:'bash', allowed:false, createdAt:new Date()})`；
  - `expect(view.checkToolPermission('bash')).toBe(false)`；
  - `const rule = view.getRule('deny-bash')!; rule.allowed = true; rule.name = 'other'; rule.condition = () => true;`
  - `expect(view.checkToolPermission('bash')).toBe(false)`（当前内部对象被改 allowed true/name other 可能变 true/默认 true 失败）；
  - 同样 `view.getRules()[0].allowed = true` / `view.exportRules()[0].allowed = true` 后仍 false；返回值修改不影响后续 getRule 读取。
- [ ] **Step 2: 验证失败**：返回值修改穿透内部规则。
- [ ] **Step 3: 最小实现**：三处返回浅拷贝。
- [ ] **Step 4: 验证通过**：新测试 + securityPermissionViewRefresh / securityPermissionViewLazySync / 权限回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- getRule/getRules/exportRules 返回拷贝；修改返回值不影响内部规则与 checkToolPermission；
- 同步规则/手工规则/updateRule 等内部读写仍正常；
- 既有 SecurityPermissionView 测试全部通过。

## Review Focus

- 浅拷贝保留 condition 函数引用（函数不可克隆，无需深拷贝）；
- getRule 不存在返回 undefined；
- exportRules 仍先 ensureRulesSynced；
- 不改变规则排序/匹配/过期/同步逻辑。
