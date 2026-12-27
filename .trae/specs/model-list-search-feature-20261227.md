# 模型列表关键词搜索功能方案

- Issue: [#469](https://github.com/cocosoft/Liri/issues/469) `[feature] 模型列表支持关键词搜索（名称/模型ID/供应商/能力）`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/modelAdmin/modelListFilter.ts`（新增）
  - `client/src/components/modelAdmin/__tests__/modelListFilter.test.ts`（新增）
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/i18n/locales/zh/settings.ts`
  - `client/src/i18n/locales/en/settings.ts`
  - `client/src/tests/modelPageModelSearchWiring.test.ts`（新增）

## 1. 目标

模型列表支持前端实时关键词过滤，快速定位目标模型；不新增后端请求。

**成功标准**：
- 搜索匹配 `name`/`modelId`/`provider`/`type`/`capabilities`，大小写不敏感、trim、空查询返回全量；
- 搜索框绑定 `modelListQuery`，列表使用过滤结果；
- 无模型保持现有引导空态；有模型但无匹配显示专用「没有匹配的模型」空态；
- 中英文文案齐全。

## 2. 实施原则

- 纯函数抽离 `filterModels`（唯一过滤口径）便于单测；ModelPage 仅接线与渲染。
- 不改 Provider/Task Tab、不改后端、不改模型操作按钮。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `client/src/components/modelAdmin/__tests__/modelListFilter.test.ts`：
  - `filterModels(models, '')` / `'   '` 返回原列表引用或等长；
  - 分别用名称片段、modelId、provider、type、capability、大小写混杂/带空格查询命中预期模型；
  - 无匹配返回 []；不修改入参数组。
- 新增 `client/src/tests/modelPageModelSearchWiring.test.ts`：
  - 读取 `ModelPage.tsx`：断言 import `filterModels`、存在 `modelListQuery`、`filterModels(models, modelListQuery)`、搜索输入绑定 `modelListQuery` / `setModelListQuery`、列表渲染使用 `visibleModels.map(`、包含 `modelListNoMatch` 空态 key；
  - 读取 zh/en settings 断言存在 `modelListSearchPlaceholder` 与 `modelListNoMatch`。
- 先运行确认失败（RED）。

### Task 2：实现

- `modelListFilter.ts`：
  ```ts
  import type { ModelInfo } from "../../types";
  export function filterModels(models: ModelInfo[], query: string): ModelInfo[] {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) =>
      [m.name, m.modelId, m.provider, m.type, ...(m.capabilities ?? [])].some(
        (v) => typeof v === "string" && v.toLowerCase().includes(q),
      ),
    );
  }
  ```
- `ModelPage.tsx`：
  - `const [modelListQuery, setModelListQuery] = useState("");`
  - `const visibleModels = useMemo(() => filterModels(models, modelListQuery), [models, modelListQuery]);`
  - 模型列表 Tab 工具栏/列表上方加搜索输入框（value/onChange，placeholder `t("settings.modelListSearchPlaceholder")`，清除可选）；
  - 渲染分支：`models.length === 0` 保留原引导；`visibleModels.length === 0` 显示 `t("settings.modelListNoMatch")`；否则 `visibleModels.map(...)`。
- zh/en settings 新增两 key 文案。

### Task 3：验证与交付

- 运行新测试 + 既有 modelPage 接线/组件测试；`client` typecheck、改动文件 ESLint；提交修复（`Fixes #469`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 单测覆盖所有匹配字段与边界；接线测试锁定 UI 接线与空态。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 列表为空 vs 过滤为空混淆 | 先判断 `models.length === 0`，再判断 `visibleModels.length === 0` |
| 性能 | 仅本地 `useMemo` 过滤，无额外网络请求 |
| 破坏现有模型操作 | 仅替换列表数据源 `models` → `visibleModels`，操作仍按 id |

## 6. 明确不做

- 不做后端搜索/分页（模型列表为前端全量已有数据）。
- 不改 Provider/Task Tab 搜索。
- 不做能力多选/供应商下拉高级筛选（后续可扩展）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #469）
- 新增 `modelListFilter.ts` `filterModels(models, query)`：匹配 name/modelId/provider/type/capabilities，大小写不敏感、trim、空查询返回原引用。
- `ModelPage.tsx`：新增 `modelListQuery` state、`visibleModels` useMemo、列表上方搜索输入；渲染按 `visibleModels`，模型存在但无匹配时显示 `modelListNoMatch` 空态。
- zh/en 新增 `modelListSearchPlaceholder` / `modelListNoMatch`。
- 新增 `modelListFilter.test.ts`（字段/大小写/边界）与 `modelPageModelSearchWiring.test.ts`（UI 接线/空态/i18n）。
- 验证：client 定向回归 **17 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error（`ModelPage` 仅存 1 条既有 hook warning）。
