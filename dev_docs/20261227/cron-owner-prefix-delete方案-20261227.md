# 租户前缀删除精确匹配修复方案

- Issue: [#525](https://github.com/cocosoft/Liri/issues/525) `[bug] CronJobStore.deleteByOwnerPrefix 未转义 LIKE 通配符可能误删其他租户任务`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`app/tests/tasks/cron/cronOwnerPrefixDelete.test.ts`

## 目标

`deleteByOwnerPrefix(prefix)` 仅删除 `owner_key` 以该前缀**精确、大小写敏感**开头的任务；含 `_`/`%` 的租户前缀不得成为通配符误删其他租户数据。

## 方案

### Task 1（TDD）：substr 精确前缀匹配

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Test: 新建 `app/tests/tasks/cron/cronOwnerPrefixDelete.test.ts`

**行为：**
- 空前缀直接返回 0；
- SQL 改为 `DELETE FROM cron_jobs WHERE substr(owner_key, 1, length(?)) = ?`，参数 `[prefix, prefix]`；
- 返回 `this.changes ?? 0` 保持不变。

**Steps:**
- [x] **Step 1: 写失败测试**：创建 `acme_corp:a`、`acme_corp:b`、`acmeXcorp:a`、`acme%corp:a` 等任务；`deleteByOwnerPrefix('acme_corp:')` 返回 2 且仅删除 `acme_corp:` 前缀任务；`deleteByOwnerPrefix('acme%:')` 不误删其他；空前缀返回 0。
- [x] **Step 2: 验证失败**：当前 LIKE 会因 `_`/`%` 通配符多删。
- [x] **Step 3: 最小实现**：substr 精确比较。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 含 `_`、`%` 的前缀不匹配其他租户；
- ASCII 大小写不同的前缀不被误匹配；
- 同前缀任务全部删除、返回删除数准确；
- 空前缀安全返回 0；
- cron 全量不回归。

## Review Focus

- SQLite `length(?)` 按字符计算，substr 范围与 prefix 字符数一致；
- prefix 为空字符串时不执行 DELETE；
- LIKE 改 substr 后不影响现有 tenant purge 调用方；
- 删除数 `changes` 语义保持；
- 包含 `%` 的 ownerKey 精确匹配行为。
