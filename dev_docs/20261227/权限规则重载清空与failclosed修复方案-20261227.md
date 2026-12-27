# 权限规则重载清空与 fail-closed 修复方案

- Issue: [#389](https://github.com/cocosoft/Liri/issues/389) `[security][permission] RuleManager.loadRules 文件删除/损坏后保留陈旧规则且 sourceLoaded 未复位，外部删除不生效并可能覆盖损坏文件（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/RuleManager.ts`、`app/tests/permission/ruleManagerReloadStale.test.ts`（新增）

## 目标

loadRules 每次重载以磁盘为准：文件不存在 ⇒ 空规则；文件损坏 ⇒ 空规则且拒绝覆盖写；修复后可恢复；不回归迁移/去重/原子写。

## 方案

### Task 1（TDD）：loadRules 入口重置内存状态

**Files:**
- Modify: `packages/infra/src/permission/RuleManager.ts`
- Test: 新建 `app/tests/permission/ruleManagerReloadStale.test.ts`

**Interfaces:**
- `loadRules()` 入口（try 之前/开头）：
  ```ts
  this.rules = [];
  this.sourceLoaded = false;
  ```
  - 不重置 `rulesFileHash`：成功分支按新内容计算；文件不存在分支按原逻辑 `rulesFileHash=null`；JSON 解析失败保留旧 hash 供 `checkExternalChanges` 检测后续修复重载；
- 成功解析分支继续设置 rules/hash/sourceLoaded=true 并执行迁移/去重；
- 文件不存在分支：rules 已在入口为空、hash=null、sourceLoaded=true（允许首次写盘）；
- 解析失败 catch 保持 `sourceLoaded=false`（已由入口设置），`ensureSnapshotBeforeWrite` 返回 false，saveRules 因磁盘文件存在拒绝覆盖；
- 不改变 `saveRules` 原子写/失败传播（#201）。

**Steps:**
- [ ] **Step 1: 写失败测试**：
  - 加载并 addRule 一条规则后删除文件 → `loadRules()` → `getRules()` 为空（当前保留旧规则）；
  - 加载并 addRule 后写入 `{bad` → `loadRules()` → `getRules()` 为空；再 `addRule` 不覆盖磁盘（文件内容仍 `{bad`）；当前返回旧规则且覆盖文件；
  - 修复文件为合法数组 → `loadRules()` 恢复规则；
  - 正常 load/add/clear 回归。
- [ ] **Step 2: 验证失败**：删除/损坏断言失败。
- [ ] **Step 3: 最小实现**：入口清空 rules 与 sourceLoaded。
- [ ] **Step 4: 验证通过**：新测试 + `ruleManagerAtomicWrite` / `toolRuleParity` / `toolRuleCrud` / `PermissionCheckerInbox` / RBAC 判定回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 删除/损坏后内存规则为空、不再使用陈旧规则；
- 损坏文件时写操作被拒绝且文件保持不变；修复后 reload 恢复；
- 既有规则加载/迁移/去重/原子写/权限判定测试全部通过。

## Review Focus

- 不清空 `rulesFileHash` 以保留外部修复重试检测能力（成功/缺失分支覆盖之）；
- `checkExternalChanges` 文件删除分支调用 loadRules 后规则确实为空；
- 损坏文件下 `addRule/removeRule/clearRules` 的写前守卫返回 false 不再写盘；
- 不改动 `saveRules` 的异常传播与临时文件逻辑。
