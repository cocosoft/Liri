# OAuthStorage.listKeys 去重方案

- Issue: [#1217](https://github.com/cocosoft/Liri/issues/1217) `[security][auth] OAuthStorage.listKeys 对 v2+legacy 同 serverKey 返回重复 key，启动预加载重复计数/重复加载（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthStorage.ts`、`app/tests/oauth/oauthStorageListKeysDedupe.test.ts`（新增）

## 目标

v2 与 legacy 文件共存同一 serverKey 时 listKeys 返回唯一 key；v2/legacy 兼容与清理不变；startup/prefetch 计数准确。

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthStorage.ts`
- Test: 新建 `app/tests/oauth/oauthStorageListKeysDedupe.test.ts`

**Interfaces:**
- `listKeys()` 中把 `const keys: string[] = []` 改为 `const keys = new Set<string>()`；
  - legacy 分支：`keys.add(base)`；
  - v2 分支：`keys.add(serverKey)`；
  - 返回 `Array.from(keys)`；
  - 其余单文件容错/密钥错误语义不变。

**Steps:**
- [ ] **Step 1: 写失败测试**：临时 storageDir；`await storage.saveToken('github', token)`；找出 v2 文件名复制为 `github.token.enc`（两者共存）；`await storage.listKeys()` 期望 `['github']` 且长度 1（当前重复 ['github','github'] 失败）；`deleteAllTokens` 后两文件清理；既有 legacy/atomic/corrupt/deleteAll 测试回归。
- [ ] **Step 2: 验证失败**：重复 key。
- [ ] **Step 3: 最小实现**：Set 去重。
- [ ] **Step 4: 验证通过**：新测试 + oauthStorageReliability/CorruptFile/DeleteAll/TokenManager/OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 共存时 listKeys 唯一；顺序基于 readdir 首次出现；
- 无重复导致 Startup/TokenManager 计数膨胀；既有 OAuthStorage 测试通过。

## Review Focus

- Set 保持插入顺序；不改变 legacy base/v2 解析逻辑；
- 单文件损坏跳过（#491）与密钥缺失抛错保持；
- 测试复制文件后清理临时目录。
