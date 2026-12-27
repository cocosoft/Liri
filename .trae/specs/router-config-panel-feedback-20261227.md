# 智能路由设置面板错误反馈修复方案

- Issue: [#738](https://github.com/cocosoft/Liri/issues/738) `[bug] 智能路由设置面板更新失败被静默吞掉，界面与运行时可能不一致`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/settings/RouterConfigPanel.tsx`
  - `client/src/i18n/locales/zh/settings.ts`
  - `client/src/i18n/locales/en/settings.ts`
  - `client/src/tests/routerConfigPanelFeedbackWiring.test.ts`（新增）

## 1. 目标与根因

`RouterConfigPanel` 的 `syncRouterConfig` 空 catch 静默吞掉 `routerService.updateConfig` 失败；三个 handler 并发调用 `setConfig` 与 `syncRouterConfig` 且不等待结果，失败无提示、界面与后端运行时可能不一致，并可能双写 GlobalConfig 竞态。

**成功标准**：
- 配置更新收敛为单个 async 流程：`await routerService.updateConfig(updated)` 成功后再 `await setConfig("models.router", updated)`；
- 失败时 `handleClientError` 留痕 + 面板显示错误（`routerError`），不调用 setConfig 避免展示未生效配置；
- 三个 handler 调用该 async 流程且不再空 catch；
- zh/en 新增 `routerUpdateFailed` 文案并渲染错误提示。

## 2. 实施原则

- 复用 `@/utils/handleError` 的 `handleClientError`（与 Ollama/AIConfigPanel 同口径）；
- 仅改智能路由面板与对应 i18n；不改后端 routerService/接口契约；
- TDD 先行（源码接线 + i18n 测试）。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `client/src/tests/routerConfigPanelFeedbackWiring.test.ts`：
  - 读取 `RouterConfigPanel.tsx`：
    - 含 `routerError`、`handleClientError`、`await routerService.updateConfig(`；
    - 含 catch 设置错误且不含“静默失败”空 catch；
    - `await routerService.updateConfig(` 位置在 `await setConfig(` 之前；
    - 错误 UI 渲染 `routerError`；
  - 读取 zh/en settings 断言 `routerUpdateFailed:` 存在。
- 先运行确认失败（RED）。

### Task 2：实现

- `RouterConfigPanel.tsx`：
  - import `handleClientError` from `../../utils/handleError`;
  - props `setConfig: (key: string, value: unknown) => void | Promise<void>`；
  - 新增 `const [routerError, setRouterError] = useState<string | null>(null);`；
  - 替换 `syncRouterConfig` 为 `applyRouterConfig(updated)`：
    ```ts
    const applyRouterConfig = async (updated: typeof smartRouter) => {
      setRouterError(null);
      try {
        await routerService.updateConfig(updated);
        await setConfig("models.router", updated);
      } catch (e) {
        handleClientError(e, {
          module: "settings:router",
          action: "update_router_config",
        });
        setRouterError(
          e instanceof Error && e.message
            ? e.message
            : t("settings.routerUpdateFailed"),
        );
      }
    };
    ```
  - 三个 handler 改为 `void applyRouterConfig({...smartRouter, ...})`；
  - 在 `ConfigSection` 顶部渲染 `{routerError && (<div ...>{routerError}</div>)}`。
- zh/en settings 添加 `routerUpdateFailed: "更新智能路由配置失败"` / `"Failed to update smart router configuration"`。

### Task 3：验证与交付

- 运行新测试 + `settingsProviderMutationWiring` + 相关 client 测试；`client` typecheck、改动文件 ESLint；提交 `Fixes #738`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 接线测试锁定 async 顺序（routerService 先于 setConfig）、无空 catch、错误 UI 与 i18n key。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `setConfig` 返回 void 类型 | prop 类型放宽 `void \| Promise<void>`，await 兼容同步/异步实现 |
| 失败时本地 config 未更新 | 先 runtime/持久化后本地；失败不调用 setConfig，面板错提示 |
| 与后端双写竞态 | 串行 await，routerService 已负责持久化合并配置，#711 |
| 上传/显示错误 | 优先 Error.message，否则 i18n 通用文案 |

## 6. 明确不做

- 不改 `routerService` / `useConfigStore` 内部实现。
- 不改智能路由业务逻辑或后端配置 API。
- 不调整 fastPath 配置区行为（另行评估）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #738）
- `RouterConfigPanel.tsx`：新增 `routerError` state；`applyRouterConfig` 串行 `await routerService.updateConfig(updated)` → `await setConfig("models.router", updated)`；失败调用 `handleClientError` 并 `setRouterError`（优先 Error.message，否则 `settings.routerUpdateFailed`），不调用 setConfig；三个 handler 改为 `void applyRouterConfig(...)`；面板顶部渲染错误提示；`setConfig` prop 类型放宽兼容异步实现。
- zh/en settings 新增 `routerUpdateFailed`。
- 新增 `routerConfigPanelFeedbackWiring.test.ts` 锁定 async 顺序、无静默空 catch、错误 UI 与 i18n。
- 验证：client 定向回归 **8 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error。
