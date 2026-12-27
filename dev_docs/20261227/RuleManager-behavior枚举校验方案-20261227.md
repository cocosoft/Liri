# RuleManager behavior 枚举校验方案

- Issue: [#1145](https://github.com/cocosoft/Liri/issues/1145) `[security][permission] RuleManager.loadRules 未校验 behavior 枚举，非法值记录被加载而非 fail-closed（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/RuleManager.ts`、`app/tests/permission/ruleManagerReloadStale.test.ts`（扩展）

## 目标

loadRules 记录级校验 behavior 必须为 PermissionBehavior 合法枚举（allow/deny/ask）；非法值按损坏 fail-closed；合法规则/迁移逻辑保持。

## 方案

### Task 1（TDD）：behavior 枚举校验

**Files:**
- Modify: `packages/infra/src/permission/RuleManager.ts`
- Test: `app/tests/permission/ruleManagerReloadStale.test.ts`

**Interfaces:**
- `isValidRuleRecord`：
  ```ts
  const VALID_RULE_BEHAVIORS: readonly string[] = [
    PermissionBehavior.ALLOW,
    PermissionBehavior.DENY,
    PermissionBehavior.ASK,
  ];
  ...
  return (
    typeof id === 'string' && id.length > 0 &&
    typeof behavior === 'string' && VALID_RULE_BEHAVIORS.includes(behavior) &&
    typeof toolName === 'string' && toolName.length > 0
  );
  ```
  - 注意 PermissionBehavior 枚举从 common 转出，比较使用枚举值；不改变返回类型断言（合法值即枚举）。
  - 校验位于 loadRules 解析后、hash/sourceLoaded/迁移前（复用 #553/#580 的 fail-closed 分支）。

**Steps:**
- [ ] **Step 1: 写失败测试**（扩展 ruleManagerReloadStale.test）：
  - 临时规则文件写入 `[{"id":"bad","behavior":"deny ","toolName":"bash","priority":1,...}]`；loadRules 后 `getRules()` []、`addRule` 不覆盖文件；
  - 写 behavior `'bogus'` 同样 []；修复为合法 allow/deny/ask 规则后 loadRules 恢复；当前非法行为加载成功 → 失败。
- [ ] **Step 2: 验证失败**：非法 behavior 被加载。
- [ ] **Step 3: 最小实现**：behavior 枚举校验。
- [ ] **Step 4: 验证通过**：ruleManagerReloadStale / ruleManagerAtomicWrite / toolRuleCrud / 权限回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 非法 behavior（含带空白/未知字符串）⇒ 损坏 fail-closed 空规则/拒绝覆盖/修复可恢复；
- 合法 allow/deny/ask 加载/迁移/去重/外部修改保持；
- 既有权限/规则测试全部通过。

## Review Focus

- 使用 PermissionBehavior 枚举而非散落字符串（CS02/CS01）；
- 不要求 behavior 做 trim（'deny ' 视为非法损坏，避免静默纠正）；
- 校验仍不限制可选字段缺省；
- 测试文件内容保持原样（拒绝覆盖断言）。
