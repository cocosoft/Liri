# 租户建号 JSON 请求体校验方案

- Issue: [#1269](https://github.com/cocosoft/Liri/issues/1269) `[security][auth] handleCreateTenantUser 未校验 JSON 请求体形状，null/非法 JSON 返回 500 而非 400（P3）`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/handlers/auth-handlers.ts`、`app/tests/http/tenantUserCreateValidation.test.ts`（扩展）

## 目标

handleCreateTenantUser 对非法 JSON / 非对象 body 返回 400，不进入字段读取 500；正常校验/创建保持。

**Files:**
- Modify: `app/src/infrastructure/http/handlers/auth-handlers.ts`
- Test: `app/tests/http/tenantUserCreateValidation.test.ts`

**Interfaces:**
- handleCreateTenantUser 开头（validateBindingTenantId 之后 try 内）：
  ```ts
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readRequestBody(req));
  } catch {
    json(res, 400, { error: { message: 'Invalid JSON body' } });
    return;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    json(res, 400, { error: { message: 'Request body must be an object' } });
    return;
  }
  const payload = parsed as {
    username?: unknown;
    password?: unknown;
    role?: unknown;
  };
  ```
  - 之后 username/password/role 原逻辑不变。

**Steps:**
- [x] **Step 1: 写失败测试**（扩展 tenantUserCreateValidation.test.ts）：
  - 新增 `makeRawReq(raw:string)` 或直接构造 Readable 从 raw UTF-8；
  - 测试 body `JSON.stringify(null)` / raw `'{bad'` 调用 handleCreateTenantUser(...,'acme') ⇒ status === 400（当前 500 失败），且 store 无新建用户（list 长度 0/users file 无）；
- [x] **Step 2: 验证失败**：status 500。
- [x] **Step 3: 最小实现**：JSON.parse/对象形状校验。
- [x] **Step 4: 验证通过**：tenantUserCreateValidation + tenantUserAdmin / auth 相关回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 非法 JSON / null / 数组 / 基础类型 body ⇒ 400（对象/非法 JSON 错误文案清晰），不建用户；
- 合法 body 原有校验（用户名/口令长度、role、重复）与创建保持；
- 既有测试全部通过。

## Review Focus

- 不改变 validateBindingTenantId 先返回 400 的顺序（租户非法优先 400 亦可；保持现有顺序）；
- 错误文案与其他 auth handler 的 `Invalid JSON body` / `Request body must be an object` 一致；
- 测试通过 Readable 构造 raw request；
- 不吞掉内部 store/save 错误（sendError 保持）。
