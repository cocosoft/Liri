# 设置默认模型弹窗空输入处理修复方案

- Issue: [#379](https://github.com/cocosoft/Liri/issues/379) `[bug] 设置默认模型提示可留空清除但后端恒 400：死路径与未 trim 输入`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/i18n/locales/zh/settings.ts`
  - `client/src/i18n/locales/en/settings.ts`
  - `client/src/tests/modelPageSetDefaultWiring.test.ts`（新增）

## 1. 目标与根因

Prompt 文案声称留空清除默认，但后端对空 `modelId` 恒 400；前端仍发请求并残留 `modelDefaultCleared` 分支；输入未 trim。

**成功标准**：提示文案与后端契约对齐（只提示输入模型 ID）；空输入视为取消不请求；请求使用 trim 后 modelId；成功 toast 只保留 `modelDefaultSetTo`；取消（null）行为不变。

## 2. 实施原则

- 不改后端非空校验（不恢复不存在的清除语义）。
- 只做 UI 提示与输入归一；TDD：源码接线 + i18n 文案断言先失败。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `client/src/tests/modelPageSetDefaultWiring.test.ts`：
  - 读取 `ModelPage.tsx`，截取 `handleSetDefaultModel` 块：
    - 含 `const trimmedModelId = modelId.trim()`（或 `raw.trim()`）、`if (!trimmedModelId) return`；
    - 调用 `modelSwitchService.setDefaultModel(provider.id, trimmedModelId)`；
    - 不含 `modelDefaultCleared`；
  - 读取 zh/en settings：
    - `modelSetDefaultPrompt` 段不含 `留空清除` / `leave empty`，且含 `模型 ID` / `model ID`；
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelPage.tsx` `handleSetDefaultModel`：
  ```ts
  const rawModelId = prompt(t("settings.modelSetDefaultPrompt", { provider: provider.name }), "");
  if (rawModelId === null) return;
  const trimmedModelId = rawModelId.trim();
  if (!trimmedModelId) return;
  try {
    await modelSwitchService.setDefaultModel(provider.id, trimmedModelId);
    toastInfo(t("settings.modelDefaultSetTo", { provider: provider.name, modelId: trimmedModelId }));
  } catch (e) { ... }
  ```
- zh `modelSetDefaultPrompt`: `'为 "{{provider}}" 设置默认模型 ID:\n输入模型 ID'`；en: `'Set default model ID for "{{provider}}":\nEnter the model ID'`；`modelDefaultCleared` key 保留不删（兼容历史引用，当前无调用）。

### Task 3：验证与交付

- 运行新测试 + 既有 modelPage 接线测试 + `client` typecheck + 改动文件 ESLint；提交修复（`Fixes #379`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 接线测试锁定 trim/空取消/参数/无 cleared 分支；文案中英一致；后端测试不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 用户原本期望清除默认 | 后端从未支持，当前只会报错；改为取消并移除误导文案，后续若实现真正清除可再设计 |
| i18n 其它语言/key | 仅 zh/en 现有文件；保留 `modelDefaultCleared` 避免引用断裂 |
| 输入首尾空格 | trim 后请求，提升可用性 |

## 6. 明确不做

- 不实现后端“清除默认模型”功能（语义涉及 default config 不可删，另行设计）。
- 不改 `modelSwitchService` / 后端 handler。
- 不改任务分工等其它 prompt。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #379）
- `ModelPage.tsx`：`handleSetDefaultModel` 对 prompt 结果 trim，空输入直接返回（视为取消，不发必然 400 的请求）；请求与成功 toast 使用 trim 后 `trimmedModelId`；移除 `modelDefaultCleared` 死分支。
- zh/en `modelSetDefaultPrompt` 删除「留空清除默认」/ "leave empty to clear the default" 承诺。
- 新增 `modelPageSetDefaultWiring.test.ts`：trim/空返回/参数/无 cleared 分支 + 中英文 prompt 断言。
- 验证：client 定向回归 **21 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error（`ModelPage` 仅存 1 条既有 hook warning）。
