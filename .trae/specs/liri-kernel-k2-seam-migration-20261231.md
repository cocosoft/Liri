# Liri Kernel K2：Seam 收敛与迁移方案

> **日期**：2026-12-31
> **前置**：`.trae/specs/mcp-split-completion-dsh-compat-20261231.md`（C4/K0/K1）
> **状态**：📝 方案落盘，未实施代码迁移

## 目标

在 K0 `ServiceContext`（effects/inject/dispatch）与 K1 `ScopedRegistry`/`EventLog` 原语之上，
定义 Liri 自有 capability seam，逐步把 app 层的 tools/session/llm/agent 关键契约收敛为
“Service Definition + Provider + Consumer”，为后续插件组合与 DSH 兼容提供稳定面。

非目标：
- 不做一次性 Cordis 全量替换；
- 不把 I/O、DB、模型凭据下沉到 kernel；
- 不改现有工具审批/沙箱/权限链语义，只换契约承载方式。

## 现有能力盘点

| 领域 | 现有实现位置 | 现状 |
|---|---|---|
| 工具注册/执行 | `packages/tool`、`app/src/tools`、`ToolManagerUtils` | 注册表/策略/审批/能力包已存在，但与 kernel 无 seam 契约 |
| 会话 | `app/src/chat/sessions`、`packages/service` 会话桥、SQLite/文件存储 | 事件/历史在 app/持久化层，无统一 append-only 内核日志与 projection 契约 |
| 模型 | `app/src/ai`、Provider/路由/DB | 模型路由与凭据在 app；无 `ctx.llm` 适配器 seam |
| Agent | `app/src/query`、`packages/agent`、`packages/query` | Agent loop 在 app 层；无统一 `Agent` 生命周期 seam |
| 事件 | `packages/kernel/src/core/events/EventBus.ts` | 已有 publish/publishAndWait/waterfall；非 durable |
| 插件 | `packages/plugins`、`packages/plugin-sdk` | `plugin.yaml`/`package.json#pyapp`、子进程宿主、市场；与 kernel K0 形态不同 |
| 能力包 | `app/src/tools/packs/CapabilityPackRegistry.ts` | 工具面三态持久化/loader；可作为第一步 seam 消费者 |

## 目标 seam 定义（kernel 只放契约）

1. **`tools` seam**
   - 定义：`ToolDefinition` 注册（含 schema/risk/readOnly/effects）、`ToolExecution`、`ToolRegistry` 最小接口；
   - Provider：现有 `packages/tool`/`ToolManager` 适配为 provider；
   - Consumer：agent loop / 能力包 / MCP bridge。
2. **`llm` seam**
   - 定义：`LlmRequest`/`LlmStreamEvent`/`LlmAdapter` 最小接口；
   - Provider：现有 `app/src/ai` 路由/Provider 适配；
   - Consumer：agent loop / compaction / evals。
3. **`agent` seam**
   - 定义：`AgentHandle`、`AgentLifecycleEvent`、create/resume/fork 端口；
   - Provider：现有 query/agent loop 适配；
   - Consumer：subagent / cron / tasks。
4. **`session` seam**
   - 定义：`SessionEvent` append/read 接口 + `Projection` 折叠接口；
   - Provider：现有会话存储（SQLite/文件）适配；
   - Consumer：chat / UI projection / telemetry / fork。
5. **`plugins` seam / 组合**
   - 以 K0 `ServiceContext.mount()` + K1 `ScopedRegistry` 承载插件声明式依赖与可逆注册；
   - 长期决定是否引入 Cordis 兼容层（K3）。

## 分阶段任务

### K2-0：契约壳与适配器（低风险）
- [x] 在 kernel 定义上述 seam 的最小类型（`seamContracts.ts`：ToolSeam/LlmSeam/AgentSeam/SessionSeam + capability keys），不引入 I/O；
- [~] 为现有 tools/session/llm/agent 各写一个 provider 适配器，保持旧 API 转调新契约（tools 已完成 `app/src/tools/adapters/toolSeamAdapter.ts`；session 已有参考 provider `InMemorySessionSeam`；session 真实存储/llm/agent 适配器待继续）；
- [ ] 用 K1 `ScopedRegistry` 管理 provider 注册/覆盖；不改变调用方行为。

### K2-1：Session Log / Projection（P0）
- [ ] 将会话历史写入收敛到 append-only `EventLog` 语义（持久化仍由现有 store 承担）；
- [ ] 定义 `Projection` 注册/折叠接口（供 UI、fork、telemetry、resume 复用）；
- [ ] 为“模型可见 = 已记录”增加一致性测试（请求可由日志重建）。

### K2-2：Tools / Plugins（P1）
- [ ] 插件/能力包通过 K0 `mount` + `effect` 注册工具，卸载自动回滚；
- [ ] 权限/审批/沙箱继续由 app 层策略链裁决，seam 只承载定义与执行请求；
- [ ] 工具执行事件接入 kernel dispatch/事件日志。

### K2-3：LLM / Agent（P2）
- [ ] 模型路由 Provider 实现 `LlmAdapter` seam；
- [ ] Agent factory/lifecycle 实现 `Agent` seam；
- [ ] subagent/evals 只依赖 seam，不直接依赖 app 内部实现。

### K3 决策点
- 完成 K2-0/K2-1 后评估：直接 vendoring Cordis vs 维持 Liri K0/K1 兼容子集；
- 需评估许可、依赖体积、HMR/loader 复用收益、现有插件体系迁移成本。

## 验收

- K2-0：旧调用方零行为变化；新增 seam 契约单测与适配器测试通过；
- K2-1：日志回放/投影一致性测试通过；resume/fork 结果与旧路径一致；
- K2-2：插件/能力包卸载后注册项/监听器零残留；
- K2-3：现有 agent/evals 回归通过；
- 全程 `bun run typecheck:baseline`、kernel 单测、架构 lint 通过。


