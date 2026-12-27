# FilePermissionStorage 缓存快照隔离修复方案

- Issue: [#900](https://github.com/cocosoft/Liri/issues/900) `[security][permission] FilePermissionStorage 读缓存暴露可变引用，写盘失败时缓存已被原地修改且重试会重复写入（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/permission/FilePermissionStorage.ts`、`app/tests/permission/filePermissionStorageConsistency.test.ts`

## 目标

读缓存始终保存洁净快照；任何 getter/写接口的返回值或失败变更加不会污染缓存；写失败后读取仍是旧数据，重试不重复。

## 方案

### Task 1（TDD）：readFile 返回独立拷贝

**Files:**
- Modify: `packages/infra/src/permission/FilePermissionStorage.ts`
- Test: `app/tests/permission/filePermissionStorageConsistency.test.ts`

**Interfaces:**
- `readFile<T>(filePath)`：
  ```ts
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return structuredClone(cached.data) as T;
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  this._readCache.set(filePath, {
    mtimeMs,
    size,
    data: structuredClone(parsed),
  });
  return parsed;
  ```
  - 首次解析返回的 `parsed` 未放入缓存（缓存存独立 clone），调用方原地修改不影响缓存；
  - 缓存命中返回 clone，任意调用方（含 getAllRules/getRule/getRole/getUser 等 getter）修改不影响缓存或后续读取；
  - 写路径仍在 `writeFile` 成功时 `_readCache.delete(filePath)`；失败时缓存保持旧快照。

**Steps:**
- [x] **Step 1: 写失败测试**（扩展 filePermissionStorageConsistency.test.ts）：
  - `makeStorage`；`await storage.saveRule(r1)`；`await storage.getAllRules()` 预热缓存；
  - `spyOn(fs,'renameSync')` 抛错；`await expect(storage.saveRule(r2)).rejects.toThrow()`；
  - 断言 `(await storage.getAllRules()).map(r=>r.id)` 仍为 `['r1']`（当前缓存已被 push r2 失败）；
  - 恢复 spy 后 `await storage.saveRule(r2)`；断言 getAllRules 为 `['r1','r2']`（无重复；当前重复 r2 失败）；
  - 另测 getter 拷贝：`const list = await storage.getAllRules(); list.push(...)` 后再次 getAllRules 不包含追加项。
- [x] **Step 2: 验证失败**：失败变更污染缓存/重复。
- [x] **Step 3: 最小实现**：readFile 拷贝/缓存 clone。
- [x] **Step 4: 验证通过**：`filePermissionStorageConsistency` + 权限/RBAC/FineGrained 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 写盘失败后内存读取为旧快照；重试无重复；
- getter 返回值修改不污染缓存；
- 既有 mtime+size 缓存失效、原子写、无临时残留语义保持。

## Review Focus

- structuredClone 对纯 JSON 数据安全；若运行环境缺 structuredClone 需回退 JSON clone（Node 18+/Bun 均支持）；
- `_readCache` 中 data 不被外部引用；
- 不改变写入流程与错误传播；
- 性能可接受（缓存命中仅 clone，不重新解析）。
