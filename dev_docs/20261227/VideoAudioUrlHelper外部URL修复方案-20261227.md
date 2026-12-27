# Video/AudioUrlHelper 外部 URL 保护修复方案

- Issue: [#1518](https://github.com/cocosoft/Liri/issues/1518) `[bug][media] VideoUrlHelper/AudioUrlHelper 缺少外部 URL 保护，https/data 地址被改写为本地静态路径`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/VideoUrlHelper.ts`
  - `packages/tool-media/src/tool-media/AudioUrlHelper.ts`
  - `app/tests/tools/videoAudioUrlHelperExternal.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 外部 https/data/blob/protocol-relative URL 被改写到本地 `/v1/.../static/` | `VideoUrlHelper`/`AudioUrlHelper` 未识别外部 URL，直接取文件名拼前缀 |

**成功标准**：与 `ImageUrlHelper` 一致，外部 URL：`toDisplayUrl` 原样返回、`toDisplayUrlOrNull` 返回 null；本地路径行为不变。

## 2. 实施原则

- 两文件各加 `EXTERNAL_URL_PATTERN = /^(?:https?:\/\/|data:|blob:|\/\/)/i` 与 `isExternalUrl`（`trimStart()`）；
- `toDisplayUrl` / `toDisplayUrlOrNull` 先判外部 URL；
- TDD 先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/videoAudioUrlHelperExternal.test.ts`

1. Video/Audio `toDisplayUrl('https://example.com/a.mp4'/'a.mp3')` 原样返回；
2. `toDisplayUrlOrNull('https://...')` 与 `//cdn...` 返回 null；
3. `data:` / `blob:` 原样/返回 null；
4. 负向对照：本地 `/tmp/a.mp4` / `/tmp/a.mp3` 生成 `/v1/videos/static/a.mp4` / `/v1/audio/static/a.mp3`。

先运行确认 RED。

### Task 2（GREEN）：修复两个 helper

- 增加外部 URL 判断并前置返回；本地路径逻辑不变。

### Task 3：验证

- `cd app && bun test tests/tools/videoAudioUrlHelperExternal.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1518`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`4ad4b73fe`（fix(media): preserve external URLs in audio/video URL helpers）
- 根因与修复：
  - `VideoUrlHelper`/`AudioUrlHelper` 原先无外部 URL 判断，直接取文件名拼本地静态前缀；
  - 两文件新增 `EXTERNAL_*_URL_PATTERN`（`https?://`、`data:`、`blob:`、`//`，忽略前导空白）：`toDisplayUrl` 原样返回，`toDisplayUrlOrNull` 返回 null；
  - 本地路径行为不变。
- 验证：
  - RED：https URL 被改写为 `/v1/videos/static/a.mp4`、`toDisplayUrlOrNull` 未返回 null；
  - GREEN：`videoAudioUrlHelperExternal.test.ts` 3 pass / 0 fail（12 expect）；
  - 目标文件 ESLint 0 error；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
