# CronPage 失效选中 ID 清理方案

- Issue: [#1141](https://github.com/cocosoft/Liri/issues/1141) `[bug] CronPage 任务删除/清理后 selectedTaskIds 残留，批量操作栏显示已删任务`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/CronPage.tsx`、`client/src/tests/cronPage.test.tsx`

## 目标

每当 `tasks` 变化时，`selectedTaskIds` 仅保留仍存在于任务列表中的 id；全部失效时批量操作栏消失；有效选中保持不变；未变化时引用不变避免多余渲染。

## 方案

### Task 1（TDD）：tasks 变化裁剪 selectedTaskIds

**Files:**
- Modify: `client/src/components/views/CronPage.tsx`
- Test: `client/src/tests/cronPage.test.tsx`

**行为：**
```tsx
useEffect(() => {
  setSelectedTaskIds((prev) => {
    if (prev.length === 0) return prev;
    const validIds = new Set(tasks.map((task) => task.id));
    const next = prev.filter((id) => validIds.has(id));
    if (next.length === prev.length && next.every((id, i) => id === prev[i])) {
      return prev;
    }
    return next;
  });
}, [tasks]);
```
- 保留现有单任务删除/清理/批量操作逻辑（无需逐个手动清理）。

**Steps:**
- [x] **Step 1: 写失败测试**：tasks=[a,b]，点击第一行 checkbox 选中 a，批量栏出现；rerender tasks=[b] 后断言批量栏（cron.batchSelected）消失。
- [x] **Step 2: 验证失败**：当前 selectedTaskIds 仍含 a，批量栏仍在。
- [x] **Step 3: 最小实现**：tasks 变化裁剪 effect。
- [x] **Step 4: 验证通过**：CronPage 测试 + 客户端 cron 测试。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 任务被删除/清理/刷新消失后，选中集合剔除失效 id，批量栏按剩余数量显示或消失；
- 仍存在任务保持选中状态；
- 空选中时不触发无意义 setState（返回 prev）；
- 不影响选择/反选/批量操作业务；
- CronPage 与客户端 cron 测试通过。

## Review Focus

- 使用 Set 过滤，保持原顺序；
- next 与 prev 等长同序时返回 prev，避免 effect 循环渲染；
- effect 依赖 [tasks]；
- 不改 batch action 内部逻辑；
- 测试通过 rerender 模拟任务列表更新。
