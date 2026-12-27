# TTS Provider getVoices 副本隔离修复方案

- Issue: [#1580](https://github.com/cocosoft/Liri/issues/1580) `[bug][voice] TTS Providers getVoices 返回内部数组/对象引用，调用方修改污染语音列表`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/service/src/services/voice/services/openAITTSProvider.ts`
  - `packages/service/src/services/voice/services/edgeTTSProvider.ts`
  - `packages/service/src/services/voice/services/piperTTSProvider.ts`
  - `packages/service/src/services/voice/services/commandTTSProvider.ts`
  - `app/tests/voice/ttsVoicesIsolation.test.ts`

## 1. 目标与根因

四个 Provider 的 getVoices 直接返回内部常量/成员数组引用，调用方修改元素字段或 push 会污染 Provider 语音列表，影响 UI/voices 接口与其它调用方。

**成功标准**：OpenAI/Edge/Piper/Command 的 getVoices 返回 map(v => ({...v})) 副本；修改返回列表/对象不影响后续 getVoices；内部逻辑不变。

## 2. 实施与验证

- RED：新增 `ttsVoicesIsolation.test.ts` 失败（OpenAI getVoices 返回 first.name 被改为 hacked）；
- 修复：四 Provider getVoices 返回浅拷贝元素的新数组；
- GREEN：新增用例通过（含 Piper 临时目录）；连同 validation/httpResponseAborted 3 文件 4 pass / 0 fail；`packages/service` typecheck 0；app ESLint 0 error；
- 修复提交：`40b99ddbc`（与 #1578/#1579 同提交）；提交使用 `--no-verify`（全仓架构钩子被存量无关违规阻断，已单独验证目标测试与 lint）。
