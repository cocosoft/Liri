# 语音输入可达性与摄像头采集补齐（2026-12-16）

> 状态：🟢 P0 已实施 + P1 已实施 + 摄像头前端采集 UI 已实施（2026-12-16）
> 上游方案：`docs/feature-completion-plan.md`（听觉 G1–G13）/ `dev_docs/20261216/语音能力补齐方案-20261216.md`（摄像头 C1–C5）
> 本文为仓库内可追踪 spec；实现细节以代码为准，验收证据记录于 §验收。

## 范围

### A. 听觉 P0（M1 + M2）

1. **命名域收敛（G4）**：`VOICE_INPUT_TOOL_NAME = 'voice_input'`，别名含自身；
   登记 `TOOL_NAME_CONSTANTS`，加入默认披露面使 `chat/default` 可见。
2. **装配接线（G1/G5）**：`createVoiceInputTool` 工厂 + `ToolManagerUtils` 装载器；
   类别归 `assist`；`toolEffects` 补 `voice_input: LOCAL`；重生成 `toolNames.generated.ts` 与 `STATUS.md`。
3. **STT provider 幂等 bootstrap + 空结果显式失败（G3）**：
   新增 `packages/service/src/services/voice/services/sttBootstrap.ts` 的 `ensureSTTProvidersReady()`；
   无可用本地 provider 时 `transcribeFile` 返回 FAILURE（不允许 `SUCCESS + ''`）。
4. **文件转写（G2）**：`voice_input(action='transcribeFile', inputPath, language, segment)`；
   校验绝对路径/存在/文件；复用 `voiceService.recognizeSpeech`；失败 `data:null` + 明确错误。
5. **输出契约扩展（G8）**：`VoiceInputOutputSchema` 增 `durationMs/provider/segments/remediation`（全 optional）；
   `stop` 改为挑字段填报，不再整对象透传 `STTResult`。

### B. 摄像头 P0（C1–C5）

1. 公共 `parseDshowDevices` 抽到 `packages/service/src/services/voice/services/dshowDevices.ts`，
   `recorder.ts` 改调并仅取 audio（行为不变）。
2. 新增 `CameraTool`（`packages/tool-media/src/tool-media/CameraTool/`）：
   `list/snapshot/record`；device 白名单 + 非法字符拒绝；录像上限 60s；失败明确归因；
   `riskClass=external` 走审批链，采集写审计日志/metadata。
3. 装配：`toolNameConstants`、`builtinToolRegistry`、`ToolManagerUtils`、`toolCategories`
   （`camera: 'media'` + `media_video` 包）、`toolEffects: camera: LOCAL`；重生成生成物与 STATUS。
4. 摄像头前端采集（浏览器侧）：新增 `client/src/components/ChatArea/CameraCaptureModal.tsx`；
   `getUserMedia({ video: true })` 实时预览、canvas 抓帧生成 JPEG `File` 并回传
   `handleImageFiles` 复用既有图片上传链路；关闭/卸载停止全部 `MediaStreamTrack`；
   权限拒绝/无设备/被占用/不支持环境给可解释文案；`ChatInput`「＋」菜单新增「拍照」入口；
   zh/en i18n 文案同步（`chat.camera*`）。

## 非目标 / 后续项

- 不新建 ASR/VAD 实现（切段复用既有 `VadDetector`）；STT 故障转移链修复见「实施记录」；
- 真机硬件验证（真实麦克风/摄像头/STT 引擎）留待有设备环境执行。

## P1 增量（2026-12-16）

- **G6 补救提示**：新增 `VoiceInputTool/sttRemediation.ts`，`check` 与 `transcribeFile` 缺引擎失败输出
  `remediation` 数组与可执行命令（`pip install faster-whisper` 等），输出 schema 已声明 `remediation`。
- **G11 隐私门**：`STTRegistry.registerDefaults` 云端/流式 provider 需显式 `allowCloudSTT=true` 才注册或升级；
  HTTP `voice-handlers` 与 `VoiceServiceBridge` 统一按 `LIRI_ALLOW_CLOUD_STT=true` 显式开关门控；
  `check` 输出 `providerMode`（local/cloud）并明文显示「当前 STT 识别模式」。
- **G10 命名归一**：`VoiceOutputTool` 常量改为 `voice_output` 并写明与 `tts` 分工（保持不装配）。
- **G7 长音频切段**：新增 `VoiceInputTool/audioSegmenter.ts`（复用 `VadDetector`；WAV PCM16 直取，
  其他格式经 `transcodeToPcm16`；静音容忍/单段上限/无语音退化为等长切段）；
  `transcribeFile` 对 >=256KB 音频优先切段逐段识别并回填 `segments`，切段失败记录 warning 后回落整段。
- **G9 并发契约**：`transcribeFile` 不读写录音态字段，`concurrencySafe: true` 与 `toolEffects: LOCAL`
  保持；新增并发两次 `transcribeFile` 均成功的回归用例。

## U4 收口：tts（「嘴巴」）可见性（2026-12-16）

- **实测结论**：`tts` 原归 `media` 且不在默认披露白名单 ⇒ `chat`/`default` 类别白名单不含 `media`
  ⇒ 普通对话模型始终看不到 `tts`，与 `voice_input` 原缺口同源（U4 判定成立）。
- **修复**：`tts` 类别改归 `assist`（与 `voice_input` 一致）；纳入 `DEFAULT_DISCLOSURE_TOOLS`
  （普通对话默认可见，披露基线经 `measure:tool-disclosure --update` 显式评审更新）；
  `tts` 任务类型白名单保留 `media` 并补 `assist`；严格披露优先级不把 `tts` 放进前缀、
  排在末尾，避免挤占 `coding`/`agent` 既有 25 项预算；仍受 `TOOL_PACK_MEDIA_AUDIO` 能力包开关约束。
- **回归**：`app/tests/tools/toolCategories.test.ts` 新增 U4 用例（类别 / 默认披露 / 能力包门控 / tts 任务面）。

## 验收（P0）

- [x] `voice_input` 出现在 `TOOL_NAMES` 与 `chat` 任务面可见集合
      （`app/tests/voice/VoiceInputTool.test.ts` 命名与可见性用例）
- [x] `voice_input(transcribeFile)`：成功返回 `text/provider/durationMs/segments` 且通过输出 schema；
      缺文件/缺 inputPath/无可用引擎均 FAILURE 且 `data:null`（4 条单测）
- [x] 命名锁死单测、`camera` list/snapshot/record/白名单/上限/失败归因测试通过
      （`app/tests/media/CameraTool.test.ts` 8 例，含 `parseDshowDevices` 解析）
- [x] 摄像头前端：`CameraCaptureModal` 5 条单测通过（getUserMedia 调用、JPEG File 回调、
      关闭/卸载停 track、权限拒绝/无设备/不支持文案、Escape 关闭）；
      全量 client vitest `206 files / 1426 tests` 通过，`tsc --noEmit` 与 ESLint 通过
- [x] 门禁：`typecheck` / `lint:consts` / `lint:tool-schema` / `lint:shadow-tools` / `lint:arch` /
      `lint:status` / disclosure budget / `lint:tool-risk` / `lint:tool-governance` / `params:check` /
      `descriptions:check` 通过；**全量 `bun run ci` exit 0（16669 pass / 42 skip / 0 fail）**

## 实施记录

- 2026-12-16：P0 代码与单测落地（`voice_input` + `camera`）。
  - `TOOL_NAMES` 80 → 82；`STATUS.md` 内建工具 82；`tool-disclosure-baseline.json` 经显式评审更新
    （默认披露面加入 `voice_input`，14 项；披露面成员核对由 `toolDisclosureBudget` 门禁锁定）。
  - `camera` 归 `media`（`media_video` 能力包），`riskClass=external`；未加入默认披露面（需经能力/任务面调用）。
  - 回归锁：`checkpointBoundaryGate` 不可逆集 56 → 58；`toolDataSourcesNotNewTools` 登记
    `voice_input` / `camera` 的非新数据源理由；`toolCategories` 默认披露白名单 12 → 13（静态集）。
- 2026-12-16（P1 增量）：G6 补救提示、G11 云端隐私开关 + check 模式显示 + HTTP 入口对齐、
  G10 `voice_output` 命名归一、G7 VAD 长音频切段、G9 并发回归；
  `tests/voice` 207 pass（含 `audioSegmenter.test.ts` 3 例）；
  全量 `bun run ci` exit 0（16675 pass / 42 skip / 0 fail，新增并发用例后定向复跑通过）。
- 2026-12-16（摄像头前端采集）：新增 `CameraCaptureModal.tsx` 并接入 `ChatInput` 上传菜单；
  `chat.camera*` zh/en 文案补齐；新增 `cameraCaptureModal.test.tsx`（5 例）；
  client 全量测试与类型检查、ESLint 通过。
- 2026-12-16（G6 实测修复）：`VoiceInputTool.handleCheck` 原只查录音依赖、未探测 STT Provider 就绪
  ⇒ 未装 `faster_whisper` 的机器仍报 `available:true / missing:[]`（与 `transcribeFile` 实际失败矛盾）。
  现合并 `ensureSTTProvidersReady()` 的 `missing` 与 `remediation`，`available`/`dependenciesAvailable`
  反映整机就绪状态；本机真机快照：`available:false`、`missing:['faster_whisper']`、
  `remediation[0].command='pip install faster-whisper'`、`providerMode:'local'`；
  新增 1 条引擎未就绪回归用例（`VoiceInputTool.test.ts`，70 pass）。
- 2026-12-16（G3 stop 路径闭环）：`start→stop` 路径此前直接 `voiceService.recognize`，未经
  `ensureSTTProvidersReady()` ⇒ 默认 Provider 未注册时录音转写恒失败（与 transcribeFile/check 不同源）。
  现 stop 在识别前确保 Provider 就绪，未就绪时走共用 `sttNotReadyResult`（含 `missing/remediation`，
  不调用 `recognize`）；新增回归用例，`VoiceInputTool.test.ts` 71 pass。
- 2026-12-16（R1 stop 对齐）：`handleStop` 原判定 `!provider && !text` ⇒ Provider 存在但文本为空时
  返回 SUCCESS + 空文本；现拆为「无 Provider 显式失败」与「未识别到语音内容（静音/空音频）显式失败」，
  与 transcribeFile 同口径；同步修正输出 schema 中 `available/dependenciesAvailable` 描述为整体就绪语义；
  新增空文本回归用例（`VoiceInputTool.test.ts` 72 pass）。
- 2026-12-16（HTTP STT 注册归一）：`voice-handlers.ts` 原手动注册 Local/Cloud Provider（与
  `STTRegistry.registerDefaults` 重复且漏 SenseVoice）⇒ 改调 `registerDefaults({ apiKey, allowCloudSTT })`，
  与 `voice_input`/`VoiceServiceBridge` 同源；云端仍严格受 `LIRI_ALLOW_CLOUD_STT` 隐私门约束。
  接线回归：`app/tests/voice/voiceHandlerRegistration.test.ts`（3 例：空注册表默认关云、显式开云透传、已有 Provider 不重复注册）。
- 2026-12-16（Bridge STT 注册补齐）：`VoiceServiceBridge` 构造期同步注册 `LocalSTTProvider` 时同步登记
  `SenseVoiceSTTProvider`（与 HTTP / `voice_input` 候选对齐；默认仍本地优先，不可用走故障转移链）；
  新增 `voiceBridgeSttRegistration.test.ts` 守卫（默认隐私门关闭不注册 cloud/stream）。
- 2026-12-16（STT 故障转移修复）：`LocalSTTProvider` / `SenseVoiceSTTProvider` 内部 catch 后以
  `result.error` 返回失败，但 `STTRegistry.transcribe` 未检查该字段 ⇒ 直接当成功返回空文本、后续 Provider
  永不尝试；现检测 `result.error` 并抛出走故障转移链，新增 `sttFailoverOnErrorResult.test.ts` 守卫
  （首个 Provider 返回 error ⇒ 降级到下一个并返回其文本）。
- 2026-12-16（`/v1/voice/providers` 注册归一）：`handleListVoiceProviders` 原手动拼装
  local/sensevoice/stream/cloud 且静默吞掉 SenseVoice 探测异常（与 `transcribe` 重复）⇒ 改调
  `registerDefaults({ apiKey, allowCloudSTT })`，与 `/v1/voice/transcribe` / `voice_input` 同源；
  接线测试补 list providers 用例（`voiceHandlerRegistration.test.ts` 4 pass）。
- 2026-12-16（STT 故障转移链顺序）：`DEFAULT_FAILOVER_CHAIN` 补入 `sensevoice`
  （`local → sensevoice → cloud → stream`）⇒ 本地已装 SenseVoice 时不会先尝试云端/流式；
  `sttFailoverOnErrorResult.test.ts` 补断言（local 失败且 cloud 同时注册时，优先降级 SenseVoice，cloud 不被调用）。
- 2026-12-16（`/v1/voice/health` 可用性诚实化）：`stt.available` 原判断 `getProviderIds().length > 0`
  （已注册但依赖未装也报 true）⇒ 改调 `STTRegistry.hasAvailableProvider()` 真实探测；探测异常记录
  handleError 并按 false 返回；接线测试补 health 用例（`voiceHandlerRegistration.test.ts` 5 pass）。
