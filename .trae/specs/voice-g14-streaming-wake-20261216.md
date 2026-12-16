# 语音 G14：流式实时字幕与唤醒词工具化（2026-12-16）

> 状态：🟢 已实施（2026-12-16）
> 上游依据：`docs/feature-completion-plan.md`（G14，P2）、`output/gap-analysis.md` G14
> 前置：`.trae/specs/voice-input-and-camera-20261216.md`（P0/P1 已落地）

## 1. 范围

### 1.1 工具侧实时字幕（partial）

- `voice_input` 新增 `action='partial'`：在 `start` 录音进行中返回当前实时字幕（interim），**不结束录音**、不清理缓冲。
- 复用 `/v1/voice/stt`（`STTStreamServer`）同一转写链路：`STTRegistry.transcribe` + 尾部 30 秒滑窗（新增共享纯函数 `audioWindow.ts`，两处同源，CS01）。
- 空结果不算最终失败：返回 `pending: true` + `isFinal: false`，如实表达“录音中尚无可用字幕”；
  无录音 / STT 未就绪 / 转写异常仍显式失败（含 `remediation` / 明确错误）。

### 1.2 唤醒词工具化

- `voice_input` 新增 `wakeStatus` / `wakeStart` / `wakeStop`：
  - `wakeStatus`：返回 `listening` 与已配置 `wakeWords`（复用 `VoiceWakeManager.loadVoiceWakeConfig` / `isWakeListening`）；
  - `wakeStart`：可选 `wakeWords` 数组（更新并持久化唤醒词），启动 `startWakeListening`；
  - `wakeStop`：停止 `stopWakeListening`。
- 诚实边界：唤醒词监听所需的持续 PCM 音频输入仍由上游（WebSocket / HTTP stream / 前端采集）送入
  `feedWakeAudio`；本次工具化暴露的是唤醒监听生命周期与配置，不伪造音频源（CS06 / CS03）。

## 2. 契约变更（`packages/tool-media/src/tool-media/VoiceInputTool`）

- `params`：`action` 枚举扩展为
  `start | stop | check | transcribeFile | partial | wakeStatus | wakeStart | wakeStop`；
  新增 `wakeWords: string[]`（可选）。
- `schemas.ts`：输入 schema 同步扩展；输出 schema / JSON Schema 新增
  `isFinal` / `pending` / `listening` / `wakeWords`（均 optional）。

## 3. 验证

- `app/tests/voice/voiceInputStreamingWake.test.ts`：
  - `partial` 无录音失败、录音中返回 interim（不停止录音）、滑窗裁剪 ≤30s、STT 未就绪带 remediation、空结果 pending；
  - `wakeStatus` / `wakeStart`（含自定义 wakeWords 持久化）/ `wakeStop` 生命周期；
  - 输出 schema 校验。
- 既有 `VoiceInputTool.test.ts` 同步 params/枚举断言。
- 门禁：app `typecheck`、ESLint、`lint:tool-schema`、`lint:tool-enum-coverage`、`params:check`、`descriptions:check`、全量 `bun run ci`。

## 4. 实施记录（2026-12-16）

- 新增共享滑窗 `packages/service/src/services/voice/services/audioWindow.ts`（`trimAudioWindow` / `STT_STREAM_WINDOW_SECONDS` / `STT_MIN_TRANSCRIBE_BYTES`），`STTStreamServer` 与 `voice_input(action='partial')` 同源复用。
- `VoiceInputTool` 新增 `partial` / `wakeStatus` / `wakeStart` / `wakeStop` 与 `wakeWords` 参数；输入/输出 schema 与 JSON Schema 同步更新；
  中英文参数资源 `tool-params.json` 经 `params:export` 同步（82 工具 / 439 条）。
- 显式评审更新披露预算基线 `.trae/architecture/tool-disclosure-baseline.json`：既有默认披露工具 `voice_input` 能力扩展
  （未新增工具、披露名单仍 15 个），`providerSurfaceTokens` 1793→1823、`structuralTokens` 3520→3603、
  `sourceDescriptionChars` 4597→4677；perTask coding 2822→2851、agent 2959→2988（评审理由已写入基线 `note`）。
- 回归：`tests/voice/voiceInputStreamingWake.test.ts` 9 例通过；`tests/voice` 226 例全通过；
  全量 `bun run ci` exit 0（**16705 pass / 42 skip / 0 fail**）。
