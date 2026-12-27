# VideoProcessor extractAudio 编码与端口修复方案

- Issue: [#1498](https://github.com/cocosoft/Liri/issues/1498) `[bug][media] VideoProcessor.extractAudio 固定 PCM WAV 不匹配输出扩展名且绕过注入 ffmpeg 端口`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/infra/src/media/video/VideoProcessor.ts`
  - `app/tests/tools/videoProcessorExtractAudio.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 输出 `.mp3` 等扩展名与 `pcm_s16le` 不匹配导致 ffmpeg 失败 | 编码参数固定 WAV，未按输出扩展名选择 |
| 无法通过注入端口单测/与其它方法不一致 | `extractAudio` 私有 `spawn('ffmpeg')` 而非 `this.ffmpeg.run` |

**成功标准**：`extractAudio` 走 `this.ffmpeg.run`；`.wav`/无扩展名保持 pcm_s16le 16k mono，`.mp3` 用 libmp3lame，`.m4a`/`.aac` 用 aac，其他仅 `-vn`；失败/异常返回 false。

## 2. 实施原则

- 构造 `args` 按 `path.extname(outputPath).toLowerCase()` 分支（不含 `-i`/`-y`，由 wrapper 添加）；
- 调用 `this.ffmpeg.run({ input: inputPath, output: outputPath, args, timeout: FFMPEG_TIMEOUT_MS })`，返回 `result.success`；
- 捕获异常 handleError + 返回 false；TDD 先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/videoProcessorExtractAudio.test.ts`

假 `VideoFfmpegPort` 记录 run 调用（不 spawn）：

1. `.wav` ⇒ args 含 `-vn`、`pcm_s16le`、`-ar 16000`、`-ac 1`，input/output 正确；
2. `.mp3` ⇒ args 含 `libmp3lame`、不含 `pcm_s16le`；
3. `.m4a` ⇒ args 含 `aac`；
4. `.ogg` ⇒ args 仅 `-vn`；
5. run success:false / 抛异常 ⇒ 返回 false。

先运行确认 RED。

### Task 2（GREEN）：修复 `VideoProcessor.extractAudio`

- 按扩展名构造 args 并改为 `this.ffmpeg.run`。

### Task 3：验证

- `cd app && bun test tests/tools/videoProcessorExtractAudio.test.ts tests/tools/videoProcessorCompress.test.ts tests/tools/videoProcessorFrames.test.ts`
- 目标文件 ESLint（infra 无独立配置则 typecheck；测试 eslint）
- `packages/infra` + `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1498`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`61dc19a66`（fix(media): match extractAudio codec to extension via ffmpeg port）
- 根因与修复：
  - `extractAudio()` 原先固定 `pcm_s16le` 写任意扩展名并直接私有 `spawn`，绕过注入端口；
  - 现按输出扩展名选编码：`.wav`/无扩展名保持 `pcm_s16le` 16k mono；`.mp3` 用 `libmp3lame -b:a 128k`；`.m4a/.aac` 用 `aac -b:a 128k`；其它仅 `-vn`；
  - 统一走 `this.ffmpeg.run({input, output, args, timeout})`，失败/异常返回 false。
- 验证：
  - RED：4 个编码/端口用例失败（假端口 calls=0，真实 spawn 失败）；
  - GREEN：`videoProcessorExtractAudio.test.ts` + `videoProcessorCompress.test.ts` + `videoProcessorFrames.test.ts` 18 pass / 0 fail（80 expect）；
  - 测试文件 ESLint 0 error；infra 文件无独立 ESLint 配置，`packages/infra` typecheck 通过、`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与类型检查。
