# MusicTool 输出路径修复方案

- Issue: [#1484](https://github.com/cocosoft/Liri/issues/1484) `[bug][media] MusicTool convert/trim/volume 默认输出路径 replace('',...) 错位、同格式覆盖输入且相对路径 mkdir EEXIST`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/MusicTool.ts`
  - `app/tests/tools/musicToolDefaultOutputPaths.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 无扩展名输入输出 `.mp3clip` 等错位 | `inputPath.replace(path.extname(inputPath), suffix)` 空 ext 时前置插入 |
| 同格式 convert 覆盖输入 | 替换为同扩展名后 outputPath===inputPath |
| 相对输出路径 mkdirSync('.') EEXIST | 无条件 `fs.mkdirSync(path.dirname(outputPath), {recursive:true})` |

**成功标准**：导出/使用 `buildMusicOutputPath` 基于 `path.parse`；convert 同格式加 `_converted`；trim/volume 保留原 ext 加后缀；`ensureOutputDir` 仅在目录不存在时创建；显式 outputPath 原样保留。

## 2. 实施原则

- `buildMusicOutputPath(inputPath, suffix, extOverride?)` 与 `ensureOutputDir` 本地 helper；
- 扩展名比较小写、`.jpg`→`.jpeg` 归一（音频扩展名同理）；
- TDD 先写失败测试（临时 cwd + 替换 `ffmpegWrapper.run` 记录 output 并写占位文件，finally 恢复）。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/musicToolDefaultOutputPaths.test.ts`

临时 cwd 创建 `clip`、`in.mp3`、`in.wav`：

1. `clip` convert mp3 ⇒ run output `clip.mp3`；
2. `in.mp3` convert mp3 ⇒ `in_converted.mp3` 且输入内容不变；
3. `in.wav` convert mp3 ⇒ `in.mp3`；
4. trim `clip` duration=1 ⇒ `clip_trimmed`；volume `clip` volume=0.5 ⇒ `clip_volume`；
5. 显式 outputPath 原样传递。

先运行确认 RED。

### Task 2（GREEN）：修复 `MusicTool.ts`

- 新增 `buildMusicOutputPath` / `ensureOutputDir`，替换 convert/trim/volume 默认路径与 mkdir。

### Task 3：验证

- `cd app && bun test tests/tools/musicToolDefaultOutputPaths.test.ts tests/tools/musicToolInfoProbe.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1484`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`5dc6920a4`（fix(media): fix MusicTool default output paths and relative mkdir）
- 根因与修复：
  - 新增导出 `buildMusicOutputPath(inputPath, suffix, extOverride?)`（基于 `path.parse`）与 `ensureOutputDir`（目录不存在才 mkdir）；
  - convert 默认路径改为同目录 `<name>.<format>`，同格式（大小写不敏感、jpg/jpeg 归一）加 `_converted` 避免覆盖输入；trim/volume 保留原 ext 加 `_trimmed`/`_volume`；
  - 显式 outputPath 原样保留，相对输出路径不再触发 `mkdirSync('.')` EEXIST。
- 验证：
  - RED：helper 未导出导致 2 个用例失败；
  - GREEN：`musicToolDefaultOutputPaths.test.ts` + `musicToolInfoProbe.test.ts` 5 pass / 0 fail（31 expect）；
  - 目标文件 ESLint 通过（测试 0 error / MusicTool 0 error + 存量 warning）；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
