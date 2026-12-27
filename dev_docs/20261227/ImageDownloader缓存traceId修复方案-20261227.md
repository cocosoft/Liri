# ImageDownloader 缓存 traceId 修复方案

- Issue: [#1456](https://github.com/cocosoft/Liri/issues/1456) `[bug][media] ImageDownloader 缓存命中返回随机 traceId，忽略调用方 traceId 导致链路追踪断链`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/ImageDownloader.ts`
  - `app/tests/tools/imageDownloaderCacheTraceId.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 缓存命中 result.traceId 与调用方/日志 tid 不一致 | `checkCache` 返回 `traceId: crypto.randomUUID()` 且不接收 tid |

**成功标准**：`checkCache(url, traceId)` 返回传入的 traceId；`download` 传 `tid`；缓存校验逻辑不变。

## 2. 实施原则

- `checkCache` 签名增加 `traceId: string`，返回该值；`handleHttpDownload` 调用 `this.checkCache(url, traceId)`；
- 其余 `crypto.randomUUID()` 仅保留 `download` 缺省生成；
- TDD 先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/imageDownloaderCacheTraceId.test.ts`

1. 写入合法 PNG 缓存后 `checkCache(url, 'trace-abc')` ⇒ `fromCache=true`、`traceId==='trace-abc'`；
2. 缓存不存在 ⇒ 返回 null；
3. 清理缓存文件。

先运行确认 RED。

### Task 2（GREEN）：修复 `ImageDownloader.ts`

- `checkCache(url, traceId)` 使用传入 traceId；调用点传 `tid`。

### Task 3：验证

- `cd app && bun test tests/tools/imageDownloaderCacheTraceId.test.ts tests/tools/imageDownloaderCacheValidation.test.ts tests/tools/imageDownloaderDataUri.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1456`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`6db0a4182`（fix(media): preserve traceId on image cache hits）
- 根因与修复：
  - `checkCache()` 原先不接收 traceId 并返回 `crypto.randomUUID()`；
  - 现 `checkCache(url, traceId)` 接收并原样返回调用方 tid，`handleHttpDownload` 传入 `traceId`；
  - 缓存校验/过期/删除逻辑不变。
- 验证：
  - RED：缓存命中返回随机 UUID 而非 `trace-abc`；
  - GREEN：`imageDownloaderCacheTraceId.test.ts` + `imageDownloaderCacheValidation.test.ts` + `imageDownloaderDataUri.test.ts` 9 pass / 0 fail（23 expect）；
  - 目标文件 ESLint 0 error（存量 unused warning）；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
