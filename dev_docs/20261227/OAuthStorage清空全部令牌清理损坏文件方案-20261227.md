# OAuthStorage 清空全部令牌清理损坏文件方案

- Issue: [#532](https://github.com/cocosoft/Liri/issues/532) `[bug][oauth] OAuthStorage.deleteAllTokens 依赖 listKeys，损坏/缺元数据的 token 文件无法清除（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthStorage.ts`、`app/tests/oauth/oauthStorageDeleteAll.test.ts`（新增）

## 目标

`deleteAllTokens` 清理 tokens 目录下所有 `.token.enc` 文件（含损坏/缺元数据/legacy），不依赖解密；目录不存在 no-op；其他目录错误抛错。

## 方案

### Task 1（TDD）：deleteAllTokens 直接遍历删除

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthStorage.ts`
- Test: 新建 `app/tests/oauth/oauthStorageDeleteAll.test.ts`

**Interfaces:**
- `deleteAllTokens()`：
  ```ts
  let files: string[];
  try {
    files = await readdir(this.storageDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let deleted = 0;
  for (const file of files) {
    if (!file.endsWith('.token.enc')) continue;
    try {
      await unlink(join(this.storageDir, file));
      deleted += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  logger.info(`All tokens deleted (${deleted} files)`);
  ```
- 不调用 listKeys/deleteToken（不尝试解密）。
- 保留 listKeys #491 单文件跳过与目录错误语义。

**Steps:**
- [x] **Step 1: 写失败测试**（临时 dir storage）：
  - `saveToken('good', validToken)`；手工写入损坏 `v2_00000000000000000000000000000000.token.enc`（'not-a-ciphertext'）与 legacy `github.token.enc`（任意内容）；调用 `deleteAllTokens()`；断言目录中以 `.token.enc` 结尾文件为空、`listKeys()` 返回 []；当前损坏 v2 残留失败；
  - 目录不存在：`createOAuthStorage(join(dir,'missing')).deleteAllTokens()` 不抛错；
  - 存储路径为普通文件：`deleteAllTokens()` 抛错（不吞目录级错误）。
- [x] **Step 2: 验证失败**：损坏文件残留。
- [x] **Step 3: 最小实现**：readdir + unlink 所有 .token.enc。
- [x] **Step 4: 验证通过**：新测试 + `oauthStorageReliability` / `oauthStorageCorruptFile` / MCPAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- deleteAllTokens 后目录无 `.token.enc`（有效/损坏/legacy 全清）；
- 目录不存在 no-op；目录路径异常抛错；
- listKeys 及 load/save 行为不回归；
- 既有 OAuthStorage/OAuth 测试全部通过。

## Review Focus

- 只删除 `.token.enc` 后缀文件，不误删目录中其他文件/临时文件（.tmp 可留待清理）；
- ENOENT 目录 no-op 与其他错误抛错；
- 删除单文件 ENOENT 忽略（并发删除竞态）；
- 日志只记录数量不泄露 token。
