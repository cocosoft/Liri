# 工作台真机 E2E 验证记录

> **日期**：2026-12-31
> **结论**：修复 E2E 工具脚本后，工作台相关真机测试全部通过；未发现产品功能回归。

## 执行内容与结果

| 测试 | 真实执行方式 | 结果 |
|---|---|---|
| Client Playwright E2E | `client: bun run test:e2e`（真实后端 + Vite + chromium） | **16 passed / 5 skipped / 0 failed** |
| 工作台 L2 抽样巡检 | `dev_docs/dailys/.../l2-sweep.ts`（本机 Edge，headless） | **8/8 入口通过，0 fail；交互点 25 pass / 1 skip** |
| 工作台 L3 真实写入闭环 | 隔离实例（临时 `LIRI_HOME`） | **21 pass / 1 skip / 0 fail**；用户真实库 mtime 未变化 |
| 工作项 HTTP E2E | 隔离实例 `items-http-e2e.ts` | **9/9 pass** |
| brief 命令探针 | 隔离实例 `brief-probe.ts` | **通过**（摘要含会话上下文，无 undefined 角色） |
| 写入流程探针 | 隔离实例 `write-flows-probe.ts` | **13/13 通过** |
| 负向路径巡检 | 隔离实例 `neg-sweep.ts` | **12 pass / 2 skip / 0 fail** |

> L2 的 1 个 skip：`/cron` 的「重试配置」在页面中未匹配到可点击元素（样本/UI 语义差异，非功能失败）。

## 修复并关闭的 Issue

| Issue | 问题 | 修复 | 验证 |
|---|---|---|---|
| [#2754](https://github.com/cocosoft/Liri/issues/2754) | `isolated-instance.ts` 在目录迁移后 `APP_DIR` 上溯层级错误；Windows 下 `spawn('bun')` 无法解析 npm shim | `APP_DIR` 改为上溯 5 层到仓库根；改用 `process.execPath` 启动隔离后端 | L3 21 pass/1 skip/0 fail；items 9/9 pass |
| [#2755](https://github.com/cocosoft/Liri/issues/2755) | `l2-sweep.ts` 的 Playwright 入口只上溯 3 层，解析到 `dev_docs/client` | `PW_ENTRY` 改为上溯 4 层到仓库根 `client/node_modules/@playwright/test/index.mjs` | L2 8 入口通过；client Playwright 16 pass/5 skip/0 fail |

两个 issue 均已在修复并复测通过后关闭。

## 说明

- 两个 E2E 审计脚本位于被 `.gitignore` 忽略的 `dev_docs/dailys/...` 本地目录，修复仅影响本地巡检工具，不涉及产品源码。
- 真机测试期间未改用户真实数据：隔离实例使用临时 `LIRI_HOME` / `LIRI_DATA_DIR` 并校验真实库 mtime 未变化。
