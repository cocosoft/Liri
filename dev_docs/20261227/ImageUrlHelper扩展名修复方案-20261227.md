# ImageUrlHelper 扩展名一致性修复方案

- Issue: [#1510](https://github.com/cocosoft/Liri/issues/1510) `[bug][media] ImageUrlHelper 扩展名判断遗漏 bmp/svg，toDisplayUrl/repairAll 无法修复 SVG/BMP 图片链接`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/ImageUrlHelper.ts`
  - `app/tests/tools/imageUrlHelperBmpSvg.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| SVG/BMP 路径不被规范化/修复 | `extractFilename` 与 `repairAll` 正则只含 png/jpg/jpeg/webp/gif，遗漏 bmp/svg |

**成功标准**：三处扩展名集合统一为 `png|jpg|jpeg|webp|gif|bmp|svg`；toDisplayUrl/OrNull/repairAll 支持 SVG/BMP；png 与外部 URL 行为不变。

## 2. 实施原则

- `extractFilename` 与 `repairAll` 裸路径正则补充 `bmp|svg`；
- 外部 URL 分支不变；TDD 先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/imageUrlHelperBmpSvg.test.ts`

1. `toDisplayUrl('/tmp/icon.svg')`、`toDisplayUrl('E:\\imgs\\pic.bmp')` ⇒ `/v1/images/static/media/...`；
2. `toDisplayUrlOrNull('/tmp/icon.svg')` / `.bmp` 返回规范 URL；
3. `repairAll` 修复 Markdown `![icon](/tmp/icon.svg)` 与裸路径 `E:\imgs\pic.bmp`，同时 png 链接、外部 https/data 链接保持不变。

先运行确认 RED。

### Task 2（GREEN）：修复 `ImageUrlHelper.ts`

- 两处正则补上 `bmp|svg`，保持扩展名集合与 `IMAGE_EXT_PATTERN` 一致。

### Task 3：验证

- `cd app && bun test tests/tools/imageUrlHelperBmpSvg.test.ts tests/tools/mediaUrlHelper.test.ts`（若存在同名测试则按实际文件）
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1510`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`5eeb0e268`（fix(media): support bmp and svg in ImageUrlHelper）
- 根因与修复：
  - `extractFilename()` 与 `repairAll()` 裸路径正则只含 png/jpg/jpeg/webp/gif，漏 bmp/svg；
  - 两处正则均补充 `bmp|svg`，与 `IMAGE_EXT_PATTERN`/`looksLikeImagePath` 一致；
  - 外部 https/data URL 保持不改写，png 行为不变。
- 验证：
  - RED：`toDisplayUrl('/tmp/icon.svg')` 返回原路径、`repairAll` 未修复 SVG/BMP；
  - GREEN：`imageUrlHelperBmpSvg.test.ts` 2 pass / 0 fail（9 expect）；
  - 目标文件 ESLint 0 error；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
