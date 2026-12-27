# 模型编辑弹窗文案与图片预算清除按钮修复方案

- Issue: [#402](https://github.com/cocosoft/Liri/issues/402) `[bug] 模型编辑弹窗仍用 override 时代语义：『恢复默认』只清图片预算且无 override 也可点丢编辑`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/modelAdmin/ModelMetaEditor.tsx`
  - `client/src/i18n/locales/zh/knowledge.ts`
  - `client/src/i18n/locales/en/knowledge.ts`
  - `client/src/components/modelAdmin/__tests__/ModelMetaEditor.test.tsx`

## 1. 目标与根因

编辑器已写 DB 事实源，但提示仍称「覆盖内置默认值」，按钮仍称「恢复默认」实际只清理图片预算 override；无 override 时按钮仍可点并关闭弹窗丢弃未保存编辑。

**成功标准**：提示/按钮/错误文案准确反映 DB 保存与图片预算清理；无 override 时按钮 disabled；有 override 点击仍按规范 modelId 调用 deleteModelOverride；TaskAssignment 的「恢复默认」不受影响。

## 2. 实施原则

- 保留 `model.restoreDefault` / `restoreDefaultFailed` keys 给 TaskAssignment；ModelMetaEditor 改用新 key。
- 最小 UI 改动：不调整保存逻辑/关闭流程；仅文案 + disabled 条件 + 错误兜底 key。
- TDD：组件测试先改/加断言。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 修改 `client/src/components/modelAdmin/__tests__/ModelMetaEditor.test.tsx`：
  - 既有「恢复默认按规范 modelId 删除 override」用例：
    - `mocks.configService.list.mockResolvedValue({ 'models.overrides.canonical-m-1.imagePixelBudget': 1024 })`（让有 override，按钮可用）；
    - 点击 `model.clearImageOverride`（原 `model.restoreDefault` 不再出现在编辑器）；
  - 新增用例：默认无 override ⇒ `screen.getByText("model.clearImageOverride")` 对应按钮 `disabled === true`，点击不调用 `deleteModelOverride`；
  - 断言提示文案 key 仍为 `model.overrideHint`（文案在 i18n 文件校验另可由测试读取 zh/en 断言新内容）。
- 先运行确认失败（新 key 不存在/旧按钮仍启用/点击无效）。

### Task 2：实现

- zh/en knowledge：
  - `overrideHint` 改为 DB 事实源说明（中文「修改后保存到模型数据库（作为该模型当前配置）」/ 英文 "Changes are saved to the model database for this model"）；
  - 新增 `clearImageOverride`（「清除图片预算覆盖」/ "Clear Image Budget Override"）与 `clearImageOverrideFailed`（「清除图片预算覆盖失败」/ "Failed to clear image budget override"）。
- `ModelMetaEditor.tsx`：
  - `const hasImageOverride = initialImage.pixelBudget !== undefined || initialImage.maxBytes !== undefined;`
  - `handleReset` catch 兜底 `t("model.clearImageOverrideFailed")`；
  - 按钮文案 `t("model.clearImageOverride")`、`disabled={saving || !hasImageOverride}`。
- 不改 `TaskAssignment.tsx` 和 `model.restoreDefault`。

### Task 3：验证与交付

- 运行 `ModelMetaEditor.test.tsx` + `TaskAssignment.test.tsx` + 相关 client 回归、`client` typecheck、改动文件 ESLint；提交修复（`Fixes #402`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定有/无 override 的按钮行为与新按钮 key；TaskAssignment 测试继续验证 `model.restoreDefault` 不受影响。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 误删 restoreDefault 导致 TaskAssignment 崩 | 保留原 key，只给编辑器新增 key |
| 无 override 时用户仍想关闭弹窗 | 取消按钮仍在；按钮禁用仅防误清空丢弃编辑 |
| 旧测试引用 restoreDefault | 同步更新为 clearImageOverride 并设置 override fixture |

## 6. 明确不做

- 不实现「恢复全部模型字段为内置默认值」（需后端默认值来源/接口设计，另行评估）。
- 不改 TaskAssignment 重置语义。
- 不改 `deleteModelOverride` 实现。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #402）
- `ModelMetaEditor.tsx`：提示沿用 `model.overrideHint`（新 DB 事实源文案）；`hasImageOverride` 判断按钮 `disabled={saving || !hasImageOverride}`；按钮文案改 `model.clearImageOverride`，错误兜底改 `model.clearImageOverrideFailed`；TaskAssignment 的 `model.restoreDefault` 保持不变。
- zh/en knowledge：`overrideHint` 改为保存到模型数据库说明；新增 `clearImageOverride` / `clearImageOverrideFailed` 中英文 key。
- `ModelMetaEditor.test.tsx`：清除按钮用例改用新 key 并注入 override fixture；新增无 override 按钮禁用且不调用删除用例。
- 验证：client 定向回归 **23 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error。
