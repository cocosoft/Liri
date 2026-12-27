# AuthUserStore.unbindAllFromTenant 损坏 fail-closed 方案

- Issue: [#879](https://github.com/cocosoft/Liri/issues/879) `[security][auth] AuthUserStore.unbindAllFromTenant 缺少 assertWritable，损坏存储下静默返回空数组而非 fail-closed（P2）`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/auth/AuthUserStore.ts`、`app/src/infrastructure/http/auth/__tests__/AuthUserStore.test.ts`

## 目标

损坏 users.json 时 unbindAllFromTenant 与其他写入口一致 fail-closed 抛 AUTH_USER_STORE_CORRUPT；合法存储行为不变。

## 方案

### Task 1（TDD）：写前 assertWritable

**Files:**
- Modify: `app/src/infrastructure/http/auth/AuthUserStore.ts`
- Test: `app/src/infrastructure/http/auth/__tests__/AuthUserStore.test.ts`

**Interfaces:**
- `unbindAllFromTenant(tenantId)` 方法开头（进入循环前）增加 `this.assertWritable();`。

**Steps:**
- [ ] **Step 1: 写失败测试**：临时 users.json 写入 `{}`；`new AuthUserStore(file)`（loadFailed=true）；调用 `store.unbindAllFromTenant('acme')` 捕获错误，断言 `error.code === 'AUTH_USER_STORE_CORRUPT'`（当前返回 [] 无异常失败）；另行合法 store 无绑定返回 []、有绑定正常解绑（已有/补充）。
- [ ] **Step 2: 验证失败**：未抛错。
- [ ] **Step 3: 最小实现**：方法开头 assertWritable。
- [ ] **Step 4: 验证通过**：AuthUserStore 全部测试 + 租户/认证回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- loadFailed=true ⇒ unbindAllFromTenant 抛 AUTH_USER_STORE_CORRUPT，不返回空数组；
- 合法存储无绑定返回 []（不保存）；有绑定正常解绑写盘与失败回滚保持；
- 既有 AuthUserStore/租户测试全部通过。

## Review Focus

- assertWritable 位于最前，避免任何内存/磁盘副作用；
- 保持既有写盘一次与回滚逻辑不变；
- 测试断言错误 code 而非仅 toThrow；
- 不影响 verify 等读取路径。
