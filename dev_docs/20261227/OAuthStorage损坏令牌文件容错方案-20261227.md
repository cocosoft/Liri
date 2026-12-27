# OAuthStorage 损坏令牌文件容错方案

- Issue: [#491](https://github.com/cocosoft/Liri/issues/491) `[bug][oauth] OAuthStorage.listKeys 遇到单个损坏/缺 serverKey 的令牌文件即整批抛错，阻断其他有效令牌加载（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthStorage.ts`、`app/tests/oauth/oauthStorageCorruptFile.test.ts`（新增）

## 目标

单文件损坏/密钥不匹配/缺 serverKey 时记录错误并跳过，其他有效 token 正常列出；存储目录不可读/密钥缺失等系统级错误仍抛错。

## 方案

### Task 1（TDD）：listKeys 单文件容错

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthStorage.ts`
- Test: 新建 `app/tests/oauth/oauthStorageCorruptFile.test.ts`

**Interfaces:**
- `listKeys()` 遍历：
  - `files = await readdir(storageDir)` 的错误处理保持（ENOENT ⇒ []，其余抛错）；
  - 对每个 v2 文件：
    - 加密 key 惰性获取放在单文件 try 之外（`if (key === null) key = await this.getEncryptionKey();`）⇒ 密钥缺失/派生失败仍向上抛错；
    - 单文件 `try { const { serverKey } = await this.readTokenFile(...); if (!serverKey) { logger.error(...缺少 serverKey...); continue; } keys.push(serverKey); } catch (error) { logger.error(\`跳过无法读取的 OAuth 令牌文件 ${file}\`, error); continue; }`；
  - 非 v2 legacy 文件名逻辑不变（返回清洗 base）；
  - 外层 catch 仅剩目录级/密钥级错误（可保留）。
- `loadToken`/`deleteToken`/`deleteAllTokens` 不变。

**Steps:**
- [ ] **Step 1: 写失败测试**：临时 dir storage；`saveToken('good', token)`；手工写入 `v2_00000000000000000000000000000000.token.enc`，内容为无法解密的文本/坏 JSON；`await storage.listKeys()` 返回 `['good']`（当前抛错失败）；`loadToken('good')` 仍等于原 token；目录路径为普通文件仍 rejects（#127 契约）。
- [ ] **Step 2: 验证失败**：listKeys 抛错。
- [ ] **Step 3: 最小实现**：单文件 try/catch 跳过 + 日志。
- [ ] **Step 4: 验证通过**：新测试 + `oauthStorageReliability` / `oauthProviderStoreHardening` / `mcpAuthTokenValidation` 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 单文件损坏/缺 serverKey 不影响其他有效 key 列出与加载；
- 目录不可读/路径为文件/加密密钥缺失仍抛错；
- legacy 文件名与 #127 语义保持；
- 新测试与既有 OAuthStorage/OAuth 测试全部通过。

## Review Focus

- 密钥获取在单文件 catch 之外，避免把关键配置缺失静默成空列表；
- 损坏文件不自动删除（保留取证/人工处理），仅跳过并记录 error；
- 日志包含文件名但不泄露密文/token 内容；
- 保持 #127 “目录路径异常不吞错”契约。
