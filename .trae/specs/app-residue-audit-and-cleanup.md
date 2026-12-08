// MIT License
// Copyright (c) 2026 190615273@qq.com

# app 残留与重复审计：六域拆包后的收口与清理方案

- **状态**：✅ **已执行（2026-12-08）** —— P0 / P1 / P2 落地（5 个提交）；P3（M3）经分层门禁否决后**取消**；`bun run typecheck` 通过，`tests/plugins` 137 pass
- **前置**：[module-extraction-to-packages.md](./module-extraction-to-packages.md) 已执行（office / plugins / mcp 三个新包 + media/skills 补迁，`4b201c1a4` → `d6ff29423`）
- **目标**：回答三个问题 —— ① `app/` 内是否还有**未迁移**的实现；② 是否还有**重复**（实现 / 兼容层 / 陈旧物）；③ 如何**重组或清理**，且不引入新基线、每步可独立 revert。
- **事实源**：`scripts/modules-to-layers.json` · `app/tsconfig.json` · `scripts/lib/sourceRoots.ts` · `lint:arch` / `lint:infra` / `lint:package-independence` / `lint:kernel-api`

---

## 1. 审计方法与原始读数

| 检查 | 方法 | 读数 |
|---|---|---|
| 精确重复文件 | 对 `app/src` + `packages/*/src` 全部 `.ts/.tsx`（>500B）做 SHA-256 分组 | **0 组**（无逐字节重复） |
| 同名导出 | 抽取两棵树 `export (class/interface/type/function/const/enum) NAME` 求交集 | 221 个同名，抽样为 **类型镜像**（app 侧投影 vs 包内定义），非实现重复 |
| 六域实现残留 | 在 `app/src` 搜 `class MCPConnectionManager/MCPToolBridge/MCPServerManager/MCPMarketplace/MCPToolRegistry/MCPAuth/SkillRegistry/SkillLoader/SkillManager/PluginLifecycleManager/PluginHostSupervisor/PluginMarketplace` | **0 命中** |
| 精确消费者 | 全仓搜旧路径 / 兼容层引用（`@modules/plugins/PluginLoader`、`@pyapp/office`、`plugins/managers/PluginLoader` 等） | 见 §3 各项 |
| 分层扫描根 | `resolveSourceRoots()` 只扫 `app/src` + `packages/*/src` | `app/packages` **不在扫描面** |

> 结论：**六域的核心实现已全部在 packages 内，app 侧没有第二套实现**。残留集中在「装配外溢 / 兼容层 / 陈旧物」三类，共 8 项。

---

## 2. 六域现状核对

| 域 | app 侧剩余 | 判定 |
|---|---|---|
| office | `modules/doc/{DocModule.ts(705),index.ts,api/officeHandlers.ts(1384)}`、`modules/mail/MailModule.ts(73)`、`modules/calendar/CalendarModule.ts(99)` | 生命周期 + HTTP 层，**符合**上轮 §2；`officeHandlers` 位置可再议（§4 M3） |
| media | `tools/media/MediaModule.ts(126)` | 仅注册 15 个包内工具，**符合**；头注释写 16 个 → 注释漂移（§3 C4） |
| plugins | `plugins/index.ts(1400)`、`plugins/PluginLoader.ts(28)`、`core/PythonPluginAdapter.ts`、`core/pythonPluginConfigMigration.ts`、`bundled/*` | `bundled` 为第一方插件（留 app 正确）；其余三项见 §3 C2 / §4 M1/M2 |
| mcp | 仅装配：`bootstrap/gracefulShutdown.ts`、`cli/handlers/mcpHandler.ts`、`commands/builtin/mcp/MCP.ts`、`infrastructure/http/handlers/mcp-*.ts` | **无实现残留** |
| skills | 仅命令/入口：`commands/builtin/skill`、`cli`；`SkillRunTool` 已在 `@openliri/tool-agent` | **无实现残留** |
| channels | 仅消费者：`bootstrap/`、`entrypoints/repl.ts`、`infrastructure/http/handlers/channel-plugin-handlers.ts` | **无实现残留** |

app 对六包的依赖面（`@openliri/<pkg>` 非测试命中）：office 8 文件/62 处、plugins 18/76、mcp 11/38、tool-media 6/13、tool-office 3/4；skills/channels 经 `@modules/*` 别名消费。

---

## 3. 清理清单（死代码 / 兼容层 / 陈旧物）

### C1 删除 `app/packages/office` 死桩【P0，低风险】

- **位置**：`app/packages/office/index.ts`（导出 `./email/EmailTool`、`./calendar/CalendarTool` 等）、`app/packages/office/package.json`（`@pyapp/office`）。
- **证据**：
  - 该目录只有 2 个文件，`index.ts` 引用的 `./email/*`、`./calendar/*` **均不存在**；
  - `app/tsconfig.json` 的 `include`（L464–493）**不含** `app/packages` ⇒ 从未参与类型检查，CI 绿是"没检查"而非"没问题"（AR-3 同源风险）；
  - 根 `package.json` workspaces 为 `["packages/*"]` ⇒ 不是 workspace；
  - 全仓 `@pyapp/office` 仅命中该桩自身与历史文档；`app/packages/office/{email,calendar}` 的实现已于 P2 迁入 `packages/office/src/office/{email,calendar}`。
- **同批需改的引用（否则门禁指向空目录）**：
  - `scripts/kernel-api-surface.ts:70`（`CONSUMER_ROOTS` 移除 `'app/packages'`，跑 `lint:kernel-api` 确认无分级漂移 —— 该桩无任何 `@openliri` 导入，预期不漂移）；
  - `scripts/lint-kernel-purity.ts:852-855`（`consumerRoots` 移除 `app/packages`）；
  - `scripts/codemod-core-imports.ts:13,28`（一次性 codemod 的 `ROOTS`）；
  - `scripts/modules-to-layers.json:76`（office 描述中的「既有 `app/packages/office` 的 email/calendar 实现」）；
  - `app/eslint.office.config.js:11`（注释）。
  - `app/src/agent/pdcaRoles.ts:79`、`app/src/tasks/lro/stepExecution.ts:235,326,359`、`app/tests/tasks/lroStepExecutionSeams.test.ts:141,157` 是**历史事故记录注释**，删除后仍可作为"换目标凑字面"的反例阅读，**不改**。
- **验收**：`bun run lint:kernel-api`（分级不变）→ `bun run typecheck` → `bun run ci`。
- **回滚**：独立提交，`git revert` 即恢复目录与扫描根。

### C2 删除 `app/src/plugins/PluginLoader.ts` 兼容 shim【P0，低风险】

- **位置**：[PluginLoader.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/plugins/PluginLoader.ts)（28 行，纯委托到 `@openliri/plugins/core/PluginLoader`）。
- **证据（CD01–CD04）**：
  - 静态：全仓搜 `@modules/plugins/PluginLoader` / `./PluginLoader` / `new PluginLoader`，**除自身外 0 命中**；
  - 动态：`import('@modules/plugins/PluginLoader')` 0 命中；字符串注册 0；
  - 测试：`app/tests/plugins/**` 均直接导入 `@openliri/plugins/core/PluginLoader`，不经 shim；
  - 门禁例外：`scripts/lint-architecture.ts:1630` 专为它保留 `'plugins/PluginLoader.ts'` 一条例外。
- **处置**：删除文件 + 移除该例外行 + 修正 `scripts/lint-architecture.ts:1623` 注释。
- **验收**：`bun run lint:arch`、`bun run test app/tests/plugins`。

### C3 清理 agent 侧 `PluginLoader`【P1，中风险，先摘入口后删实现（CD05）】

- **位置**：[managers/PluginLoader.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/agent/managers/PluginLoader.ts)（435 行，自带依赖图/冲突检测），由 `agent/index.ts:38` 导入并在 L144 作为公共桶导出。
- **证据**：全仓除 `agent/index.ts` 外**无导入、无 `new PluginLoader(...)`、无字符串/动态引用**；`packages/*` 不能反向依赖 app。
- **为什么不一刀删**：它是 `@modules/agent` 的公共导出面，可能有仓外脚本/工具链按名导入（静态搜不到）。
- **处置（两步）**：
  1. 首个提交：从 `agent/index.ts` 桶移除该导出（观察：全量测试 + 启动冒烟；无告警/无 "undefined is not a constructor"）；
  2. 下个提交：删除实现文件（提交信息记录 CD01–CD06 结论与回滚哈希）。
  - 若第 1 步出现任何消费者 ⇒ 放弃删除，改为 `@deprecated` 标记 + `process.emitWarning` 观察期。

### C4 陈旧文档与注释【P0，低风险】

| 项 | 证据 | 处置 |
|---|---|---|
| `packages/office/DESIGN.md`（488 行） | L35「新建独立包 `@pyapp/office`，放在 `app/packages/office/`」；`@pyapp/office` 命名、目录、依赖图均与现状不符 | 重写为 20–40 行 README（指向 `module-extraction-to-packages.md` §10 与 `src/office/index.ts`），或删除（内容已被规格取代） |
| `app/src/tools/media/MediaModule.ts:7` | 注释「注册 16 个 media 工具」，实际注册 15 个（L99 日志与 `getCapabilities` 均为 15） | 改注释为 15 |
| 空目录 `app/src/plugins/install/` | 本机空目录（git 不跟踪） | 本地清理，无需提交 |

---

## 4. 装配外溢（实现仍留 app，建议下沉）

> 判定口径：**包内能独立成立、只差 1–2 个 app 单例/第一方插件注入点** ⇒ 属"未迁移"，而不是"app 装配"。

### M1 `PluginSystem` 下沉为 `packages/plugins/host/PluginHost`【P2，中高风险】

- **证据**：`app/src/plugins/index.ts` 1400 行，组合 `PluginLoader/Registry/Lifecycle/Dependency/Config/EventSystem`（均来自包），仅两处 app 依赖：
  - `./bundled/BundledPluginManager`（第一方插件发现，L40/L423）；
  - `./core/PythonPluginAdapter`（L63）。
- **目标形态**：`packages/plugins/host/PluginHost.ts` 承载全部编排；app 只保留 `pluginSystem` 单例 + 注入：
  - `BundledPluginProvider`（app 提供 `scan()/fallback()`，`bundled/` 仍留 app）；
  - `PythonPluginRuntimePort`（app 注入适配器工厂）。
- **收益**：plugins 包对外提供**完整宿主**，app 侧只剩装配；为后续"插件能力被 MCP/CLI/其它入口复用"消除反向依赖。
- **风险**：插件加载/热载/签名/宿主进程路径全部经过此类；必须**纯移动不改编排**，分两个提交：
  1. 仅移动 `PluginSystem` 类 + 端口接口（行为逐字不变）；
  2. 再迁移 Python 相关（见 M2）。
- **验收**：`bun test app/tests/plugins`（19 文件，137+ 用例）+ 插件加载/禁用/热载冒烟 + `lint:package-independence` 零新增。

### M2 Python 适配层：先迁纯逻辑，再谈适配器【P2】

- `core/pythonPluginConfigMigration.ts`：**纯逻辑**（仅 `node:fs` + `@openliri/plugins/host/pluginConfigPort`）⇒ 可直接迁 `packages/plugins/core/`，测试同步改导入（`app/tests/plugins/pythonPluginConfig.test.ts`）。
- `core/PythonPluginAdapter.ts`：仍依赖 `@modules/ai`（`JsonRpcBridge`/`WorkerGuard`）与 app `tools/ToolRegistry`、`tools/types/{Tool,ToolResult}`。迁包前需：
  - 工具注册改用既有 `pluginToolRuntimePort`（或扩展为 `ToolRegistrationPort`）；
  - `JsonRpcBridge`/`WorkerGuard` 从 `@modules/ai` 下沉 `infra`（或经端口注入）。
  - 在此之前**保留在 app 并记录理由**，不做"半迁"。

### M3 `officeHandlers` 位置重组【P3，❌ 已取消（分层门禁否决）】

- **证据**：`app/src/modules/doc/api/officeHandlers.ts` 1384 行 / 38 个 `handle*`，是纯 HTTP 适配；其余 HTTP handler 均在 `app/src/infrastructure/http/handlers/`。
- **消费者**：`app/src/modules/doc/index.ts:49`（重导出）、`app/tests/tasks/cronWiringTenantScope.test.ts:22,25`。
- **原拟处置**：移动到 `app/src/infrastructure/http/handlers/officeHandlers.ts`，更新上述 3 处引用；不改逻辑。
- **否决结论（2026-12-08，实测）**：尝试移动后 `lint:arch` / `lint:infra` 报 **分层倒挂**：
  `infrastructure (service) → doc (app) × 2`（officeHandlers 静态/相对导入 doc 层）。
  ⇒ 文件**保留在 `modules/doc/api/`**（app 层），移动方案作废；已 `git reset` + 恢复原文件，未产生提交。
- **替代结论**："HTTP 适配应在基础设施层"的直觉在本仓分层约定下不成立 —— `infrastructure` 是 service 层，不能反向依赖 app 的 `modules/*`。

---

## 5. 明确不在本轮范围

| 项 | 原因 |
|---|---|
| `app/src/tools/{bash,PowerShellTool,FileRead/Write/Edit,Grep,Glob,...}` | 不属于六域；核心工具拆包是另一批（`tool-*` 已有一半），需单独评估安全门/沙箱耦合 |
| `app/src/modules/workflow`（11 文件 / 1534 行，`WorkflowEngine.ts:82`） | 通用引擎可独立 `packages/workflow`，但需先定义端口与依赖方向；本轮只登记为**后续候选** |
| 221 个同名导出 | 抽样为类型镜像（如 `AgentConfig` app 投影 vs `tool-agent` 定义），静态门禁已按类型中心规则治理，**不按重复处理** |
| 六域之外的 `ai/`、`tasks/`、`chat/` | 未参与本轮拆包，不做结构调整 |

---

## 6. 分阶段实施（每阶段 1 个提交，可独立 revert）

| 阶段 | 内容 | 风险 | 验收 |
|---|---|---|---|
| P0 | C1（死桩 + 3 处扫描根/描述/注释）、C2（shim + lint 例外）、C4（DESIGN.md 与注释） | 低 | `lint:kernel-api` 分级不变；`typecheck`；`ci` 全绿；`contract:golden` 无退化 |
| P1 | C3 第一步（摘桶导出）→ 观察 → C3 第二步（删实现） | 中 | 全量测试 + 启动冒烟；无消费者告警 |
| P2 | M2a（迁 `pythonPluginConfigMigration`）→ M1（PluginHost 纯移动）→ M2b（适配器端口化后再迁，视情况） | 中高 | `tests/plugins` 全绿；`lint:package-independence` 零新增；不新增基线 |
| P3 | M3（officeHandlers 位置） | —— | ❌ **取消**：实测分层倒挂 `infrastructure(service) → doc(app)`，保留原位 |

**提交信息要求**：删除项写明 CD01–CD06 核查结论（静态/动态/配置/构建变体/运行模式/回滚哈希）；迁移项写明"纯移动、行为逐字不变"。

---

## 7. 验收与门禁

1. `bun run typecheck`、`bun run ci` 全绿；`bun run contract:golden` 六读数不退化；
2. `lint:kernel-api` / `lint:kernel-surface` 无分级漂移（C1 重点）；
3. `lint:package-independence` 违规数**不增**（不得新增基线）；
4. 工具/模块数量对拍：`STATUS.md`、`SUPPORT-LEVELS.md` 与 `ModuleDefinitions` 一致；
5. `git status` 干净；每阶段可单独 `git revert`。

---

## 8. 决策（已裁定，2026-12-08）

1. **C3**：✅ 两步删除 —— 先摘桶导出并验证，再删实现（`ed9fb81ed` → `c831ddb5d`）。
2. **C4 DESIGN.md**：✅ 重写为对齐现状的 README（`packages/office/README.md`）。
3. **M1**：✅ 执行 `PluginSystem` → `packages/plugins/host/PluginHost` 下沉（`560edd61f`）。
4. **M3**：✅ 用户批准执行，但**实测被分层门禁否决**（`infrastructure(service) → doc(app)` 倒挂）⇒ 取消，保留 `modules/doc/api/officeHandlers.ts`。

---

## 9. 附录：复现审计的命令口径

```powershell
# 精确重复（应为 0 组）
app/src + packages/*/src 的 .ts/.tsx（>500B）SHA-256 分组

# 六域实现类残留（应为 0）
Grep "class (MCPConnectionManager|MCPToolBridge|MCPServerManager|MCPMarketplace|MCPToolRegistry|MCPAuth|SkillRegistry|SkillLoader|SkillManager|PluginLifecycleManager|PluginHostSupervisor|PluginMarketplace)" app/src

# shim / 旧路径消费者
Grep "@modules/plugins/PluginLoader|@pyapp/office|managers/PluginLoader" （排除 node_modules）

# 死桩引用面
Grep "app/packages" scripts app --glob '!**/node_modules/**'
```

---

## 10. 实施记录（2026-12-08）

| 阶段 | 提交 | 内容 | 验证 |
|---|---|---|---|
| P0 | `8dc4d0245` | 删除 `app/packages/office` 死桩 + `app/src/plugins/PluginLoader.ts` shim；3 处扫描根（kernel-api / kernel-purity / codemod）与 `modules-to-layers`、eslint 注释同步；`packages/office/DESIGN.md` → `README.md`；MediaModule 注释 16→15 | `lint:arch` / `lint:package-independence` / `lint:kernel` / `lint:kernel-api` 全绿（ABI 644 符号分级不变） |
| P1-1 | `ed9fb81ed` | agent 桶移除 `PluginLoader` 导出（先摘入口） | `typecheck` 通过 |
| P1-2 | `c831ddb5d` | 删除 `app/src/agent/managers/PluginLoader.ts`（435 行，零消费者） | `typecheck` 通过 |
| P2a | `3a104b83c` | `pythonPluginConfigMigration` → `packages/plugins/core/`（纯逻辑） | `pythonPluginConfig.test.ts` 5 pass；证据台账 T25-08-P2-* 路径同步 |
| P2b | `560edd61f` | `PluginSystem`（1400 行）→ `packages/plugins/host/PluginHost.ts`；新增 `pluginHostPorts`（bundled / skillsFallback / python）；app 只留装配与单例 | `typecheck` 通过；`tests/plugins` 137 pass / 0 fail |
| P3 | —— | **取消**：移动 `officeHandlers` 至 infrastructure 触发分层倒挂（`service → app` ×2），已撤回 | 保留 `modules/doc/api/officeHandlers.ts` |

**P3 取消的技术依据**：`infrastructure` 在本仓属 **service 层**（见 `modules-to-layers.json`），`modules/doc` 属 **app 层**；HTTP handler 若移入 infrastructure 即形成 `service → app` 反向依赖，`lint:arch` / `lint:infra` 直接拒绝。原"与其它 handler 同层"的判断只看了目录名，未核层归属 —— 已在 §4 M3 记录。

**后续候选（未排期）**：
- `PythonPluginAdapter` 端口化（工具注册走 `pluginToolRuntimePort`、`JsonRpcBridge/WorkerGuard` 下沉或注入）后再迁 `packages/plugins`；
- `app/src/modules/workflow` → `packages/workflow`（需先定义端口与依赖方向）。
