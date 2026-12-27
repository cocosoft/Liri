# 非法 contentPattern 正则 fail-closed 与写入校验方案

- Issue: [#446](https://github.com/cocosoft/Liri/issues/446) `[security][permission] 非法 contentPattern 正则未校验且匹配异常吞错返回不匹配，deny 规则 fail-open 失效（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/types/PermissionRule.ts`、`packages/infra/src/security/PermissionManager.ts`、`packages/infra/src/permission/manager/ruleCrud.ts`、`app/tests/permission/invalidContentPatternFailClosed.test.ts`（新增）

## 目标

非法正则的 deny 规则必须 fail-closed（拦截）；allow/ask 不被放大；规则写入（add/update/import）拒绝非法正则并给出明确错误。

## 方案

### Task 1（TDD）：匹配阶段 fail-closed

**Files:**
- Modify: `packages/infra/src/permission/types/PermissionRule.ts`
- Modify: `packages/infra/src/security/PermissionManager.ts`
- Test: 新建 `app/tests/permission/invalidContentPatternFailClosed.test.ts`

**Interfaces:**
- `isRuleMatch` catch（正则编译/执行异常，忽略 `handleError` 日志）：
  - `return rule.behavior === PermissionBehavior.DENY;`（deny ⇒ 匹配/拦截；allow/ask ⇒ 不匹配）；
- `SecurityPermissionView.syncRulesFromMainModule` 内容规则 condition catch：`return true;`（该视图只同步 deny 规则，编译失败按工具级 deny 处理）。

**Steps:**
- [ ] **Step 1: 写失败测试**：
  - DENY 规则 `contentPattern: '['`，`isRuleMatch(rule,'bash',{command:'rm -rf /'})` ⇒ true（当前 false）；
  - ALLOW 同非法 pattern ⇒ false；
  - `setMainPermissionRuleSource` 注入该非法 deny，`new SecurityPermissionView(true,0).checkToolPermission('bash',{command:'ls'})` ⇒ false（当前 true）；
- [ ] **Step 2: 验证失败**：断言失败。
- [ ] **Step 3: 最小实现**：两处 catch fail-closed。
- [ ] **Step 4: 验证通过**：新测试 + `securityPermissionViewRefresh/LazySync` + 权限判定回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

### Task 2（TDD）：写入校验非法正则

**Files:**
- Modify: `packages/infra/src/permission/manager/ruleCrud.ts`
- Test: 同新测试文件（或 `toolRuleCrud.test.ts`）

**Interfaces:**
- helper `isValidRegexPattern(pattern: string): boolean`：`try { new RegExp(pattern); return true } catch { return false }`；
- `addRuleChecked`：非空 contentPattern 非法 ⇒ `{ ok:false, code:'invalid', message:'contentPattern 不是合法正则表达式' }`（在 collision/guards 前或后均可，建议 toolName 校验后立即校验）；
- `updateRuleChecked`：nextContentPattern 非法 ⇒ 同上 `{ok:false, code:'invalid'}`；
- `parseImportEntry`：rawPattern 字符串且非空但非法正则 ⇒ `{ ok:false, message: ...非法正则... }`，`importRulesChecked` 返回 invalid + index。

**Steps:**
- [ ] **Step 1: 写失败测试**：`addRuleChecked(manager,{behavior:DENY,toolName:'bash',contentPattern:'['})` ⇒ ok false code invalid；更新已有规则 contentPattern 为 `'('` ⇒ invalid；`importRulesChecked` 含非法 pattern ⇒ ok false code invalid 且零写入。
- [ ] **Step 2: 验证失败**：当前均允许写入。
- [ ] **Step 3: 最小实现**：helper + 三处校验。
- [ ] **Step 4: 验证通过**：新测试 + `toolRuleCrud` / `toolRuleParity` / 权限回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 非法正则 deny 匹配阶段 fail-closed；安全视图同样拒绝；
- allow/ask 非法正则不误匹配；
- add/update/import 拒绝非法 contentPattern 并给出 invalid；
- 既有权限判定/RBAC/规则 CRUD 测试全部通过。

## Review Focus

- 使用 `rule.behavior === PermissionBehavior.DENY`（枚举）而非字符串；
- 安全视图仅同步 deny 规则，返回 true 不会放大 allow；
- 合法空/未提供 pattern 不受校验影响；
- 不破坏原有的合法正则/通配/审批规则语义。
