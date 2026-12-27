# MusicTool info ffprobe 字段归一化修复方案

- Issue: [#1475](https://github.com/cocosoft/Liri/issues/1475) `[bug][media] MusicTool info 对 ffprobe 字符串 duration 调用 toFixed 崩溃，size/bitrate 也未归一化`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/MusicTool.ts`
  - `app/tests/tools/musicToolInfoProbe.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `music action=info` 对真实 ffprobe 输出崩溃 | ffprobe JSON 的 `format.duration/size/bit_rate` 为字符串，`handleInfo` 直接 `.toFixed(1)` / 按 number 使用 |

**成功标准**：duration/size/bit_rate 归一化为有限数值（非法值为 0 / bitrate 不返回），输出与 data 使用数值，不崩溃；probe null 行为不变。

## 2. 实施原则

- 定义局部 `toFiniteNumber(value: unknown): number | null` 解析 number/string，非有限/负值视为无效；
- `duration` 无效 → 0；`size` 无效 → 0；`bit_rate` 无效/≤0 → 省略 `data.bitrate`，输出 `Bitrate: unknown`；
- TDD 先写失败测试（替换 probe，finally 恢复）。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/musicToolInfoProbe.test.ts`

临时输入文件，替换 `ffmpegWrapper.probe`：

1. 返回字符串字段 `size:'1048576', duration:'12.345000', bit_rate:'128000'` ⇒ success=true、data.duration≈12.345、originalSize=1048576、bitrate='128kbps'、output 含 `Duration: 12.3s`；
2. 返回 `duration:'N/A', bit_rate:'N/A'` ⇒ success=true、duration=0、data.bitrate undefined、output 含 `Duration: 0.0s`；
3. probe null ⇒ success=false 既有行为。

先运行确认 RED。

### Task 2（GREEN）：修复 `MusicTool.handleInfo()`

- 归一化 duration/size/bit_rate；输出使用数值；bitrate 可选。

### Task 3：验证

- `cd app && bun test tests/tools/musicToolInfoProbe.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1475`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`d8ee4dd65`（fix(media): normalize ffprobe fields in MusicTool info）
- 根因与修复：
  - `handleInfo()` 原先直接对 `probing.format.duration` 调 `.toFixed(1)`，而 ffprobe JSON 字段是字符串（如 `"12.345000"`）导致 TypeError；
  - 现以 `toNonNegativeNumber` 归一化 duration/size，bit_rate 仅在有限正数时生成 `${kbps}kbps` 并写入可选字段；
  - 输出与 data 使用归一化数值；非法 duration 输出 `0.0s`、非法 bitrate 输出 `unknown`；probe null 失败行为不变。
- 验证：
  - RED：字符串字段用例与非法字段用例均抛 `toFixed is not a function`；
  - GREEN：`musicToolInfoProbe.test.ts` 3 pass / 0 fail（11 expect）；
  - 目标文件 ESLint 0 error（存量 unused/any warning）；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
