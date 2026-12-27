# 已完成任务行隐藏启停按钮方案

- Issue: [#1088](https://github.com/cocosoft/Liri/issues/1088) `[bug] 已完成任务行仍显示启停按钮，点击必然触发重新启用校验错误`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/cron/CronTaskRow.tsx`、`client/src/tests/cronPage.test.tsx`

## 目标

已完成任务（state 以 comp 开头）行不展示启停按钮（顶部图标按钮与展开面板按钮），避免必然失败的操作；编辑/立即执行/删除按钮保留。

## 方案

### Task 1（TDD）：CronTaskRow 隐藏 completed 启停按钮

**Files:**
- Modify: `client/src/components/views/cron/CronTaskRow.tsx`
- Test: `client/src/tests/cronPage.test.tsx`

**行为：**
- `const isCompleted = task.state?.startsWith("comp") ?? false;`（与 CronPage ended 判定口径一致）；
- 顶部操作区启停按钮包裹 `{!isCompleted && (...)}`；
- 展开面板启停按钮同样 `{!isCompleted && (...)}`；
- onToggleEnabled prop 保留（调用方无需改）。

**Steps:**
- [x] **Step 1: 写失败测试**：completed 任务 enabled=false 渲染后 `queryByTitle("cron.enable")` 与 `queryByTitle("cron.disable")` 均为 null，`getByTitle("cron.editTask")` 存在。
- [x] **Step 2: 验证失败**：当前存在 title=cron.enable 按钮。
- [x] **Step 3: 最小实现**：CronTaskRow 两处条件渲染。
- [x] **Step 4: 验证通过**：CronPage 测试 + 客户端 cron 测试。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- completed 行无启停按钮（顶部/展开），编辑/运行/删除仍存在；
- 非 completed 行启停按钮正常显示与回调不变；
- 不改 store/后端校验；
- CronPage 与客户端 cron 测试通过。

## Review Focus

- 使用与 CronPage 相同的 `startsWith("comp")` 口径；
- 两处按钮都隐藏，避免展开后仍可点击；
- 保留 Props 接口避免破坏调用方/其他测试；
- 不影响 disabled 状态/冷却逻辑；
- 测试使用 completed + enabled=false 场景。
