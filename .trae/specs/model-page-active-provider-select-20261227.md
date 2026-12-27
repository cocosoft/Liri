# 模型管理页供应商选项过滤停用项修复方案

- Issue: [#433](https://github.com/cocosoft/Liri/issues/433) `[bug] 添加模型/孤儿重绑下拉未过滤停用供应商：可绑定到不可用供应商`
- 日期：2026-12-27
- 状态：**实施中**（事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/tests/modelPageActiveProviderWiring.test.ts`（新增）

## 1. 目标与根因

`AddModelModal` 与孤儿重绑下拉使用全部 `store.providers`，含 `isActive=false` 供应商；绑定后运行时不可用。

**成功标准**：两处下拉只列出 `isActive=true` 供应商；无启用供应商时行为安全（不提交/仅占位）；不改后端 API。

## 2. 实施原则

- `ModelPage` 内 `useMemo` 计算 `activeProviders` 并替换两处引用；最小改动。
- TDD：源码接线测试先失败。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `client/src/tests/modelPageActiveProviderWiring.test.ts`：
  - 读取 `ModelPage.tsx`：
    - 断言包含 `store.providers.filter(` 且过滤条件含 `.isActive`；
    - 断言 `<AddModelModal` 附近包含 `providers={activeProviders}`；
    - 断言存在 `activeProviders.map((p)`（孤儿重绑选项）；
    - 断言不再出现 `providers={store.providers}` 或 `store.providers.map((p)`（或被替换）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelPage.tsx`：
  - 组件内（`const isDark = ...` 之后或合适位置）：
    ```ts
    const activeProviders = useMemo(
      () => store.providers.filter((p) => p.isActive),
      [store.providers],
    );
    ```
  - 孤儿重绑 `<select>` options 改用 `activeProviders.map(p => ...)`；
  - `<AddModelModal providers={activeProviders} ... />`。
- 确认 `useMemo` 已导入。

### Task 3：验证与交付

- 运行新测试 + 既有 modelPage 接线/组件测试（PricingPanel/Settings/TaskAssignment）、`client` typecheck、改动文件 ESLint；提交修复（`Fixes #433`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 接线测试锁定过滤条件与两处接线；现有测试保持。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 用户想在停用供应商下预配置模型 | 当前绑定后不可用更差；需先启用供应商，可在供应商 Tab 启用；后续若需可放开并加提示 |
| `store.providers` 变化 | useMemo 依赖 `[store.providers]` 自动更新 |
| 无启用供应商 | 下拉只剩占位/AddModelModal 现有校验阻止无 provider 提交 |

## 6. 明确不做

- 不改后端 `handleUpdateModel` / `handleCreateCustomModel` 校验。
- 不改孤儿重绑 store 逻辑。
- 不改 AddModelModal UI 结构。

## 7. 实施结果（待回填）

- 待实施完成后回填测试输出与提交号。
