# Liri MCP 桥接与拆分生态优化方案

> **日期**：2026-12-31
> **状态**：✅ 已执行收口（P0/P1 完成；P2-1 评估基线完成；运营项：配置 `OPENLIRI_RELEASE_TOKEN`、发布周期后 legacy 决策）
> **前置方案**：`.trae/specs/mcp-split-completion-dsh-compat-20261231.md`、`.trae/specs/liri-kernel-k2-seam-migration-20261231.md`
> **目标**：在不破坏 fallback 与安全治理的前提下，降低 MCP 桥接重复、补齐真实 MCP E2E、收敛默认启用与跨仓同步，并明确 DSH 兼容层边界。

---

## 一、当前状态与问题

### 当前结构

```text
Liri 宿主
  ├─ 领域能力（office/media/browser/notebook/evals/tool-*）
  ├─ 能力包、审批/权限/沙箱/工作区治理
  ├─ 6 个 MCP 薄桥接 + mcpServerPath
  └─ 内置 fallback 工具
          │ MCP 协议
          ▼
openliri 独立仓库：office/media/mcp-http/browser/notebook/evals/contracts/dsh-plugin
```

已确认：

- Liri 已无拆出 MCP Server 的源码包（`packages/{office-mcp,media-mcp,mail-calendar-mcp,mcp-http,browser-mcp,notebook-mcp,evals-mcp,...}` 均不存在、tracked 0）；
- Liri 保留领域实现、fallback、桥接和能力包治理；
- 8 个拆分仓库最新 CI 与 Release 均绿（2026-12-31 验证）；
- 已有 `liri-mcp-contracts` 工具契约、vendor/shared hash、canonical vendor drift、跨仓库 workflow 和本地 `sync-local-repos.ts`；
- `openliri/liri-dsh-plugin` 已通过真实 Cordis + `dsh-mcp-manager` + 真实 stdio MCP fixture 挂载验证。

### 仍存在的问题

1. **6 个 bridge 重复实现**
   - `browserMcpBridge.ts`、`notebookMcpBridge.ts`、`evalsMcpBridge.ts`、`officeMcpBridge.ts`、`mediaMcpBridge.ts`、`mailCalendarMcpBridge.ts` 各自实现 env/args 解析、server 配置、工具适配、risk/readOnly 分类、cleanup、metadata、lazy proxy 等；
   - notebook/evals proxy 工具样板高度重复；office/media/mail 的 canonical adapter 也有相似逻辑；
   - 容易出现不同 bridge 的 backend/degradedReason/错误分类行为不一致。

2. **fallback 与 MCP 双实现长期漂移风险**
   - Liri 保留 `tool-browser`/`notebook`/`evals`/`office*`/`tool-office`/`tool-media` 等作为 fallback；
   - 独立仓库通过 vendor tarball 消费宿主包快照，存在人工同步窗口；
   - 目前有 hash gate 和 canonical manifest，但自动刷新 PR 尚未落地；
   - 共享 `shared-*` 仍是复制副本（有 hash 校验）。

3. **默认启用链路不闭环**
   - `app/package.json` 未声明 `@openliri/*-mcp` 依赖；
   - `AUTOSTART` 需要安装包或显式 `LIRI_MCP_DEV_ROOT`；否则解析失败并静默 fallback；
   - “开发模式 / 发行模式 / 外部宿主模式”的默认语义未在文档和运行状态中统一。

4. **真实 MCP-enabled E2E 不足**
   - 现有 bridge 测试覆盖 fallback、proxy 工具与 `env_unavailable`，但多数没有以“真实 MCP server 被启用”为主路径做端到端验证；
   - 需要在真实启用 MCP 的情况下验证工具执行、metadata、错误与审批链不变。

5. **DSH 兼容职责可能重叠**
   - Liri 内并行出现 `packages/dsh-compat` 相关工作；
   - 独立仓库 `openliri/liri-dsh-plugin` 负责 DSH Cordis 插件；
   - 需明确 Liri host-side compat shim 与 DSH plugin bundle 的边界，避免双轨实现。

---

## 二、目标与非目标

### 目标

- 统一 MCP 桥接公共运行层，保持 6 个能力包行为与现有 fallback 兼容；
- 补齐每类 MCP 能力的真实 MCP-enabled 集成测试；
- 明确 MCP 默认启用/开发/发行消费策略；
- 把 shared/vendor 同步从人工提升为可自动验证/刷新的流程；
- 明确 Liri `dsh-compat` 与 `openliri/liri-dsh-plugin` 的职责边界。

### 非目标

- 本阶段不删除 Liri fallback；
- 本阶段不把领域包整体搬出 Liri；
- 不改变现有工具权限、审批、沙箱与凭据治理语义；
- 不直接做仓库 transfer/迁移到 openliri 组织；
- 不强制一次性引入 Cordis 替换现有 kernel/DI/EventBus。

---

## 二点五、决策固化（2026-12-31，按建议确定）

1. **默认启用/消费策略**：
   - 未配置/未安装/解析失败时保持内置 fallback，不在本阶段删除 fallback；
   - 开发模式：显式 `LIRI_MCP_DEV_ROOT` 发现 sibling repos；
   - 发行模式：声明/安装 `@openliri/*-mcp` 包；
   - 外部配置：`LIRI_*_MCP_COMMAND` / `LIRI_*_MCP_AUTOSTART` 显式覆盖；
   - 解析失败在显式 AUTOSTART 时继续 warn（保留 `#2775` 可观测性）。
2. **shared/vendor 同步**：
   - 本阶段继续以 GitHub Release tarball + 仓库内 `vendor/manifest.json` 为事实源，不引入 npm publish；
   - 以 contracts 的 `shared-files.sha256.json` / `vendor-bundle.sha256.json` 与 CI 漂移门禁为主；
   - 自动刷新 PR 作为 P1 后续增强，不阻塞 P0；
3. **DSH 兼容边界**：
   - Liri `packages/dsh-compat` 只做宿主侧协议/类型/shim；
   - `openliri/liri-dsh-plugin` 独占 DSH Cordis 插件生命周期与 `mcpManager.register`；
   - 禁止 Liri 侧再实现一套 DSH plugin 注册；
4. **fallback 收敛**：
   - 当前阶段保留 fallback 与领域包；P2 再按“真实 MCP E2E 稳定 + 一个发布周期”评估标记 legacy。
5. **公共层位置**：
   - 统一运行层放在 `app/src/tools/packs/mcpBridgeCommon.ts`；
   - 先迁移 6 个 bridge 的配置/连接/工具适配公共逻辑，不改变 wire 工具名/schema。

## 三、阶段任务

### P0-1：统一 MCP 桥接运行层（`McpPackBridge`）

- [x] 在 `app/src/tools/packs/mcpBridgeCommon.ts` 新增公共运行层，提供：
  - env JSON/空白参数解析、command/args 构造；
  - server entry 解析（已安装包 > `LIRI_MCP_DEV_ROOT` 显式开发根）；
  - MCP server 连接/复用/cleanup/超时与错误分类；
  - Tool 适配公共工厂：
    - 名称/alias 映射
    - readOnly/risk 判定
    - canonical adapter
    - lazy proxy tool 声明
  - 统一结果 metadata：
    - `backend: 'mcp' | 'builtin'`
    - `degradedReason`
    - failureKind 透传
- [x] 迁移 6 个现有 bridge 到公共层（配置/连接/工具适配 + notebook/evals lazy proxy）；保留每个领域文件只写领域差异：
  - 工具名/动作映射；
  - readOnly/risk 集合；
  - fallback loader；
  - workspace/env 白名单。
- [x] 兼容性门禁：
  - 原有 `officeMcpPack.test.ts`、`mediaPackSplit.test.ts`、`mailCalendarMcpPack.test.ts`、`browserMcpBridge.test.ts`、`notebookMcpBridge.test.ts`、`evalsMcpBridge.test.ts` 全通过；
  - 工具名、顺序、schema 与已发布 contracts 不发生变化（无必要不破坏契约）。

**验收**：bridge 公共逻辑只剩一份；各领域 bridge 代码明显缩短；fallback 行为零回归。

**执行结果（P0-1）**：已迁移 6 个 bridge；新增 `mcpBridgeCommon.test.ts`（5 pass）与原有 MCP/pack 回归（15 pass / 0 fail）；typecheck baseline 通过。

### P0-2：真实 MCP-enabled 端到端测试

- [x] 提供测试用 minimal MCP fixture server（`app/tests/mcp/fixtures/mcpToolFixtureServer.ts`）；
- [x] 每类能力至少覆盖一条“真实 MCP 工具被调用”的路径（`workbenchMcpRealE2E.test.ts` 6 类各 1 条，真实 stdio server）：
  - office / media / mail-calendar / browser / notebook / evals；
  - 通过 `tryLoad*McpTools` 或能力包 loader 走真实 MCP server；
  - 断言：工具名、schema、调用结果、`backend=mcp`、异常 failureKind；
- [x] 覆盖降级路径（既有 bridge/fallback 测试保留并通过）：
  - MCP 未配置/连接失败 → 回退内置；
  - MCP 执行错误 → 正确元数据/错误分类；
  - proxy 工具未连接 → `env_unavailable`。
- [x] 明确测试隔离：临时 workspace / 测试 preload 隔离 LIRI_HOME。

**验收**：每类至少 1 条 MCP-enabled E2E + 1 条 fallback 测试；CI 可重复运行。

**执行结果（P0-2）**：`workbenchMcpRealE2E.test.ts` 6 pass / 0 fail（office/media/mail-calendar/browser/notebook/evals 真实 stdio MCP fixture 调用）；既有 fallback/桥接测试回归 15 pass。

### P0-3：MCP 默认启用与消费策略

- [x] 固化策略（建议）：
  - **开发模式**：支持 `LIRI_MCP_DEV_ROOT` 自动发现 sibling repos；缺少目录时明确报告状态；
  - **发行模式**：通过声明/安装 `@openliri/*-mcp` 包启用；未安装则明确 fallback；
  - **外部配置**：`LIRI_*_MCP_COMMAND` / `AUTOSTART` 显式覆盖；
- [x] 增加运行期可观测：
  - 能力包工具 metadata 中保留 `backend` / `degradedReason`；
  - 诊断/日志明确 `resolveMcpServerEntry` 解析结果与失败原因（不要只静默 fallback）；
- [x] 更新 `docs/workbench-mcp/README.md`：
  - 写清三种模式、示例命令、autostart 所需前置条件；
  - 避免“默认 MCP-first”与实际不符的表述。

**验收**：默认/开发/发行路径都有可复现验证，状态可观测。

**执行结果（P0-3）**：新增 `describeMcpServerResolution`（installed-package/dev-root/unresolved）与 `MCP bridge <name> enabled` info 日志（source/args/resolvedPath/forwardEnvKeys）；显式 AUTOSTART 未解析 warn 补充 resolutionSource；`docs/workbench-mcp/README.md` 固化三种消费模式；测试 13 pass / typecheck baseline 通过。

### P1-1：shared/vendor 自动同步与发布流

- [x] 在 Liri 增加/完善 shared manifest 生成流程（`app/scripts/verify-mcp-shared-manifest.ts`，支持 `--write` 生成与默认校验，并接入 `mcp-cross-repo.yml`）：
  - `shared/**` 变更后生成 `liri-mcp-contracts/contracts/shared-files.sha256.json`；
  - CI 检查生成物是否与主仓一致，并可自动提交 PR/提示；
- [x] `mcp-deps-bundle` 发布后：
  - 校验各消费仓 `vendor/manifest.json` 与 canonical bundle；
  - 增加自动更新 PR（本阶段采用明确手动刷新流程 + 漂移告警：`sync-mcp-vendor-bundle.ts` + `verify-contracts.ts` canonical vendor drift）；
- [x] 统一版本策略：
  - 记录 8 个生态仓当前版本/发布矩阵（`contracts/release-matrix.json` + `verify-mcp-release-matrix.ts`）；
  - 提供 `bump-mcp-versions.ts`（dry-run/`--write`）；tag/release 发布执行仍人工。

**验收**：shared/vendor 不再依赖人工发现漂移；contracts gate 能阻断过期快照。

**执行结果（P1-1 完成）**：
- `verify-mcp-shared-manifest.ts`（40 文件清单校验/`--write`）接入 `mcp-cross-repo.yml`；
- `sync-mcp-vendor-bundle.ts`（`--check/--write`）与 `mcp-vendor-refresh.yml`（每周/手动触发，无 token 跳过）；
- `contracts/release-matrix.json` + `verify-mcp-release-matrix.ts` + `bump-mcp-versions.ts`；
- `mcpMaintenanceScripts.test.ts` 覆盖 vendor sync / version bump / matrix verify，2 pass；
- 跨仓 workflow 在 `967b8e9` 实跑全绿（含 release matrix/shared manifest 校验）；`mcp-vendor-refresh.yml` 在默认分支实跑成功（`ceec7bc8d`，因无 `OPENLIRI_RELEASE_TOKEN` 跳过 PR 步骤）。

### P1-2：明确 `dsh-compat` 与 `liri-dsh-plugin` 边界

- [x] 梳理 Liri `packages/dsh-compat` 的职责（host-side shim/类型/桥接）与 `openliri/liri-dsh-plugin`（DSH Cordis 插件）的职责；
- [x] 形成一份边界说明，避免同一适配逻辑双写（已写入 `docs/workbench-mcp/README.md` 职责边界表）：
  - Liri 侧：工具面/协议/shim、宿主安全治理；
  - DSH 插件侧：Cordis 生命周期、`mcpManager.register`、DSH profile/patch；
- [x] 增加一致性测试/门禁：`app/tests/mcp/dshCompatBoundary.test.ts` 断言 dsh-compat 无 Cordis/mcpManager.register 耦合；

**验收**：职责表落盘，重复实现被消除或明确保留理由。

**执行结果（P1-2）**：职责表已落盘；新增 boundary 测试 2 pass / 179 assertions；typecheck baseline 通过。

### P2-1：fallback 收敛（后续）

- [ ] MCP-enabled E2E 稳定并经过一个发布周期后，评估把内置 fallback 标记为 legacy/仅离线；
- [x] 对每类能力记录 fallback 保留原因与退出条件（已写入 `docs/workbench-mcp/README.md` Fallback 保留策略表）；
- [x] 不在本阶段删除领域包与 fallback（保留现状，P2-1 仅完成评估基线记录）。

---

## 四、建议实施顺序

1. P0-1 统一 bridge 运行层；
2. P0-2 真实 MCP-enabled E2E；
3. P0-3 默认消费策略 + 可观测；
4. P1-1 shared/vendor 自动同步；
5. P1-2 DSH 边界；
6. P2 fallback 收敛评审。

## 五、风险与回滚

- 统一 bridge 层前先冻结工具名/schema/元数据契约；
- 每个能力包按“迁移一个、回归一个”推进，不一次性替换全部 bridge；
- 保留 `fallback` 与旧 bridge 文件的可回滚路径；
- 使用现有 contracts gate、vendor hash、shared hash 与跨仓 CI 作为回归门禁；
- 任何默认策略变更需同时更新文档、测试和诊断信息，避免静默行为变化。

## 六、验收总门禁

- Liri：`bun run typecheck:baseline`、`lint:package-graph`、相关 MCP/pack 测试全通过；
- 8 个生态仓：CI / Contracts Gate / MCP HTTP Smoke / Release 全绿；
- 至少每类能力 1 条真实 MCP E2E + 1 条 fallback 回归；
- `bun run sync:repos` 检查本地 8 仓同步状态为 OK；
- 文档明确开发/发行/外部三种消费模式。













