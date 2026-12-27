# AuthUserStore.getUser 不可变拷贝修复方案

- Issue: [#857](https://github.com/cocosoft/Liri/issues/857) `[security][auth] AuthUserStore.getUser 返回内部可变记录引用，调用方可绕过 save 修改角色/租户/口令哈希（P2）`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/auth/AuthUserStore.ts`、`app/src/infrastructure/http/auth/__tests__/AuthUserStore.test.ts`

## 目标

getUser 返回浅拷贝，不暴露内部可变记录；内部流程行为不变。

## 方案

### Task 1（TDD）：返回拷贝

**Files:**
- Modify: `app/src/infrastructure/http/auth/AuthUserStore.ts`
- Test: `app/src/infrastructure/http/auth/__tests__/AuthUserStore.test.ts`

**Interfaces:**
- `getUser(username: string): StoredAuthUser | undefined`：
  ```ts
  const user = this.users.get(username);
  return user ? { ...user } : undefined;
  ```

**Steps:**
- [ ] **Step 1: 写失败测试**：临时 users.json；`store.addUser('immut-user','pw','user')`；取 `const user = store.getUser('immut-user')!; user.role='admin'; user.tenantId='evil'; user.passwordHash='tampered'`；再次 `store.getUser('immut-user')` 应仍 role 'user'、tenantId undefined、passwordHash 原值且 `verify('immut-user','pw')` true；当前内部对象被改导致失败。
- [ ] **Step 2: 验证失败**：修改泄漏到内部状态。
- [ ] **Step 3: 最小实现**：返回浅拷贝。
- [ ] **Step 4: 验证通过**：AuthUserStore 全部测试 + 登录/注册/租户绑定回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 getUser 返回对象不影响内部记录与后续判定/持久化；
- 内部 verify/setUserTenant/unbind 等仍操作内部记录（不改为通过 getUser）；
- 既有 AuthUserStore/认证测试全部通过。

## Review Focus

- 浅拷贝字段均为原始类型（无嵌套可变结构）；
- 不存在返回 undefined；
- 不改变返回值字段/类型语义（调用方只读兼容）；
- 测试不依赖内部私有状态。
