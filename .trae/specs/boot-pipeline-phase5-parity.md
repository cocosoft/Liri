# BootPipeline Phase 5 与生产启动的注册项差异清单（2026-11-29）

> 性质：**前置评估**（只读核对，不改代码、不切轨）。
> 触发：11-26 盘点 §10.3 指出"`bootstrap/pipeline` 未被 `main.ts` 接线"；`workflow:run-template`
> 不可达即由此产生（已按 `entrypoints/init.ts` 单点收口，`ed88ebf69`）。本清单回答：
> **如果要把 `main.ts` 切到 BootPipeline，Phase 2–6 的注册项在产线是否已有等价接线？**
> 结论：**已有等价接线 ⇒ 切轨收益≈0，风险是替换掉已验证的启动时序，不建议接。**

## 1. 逐项对照（静态核对）

| Phase | 注册 id | 具体动作 | 生产对应点 | 结论 |
|---|---|---|---|---|
| 2 | `config:load` | `loadStartupConfig()` | `entrypoints/init.ts:125` | ✅ 已覆盖 |
| 2 | `config:load` | 读用户设置 `dataDirectory` → `setUserDataDirOverride()` | `entrypoints/init.ts:104` | ✅ |
| 2 | `config:load` | `enableConfigs()` | `entrypoints/init.ts:143` | ✅ |
| 2 | `config:load` | `ensureDataDirectories()` | `entrypoints/init.ts:149`（另 `main.ts:1954`） | ✅ |
| 2 | `config:load` | `setupGracefulShutdown()` | `entrypoints/init.ts:175` | ✅ |
| 4 | `di:startup` | `DIContainer.bootstrap(moduleRegistry, …)` | `main.ts:1261-1284`（注入 `initializeEnvironment`/`registerSpis` 回调） | ✅ |
| 5 | `domain:init` | `injectTrustedWorkspaceFromEnv(configManager)` | `main.ts:1348` | ✅ |
| 5 | `domain:init` | `modelPricingService.initialize()` + `loadModelsFromDb()`（空则 YAML 兜底）+ `loadDbPricing()` | `main.ts:1354-1379` | ✅ 逐句同构 |
| 5 | `domain:init` | `setupModuleBridgeOnStartup()` | `main.ts:1486-1489` | ✅ |
| 5 | `domain:init` | 工作流模板域（Provider + 工具） | `entrypoints/init.ts:377-392`（`registerWorkflowTemplateDomain`） | ✅（2026-11-29 `ed88ebf69`） |
| 5 | `domain:init` | `SmartRouter`（**tiers 硬编码空数组**，注释标明 benchmark 专用） | 产线由 `main.ts` 自建并从 DB 填 tiers | ⚠️ 有意不同（非缺失） |
| 5 | `domain:init` | `wireReplyEffectRuntime()` | `entrypoints/channelRuntime.ts`（生产启动调用；模块内幂等） | ✅ |
| 6 | `infra:startup` | 工具 / 命令 / 监控 / 模型管理 / CoreAPI+Gateway | `entrypoints/init.ts:182-374` 的并行块（同五项） | ✅ |
| 1 | `env:detect` | 仅就绪确认日志（Windows 安全适配、单实例由 `main.ts` 先行执行） | `main.ts` 前置 | ✅ 无逻辑 |
| 7 | `interface:start` | 仅日志；模式分发仍在 `launch()` 的 switch | `main.ts` 分发 | ✅ 无逻辑 |
| 8 | `boot:complete` | SLO 报告与红线告警 | `entrypoints/init.ts` 尾部（同口径） | ✅ |

## 2. 结论与建议

1. **不建议把 `main.ts` 切到 BootPipeline**：Phase 2–6 的每一项在产线都已有等价接线（上表逐条可复核），
   切轨带来的唯一"收益"是把已验证的启动时序换成第二套实现；风险面（`--print`/`--pipe` 分发、
   `--http-only` 分支、SPI 注入顺序、`initFailures` 汇总）全部要重测。
2. **保留管道现状**：`BootPipelineIntegrator` 作为 benchmark 启动轨（`scripts/benchmark-startup.ts`）继续存在；
   Phase 5 的注册改为调用与产线**同一入口**（如 `registerWorkflowTemplateDomain`），避免"脚本与产线两套"。
3. **若未来确需切轨**，前置条件（缺一不可）：
   - 把 `launch()` 的 T2 模式分发（REPL / print / pipe / daemon / http-only / test）逐个映射为 Phase 7 子处理器；
   - `launch()` 中 `initFailures` 汇总与 `wrapInit` 语义迁入管道（当前两处实现）；
   - 以 `bootstrap/pipeline` 的 dry-run 对照启动耗时与失败聚合，再灰度。

## 3. 如实边界

- 本清单为**静态核对**（文件:行号），**未**真机执行 `executePipeline()` 做对照；
- 表中"✅"= 生产启动路径上有同语义调用，不代表两边实现逐字节相同（`SmartRouter` 已明确不同）；
- 未覆盖 Phase 3（纯就绪确认）与各 Phase 的 `handleError` 分支差异（均非启动语义）。
