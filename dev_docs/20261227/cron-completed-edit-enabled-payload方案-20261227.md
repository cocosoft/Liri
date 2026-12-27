# 已完成任务编辑省略未变更 enabled 方案

- Issue: [#762](https://github.com/cocosoft/Liri/issues/762) `[bug] 编辑已完成任务仅改名称时仍携带 enabled 触发重新启用校验而保存失败`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/CronPage.tsx`、`client/src/tests/cronPage.test.tsx`

## 目标

编辑任务时，若用户未改变 `enabled` 复选框值，提交载荷不包含 `enabled` 字段；从而已完成/暂停/启用任务改名等非调度编辑不再触发后端状态机恢复/暂停分支；新建仍始终携带 enabled，用户主动切换 enabled 仍携带并由后端校验。

## 方案

### Task 1（TDD）：buildCronPayload 可选 includeEnabled

**Files:**
- Modify: `client/src/components/views/CronPage.tsx`
- Test: `client/src/tests/cronPage.test.tsx`

**接口/行为：**
- `buildCronPayload(form, options?: { includeEnabled?: boolean })`：
  - `includeEnabled !== false` 时写入 `payload.enabled = form.enabled`（新建默认保持原行为）；
  - `includeEnabled === false` 时省略该键。
- `CronPage` 提交处：
  - 新建：`buildCronPayload(form)`（含 enabled）；
  - 编辑：`buildCronPayload(form, { includeEnabled: form.enabled !== editingTask.enabled })`。
- 编辑 completed 任务仅改名称 ⇒ payload 无 enabled ⇒ 后端 update 不进入 wantResume/wantPause，保持 completed 并保存名称。

**Steps:**
- [x] **Step 1: 写失败测试**：`cronPage.test.tsx` 新增 completed 任务（enabled:true）编辑仅改名，断言 updateTask 载荷 name 更新且无 enabled 属性。
- [x] **Step 2: 验证失败**：当前载荷含 enabled:true。
- [x] **Step 3: 最小实现**：buildCronPayload 可选参数 + 编辑提交按是否变更传参。
- [x] **Step 4: 验证通过**：CronPage 测试 + 类型检查。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 编辑且 enabled 未变 ⇒ payload 无 enabled（成功编辑 completed 任务名称）；
- 新建任务仍包含 enabled；
- 编辑时主动切换 enabled ⇒ payload 包含新 enabled（后端状态机校验生效）；
- 其他 payload 字段（name/prompt/schedule/target/silent/agentId/expectedUpdatedAt）不变；
- CronPage 测试通过。

## Review Focus

- 仅在 editingTask 存在时比较 enabled；新建不省略；
- `formFromTask` 对 completed 仍回填原 enabled，不改变表单显示；
- 不改变 CronCreateModal 表单本身；
- 不修改后端 CronService 校验；
- 现有编辑 expectedUpdatedAt 测试不回归。
