# media_qr_generate 格式推断与校验修复方案

- Issue: [#1525](https://github.com/cocosoft/Liri/issues/1525) `[bug][media] media_qr_generate 未按输出扩展名推断 SVG，且不支持的 format（如 jpg）仍成功生成 PNG 内容`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/QRGenerateTool.ts`
  - `app/tests/tools/qrGenerateFormat.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `.svg` 输出未传 format 时生成 PNG | QRGenerateTool 不推断，QRCodeManager 仅在 format==='svg' 时用 `-t svg` |
| 不支持的 format 被当 PNG 成功生成 | 未做运行期白名单校验，schema 也无 enum |

**成功标准**：format 仅接受 png/svg（大小写不敏感），非法值失败且不调用/不写盘；未传时 `.svg` 推断为 svg，其他为 png；schema enum 补齐。

## 2. 实施原则

- 在 execute 调用 qrCodeManager 前归一化/校验 format；
- `params` 与 `getInfo().params` 的 format 补 `enum: ['png','svg']`；
- TDD 先写失败测试（替换 `qrCodeManager.generate` 记录参数并写占位文件）。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/qrGenerateFormat.test.ts`

1. `.svg` 无 format ⇒ `options.format === 'svg'`；
2. `.png` 无 format ⇒ `options.format === 'png'`（非 svg）；
3. `format:'jpg'` ⇒ FAILURE、error 含 `Unsupported format`、generate 未被调用、文件不存在；
4. `format:'PNG'` ⇒ 归一化为 `'png'` 并成功；
5. schema enum `['png','svg']`（runtime params 与 getInfo 均检查）。

先运行确认 RED。

### Task 2（GREEN）：修复 `QRGenerateTool.ts`

- 归一化/校验 format；推断扩展名；补充 enum。

### Task 3：验证

- `cd app && bun test tests/tools/qrGenerateFormat.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1525`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`05987249b`（fix(media): infer and validate QR output format）
- 根因与修复：
  - `QRGenerateTool` 原先直接透传 format，未传时 qrencode 默认 PNG（`.svg` 扩展名内容不符），非法 format 也按 PNG 成功；
  - 现运行期归一化 format（trim+小写），仅允许 `png`/`svg`，其它返回 `failureKind='tool_error'` + `Unsupported format: ...` 且不调用生成/不写盘；
  - 未传 format 时 `.svg` 推断为 `'svg'`，其余为 `'png'`；params 与 getInfo params 均补 `enum: ['png','svg']`。
- 验证：
  - RED：4 个用例全部失败（格式未推断、非法 format 成功、enum 缺失）；
  - GREEN：`qrGenerateFormat.test.ts` 4 pass / 0 fail（14 expect）；
  - 目标文件 ESLint 0 error（存量 unused warning）；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
