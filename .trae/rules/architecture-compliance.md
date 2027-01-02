---
description: 架构合规规则（AI 可执行版）。适用于代码审查、PR 检查、架构治理。包含基础设施复用规则、数据模型统一规则、模块边界控制、文件组织规则。每条规则有固定 ID 用于 CI 检查和 AI 引用。
---

# 架构合规规则 / Architecture Compliance Rules

> 规则格式：`[R-ID] [强制级别] 描述`。强制级别：MUST（PR 不通过）/ SHOULD（需说明理由）/ MAY（建议）。
>
> 配套检查脚本：`scripts/lint-architecture.ts`（`bun run lint:arch`）

---

## R01 基础设施复用（MUST）

### R01-001 [MUST] 事件总线唯一性

整个项目只能有一个事件总线实现：`core/events/EventBus.ts` 的 `EventBusImpl`。

**禁止**：
- `extends EventEmitter` 作为事件总线
- 自建 `Map<string, Set<Handler>>` 的事件分发
- `core/extensibility/index.ts` 中的 EventBus 封装（改用核心版）

**例外**：`VoiceEventBus` 可保留自己的状态管理，但事件分发必须委托给 `EventBusImpl`。

**AI 检查要点**：
- 搜索 `extends EventEmitter` → 审查是否是合法的事件源（如 HTTP Server）
- 搜索 `new Map<string, Set<` + handler 模式 → 可能是自建事件总线

### R01-002 [MUST] 错误类继承 AppError

所有自定义错误类必须继承 `error/types.ts` 的 `AppError`。

**禁止**：
- `class XxxError extends Error`（直接继承 Error）
- 定义与 `error/types.ts` 同名的错误类

**标准错误类列表**（禁止重复定义）：
```
AppError, NetworkError, PermissionError, ValidationError,
ConfigParseError, ShellError, PluginError, ToolError,
SecurityError, DatabaseError, AbortError,
ModuleError, FallbackTriggeredError, SafeTelemetryError,
MalformedCommandError, LightweightNetworkError, LightweightFileError,
LightweightAPIError, LightweightConfigError
```

**AI 检查要点**：
- 搜索 `class XxxError extends Error` → 必须继承 `AppError`
- 搜索 `export class XxxError` → 检查是否与标准错误类同名

### R01-003 [MUST] 重试逻辑统一使用 withRetry

所有重试逻辑必须使用 `utils/withRetry.ts` 的 `withRetry()`。

**禁止**：
- 在模块内部自建 `for/while` 重试循环
- 定义独立的 `shouldRetry()` 或 `calculateDelay()` 函数

**AI 检查要点**：
- 搜索 `for.*retry` 或 `while.*retry` → 可能是手写重试循环
- 搜索 `function.*[Rr]etry` → 需要审查

**例外**：详见本文末"已知例外"表中 R01-003 条目。

### R01-004 [MUST] 缓存统一使用标准实现

所有需要缓存能力的模块必须使用 `utils/cache.ts` 的 `TTLCache` / `LRUCache` / `MemoryCache` 等标准实现。

**禁止**：
- `private cache = new Map<string, ...>()` 做业务缓存（含自建 TTL/过期逻辑）
- 自建 LRU 或 TTL 逻辑

**例外**：纯注册表/状态存储（如 `Map<string, Plugin>` 的插件注册表）不在此限。

**AI 检查要点**：
- 搜索 `private cache: Map<` → 检查是否存在 TTL/过期手动管理
- 搜索 `interface.*CacheEntry` / `type.*CacheEntry` 配合 `setTimeout` 或 `Date.now()` → 手写 TTL

### R01-005 [SHOULD] 健康检查统一注册

所有健康检查逻辑应统一到 `monitoring/health/HealthChecker.ts` 注册。

### R01-006 [SHOULD] 配置统一访问

配置读取应统一通过 `config/ConfigManager.ts` 或 `UnifiedConfigManager.ts`，而非直接读环境变量（通道配置除外）。

### R01-007 [MUST] 路径解析一致性

所有路径解析必须通过 `@openliri/infra/environment` 中的标准函数获取，**禁止**在业务代码中硬编码路径或自行拼接。

**禁止**：
- 使用 `join(os.homedir(), '.pyapp', ...)` 直接构造路径（应使用 `resolvePyappHome()` 或 `LIRI_HOME` 环境变量）
- 在非 `paths.ts` 文件中导入 `resolveSoulDir`（它指向 `data/soul/` 第二层，SOUL.md 应使用 `resolveSoulPath()`，USER.md 应使用 `resolveUserProfilePath()`）
- 硬编码 `~/.pyapp/` 路径前缀在错误消息或日志中（应使用运行时实际路径）
- 在 `pyapp.ts` 启动引导代码中硬编码 `os.homedir()/.pyapp/`（应优先读取 `LIRI_HOME`）

**强制范围**：
- 用户级配置（第三层）：`SOUL.md` → `resolveSoulPath()`（`{LIRI_HOME}/SOUL.md`）
- 用户级配置（第三层）：`USER.md` → `resolveUserProfilePath()`（`{LIRI_HOME}/USER.md`）
- 所有层级均通过 `resolvePyappHome()` 解析，其优先级为：`setUserDataDirOverride()` > `LIRI_HOME` 环境变量 > `~/.pyapp/`

**运行时防御**：
- `validatePathConsistency()` 在应用启动时自动检查路径一致性
- 如果 `resolvePyappHome()` 返回值与 `LIRI_HOME` 不一致，会打印 warning 日志
- 如果 `SOUL_PATH`/`USER_PROFILE_PATH` 不在 `LIRI_HOME` 根目录，会打印 warning 日志

**ESLint 检查**：
- `no-restricted-imports`: 禁止导入 `resolveSoulDir`
- `no-restricted-syntax`: 禁止硬编码 `~/.pyapp` 字面量

**AI 检查要点**：
- 搜索 `os\.homedir\(\)` 配合 `.pyapp` → 必须在 `paths.ts` 或 `pyapp.ts` 中，其他文件为违规
- 搜索 `~/.pyapp` → 必须在 `paths.ts` 或 `pyapp.ts` 中，其他文件为违规
- 搜索 `resolveSoulDir` 在非 `paths.ts` 文件中 → 违规

### R01-008 [MUST] 通道事件总线独立分层

通道事件总线 `ChannelEventBus`（`channels/events/ChannelEventBus.ts`）是独立的 `EventBusImpl` 实例，与 `globalEventBus` 通过桥接层选择性转发，不违反 R01-001。

**规则**：
- `ChannelEventBus` 必须使用 `EventBusImpl` 实现（不得自建 EventEmitter 或 Map 分发）
- 高频事件（`heartbeat`、`streaming_token`）**禁止**通过桥接层向上转发到 `globalEventBus`
- 通道模块**禁止**直接依赖 `globalEventBus`，应通过桥接层（`channels/events/bridge.ts`）通信

**AI 检查要点**：
- 搜索 `channels/.*globalEventBus` → 通道模块直接引用 globalEventBus 为违规
- 搜索 `globalEventBus.*channel:heartbeat` 或 `globalEventBus.*channel:streaming` → 高频事件桥接违规

---

## R02 数据模型统一（MUST）

### R02-001 [MUST] Message 模型唯一标准

所有消息传递必须使用 `session/types/message.ts` 的 `Message` 接口。

**禁止**：
- 在 `core/types.ts` 中定义不同的 Message 接口
- 在不同模块中定义类似 `Message` 的接口（通道层 `MessageContext` 除外，它是传输层包装）

### R02-002 [MUST] 禁止同名类型冲突

严禁在项目不同位置定义同名但结构不同的类型。

**AI 检查要点**：
- 扫描所有 `export interface Xxx` 和 `export type Xxx =`
- 对同名类型做结构比较 → 如果结构不同，报告为违规

### R02-003 [MUST] Session 模型统一

会话 ID 统一使用 `acp/types.ts` 的 `SessionId`（branded type）。

---

## R03 模块边界控制（MUST）

### R03-001 [MUST] 禁止自建基础设施

任何模块如果要自建"基础设施类"功能，必须在 PR 中说明理由，且获得架构 review 批准。

**基础设施类清单**（触发审查的关键词）：
```
EventBus / EventEmitter 作为事件总线
Cache / LRU / TTL 管理
Retry / 重试 / 退避
任何 extends Error 的类
Config / 配置管理
Health / 健康检查
```

### R03-002 [MUST] 模块出口单一

每个模块应只有一个 `index.ts` 作为出口，**不鼓励**从子目录直接 import。

- **规范子入口白名单**（`canonicalEntryKeys` 与 `types` 段）不计违规；测试文件统一排除（`TEST_FILE_EXCLUSIONS`）。
- **门禁强度（T-③01，2026-10-03 用户裁定）**：`severity` 由 `warning` **提升为 `error`** ⇒ 违规即 `exit 1`，**阻断 pre-commit 与 CI**（与 R00-001 分层同级）。提升时实测本规则违规 **0**（783 处落白名单，非违规）⇒ 零回归；目的为**防未来回流**（新增子目录直连即提交被拒）。

### R03-003 [MUST] 通道注册唯一入口

所有通道必须通过 `channels/registry/ChannelRegistry.ts` 的 `register()` 方法注册，由 `ChannelBootstrapper.bootstrap()` 统一启动。

**禁止**：
- 绕过 `ChannelRegistry` 直接调用 `ChannelManager.registerChannel()`
- 在 `ChannelRegistry` 外部自行实例化通道并加入注册表
- 新模块引入对 `core/gateway/` 的依赖（应使用 `channels/`）

**AI 检查要点**：
- 搜索 `new ChannelManager` 或 `channelManager.registerChannel(` → 新代码应使用 ChannelRegistry
- 搜索 `import.*from.*core/gateway` 在 `channels/` 目录外的文件 → 审查是否应迁移

### R03-004 [MUST] 消息路由管线统一

所有入站消息必须通过 `channels/routing/messageRouter.ts` 的 `routeChannelMessage()` 统一处理，包含帧验证、去重、会话写入、CoreAPI 调用。

**禁止**：
- 绕过 `routeChannelMessage()` 直接调用 `CoreAPI.chat()`
- 在通道适配器中实现独立的帧验证逻辑
- 自建消息去重逻辑（Set/Map 临时去重实现）

**AI 检查要点**：
- 搜索 `CoreAPI.chat(` 在 `channels/` 目录外的调用 → 可能绕过路由管线
- 搜索 `new Set.*messageId` 或 `Map.*messageId` 配合 `Date.now()` → 可能是自建去重

### R03-005 [MUST] 通道代码修改前置检查

所有通道代码（`channels/` 下各平台实现）修改前，必须完成以下前置检查，确保修改基于完整现状认知。

**前置检查清单**：

1. **DB 状态检查**：查询 `channel_configs` 表中目标通道的 `enabled`、`options` 字段，确认持久化凭据是否存在
2. **日志状态检查**：读取 `logs/debug_err.txt` 中目标通道最近 50 条日志，确认当前运行时状态（连接/鉴权/重连/报错）
3. **环境变量检查**：确认 `process.env` 中对应通道的凭据变量是否设置
4. **凭据链路审查**：追踪从 DB → `ChannelSecretStore.get()` → `plugin.lifecycle.connect(credentials)` 的完整凭据流，确认每个环节的数据形态
5. **启动流程审查**：确认 `main.ts` 启动时序中 `initPersistence()` → `setupChannelsFromConfig()` → `lazyConnectChannels()` 各环节是否正确

**禁止**：
- 未完成前置检查直接修改通道代码
- 仅凭静态代码分析做出修改决策，不验证 DB/日志/环境状态
- 一次修改后不验证就进入下一个修改

**AI 检查要点**：
- 搜索 PR/commit 中涉及 `channels/` 的修改 → 检查是否有对应的 DB/日志/环境状态记录
- 通道修改的 PR 必须有对应测试用例（单元测试或集成测试）

### R03-006 [MUST] 通道代码修改后验证

所有通道代码修改后，必须验证以下内容：

1. **编译验证**：`bun run typecheck` 通过
2. **凭据完整性验证**：确认 DB 中持久化的凭据不会被修改覆盖或意外清空
3. **启动流程验证**：确认修改不影响 `main.ts` → `setupChannelsFromConfig()` → `lazyConnectChannels()` 的启动时序
4. **重连循环验证**：确认重连逻辑不会陷入无限循环，不会因网关 API 限流而永久失败
5. **回归验证**：确认修改不破坏其他通道的启动和连接流程

### R03-007 [MUST] 通道文件拆分规范

超过 500 行的通道实现文件必须拆分。拆分方案须遵循以下原则：

1. **按职责拆分**：将连接管理（WebSocket/Token）、消息处理、重连逻辑、工具调用拆分为独立文件
2. **子目录结构**：`channels/{platform}/` 下按职责建子目录或文件
3. **保留公共入口**：主文件作为公共 API 入口，通过 `export * from './submodule'` 重新导出
4. **不改变接口**：拆分前后，`onConnect()`、`onDisconnect()`、`createInboundAdapter()` 等生命周期方法签名不变

**当前违规通道文件**（需拆分）：
- `channels/qq/QQChannel.ts`（1705 行）
- `channels/wechat/WechatChannel.ts`（待确认行数）

**AI 检查要点**：
- 扫描 `channels/*/` 下文件行数 → 超过 500 行的标记为待拆分

---

## R04 文件组织（MUST）

### R04-001 [MUST] 文件行数限制

单个文件不应超过 2000 行（默认值）。超过时应拆分为子目录下的多个文件。超过限制且未在例外表中登记的，CI 阻断合入。

**限制可调**：默认上限 2000 行（2026-10-05 由 1000 上调），可用环境变量 `ARCH_MAX_LINES` 覆盖（如大型基础设施文件无需改代码即可放宽）。超限文件可通过 `layer-exceptions.json` 的 `fileSizeExceptions` / `bulkExceptions(R04-001)` 登记豁免。

### R04-002 [SHOULD] 单类原则

一个文件只导出一个主要类或一组紧密相关的类型。

### R04-003 [SHOULD] 禁止巨型单体

禁止将多个独立子系统合并在一个文件中。当前违规文件：
- `core/extensibility/index.ts`（1494 行，含 PluginLoader + ModuleManager + ConfigManager + EventBus）
- `core/DIContainer.ts`（含 DIContainer + ModuleRegistry 等多个类）
- `acp/server.ts`（服务端 + 客户端 + 网关混合）
- `channels/qq/QQChannel.ts`（1705 行，含 WebSocket 连接、Token 管理、重连逻辑、消息分发、工具调用）

---

## R05 导入规范与代码卫生（SHOULD）

> **本系列口径（2026-10-14 补）**：`R05-*` 由 `scripts/lint-architecture.ts` 承载，既含**导入/访问**规范（R05-005 / R05-011 / R05-012），也含**代码卫生与一致性**检查（R05-003 / R05-004 / R05-007 / R05-008 / R05-013）。此前 R05-003/004/007/008/013 五个编号**只有门禁实现、无规范条目**（`lint:failmsg-refs` 报为「规范悬空」）⇒ 本节即为补录。

### R05-005 [SHOULD] 禁止不必要的 Barrel 文件

Barrel 文件（仅做 re-export 的 `index.ts`）不利于 tree-shaking，且引入循环依赖风险。

**判定标准**：文件只包含 `export ... from ...` 和 `export * from ...` 语句（允许注释和空行），无其他有效代码。

**允许（模块公共 API 边界）**：
- 各模块根目录下或子模块入口的 `index.ts`，作为模块的公共 API 面
- 示例：`src/state/index.ts`、`src/tools/TaskTool/index.ts`、`src/commands/backup/index.ts`
- `packages/tool-*` 的**包根 `index.ts`**（各包 `package.json#exports` 的 `"."` 即指向它）与其既有子域入口（`tool-agent/memory`、`tool-code/notebook`、`tool-code/repl`）—— 2026-11-23 补录；白名单以 `lint-architecture.ts` 的 `allowedModuleDirs` 为唯一实现

**禁止**：在非模块边界位置新增 barrel 文件

### R05-011 [SHOULD] Message 模型引用规范

所有模块应引用 `session/types/message.ts` 的 `Message` 接口，禁止自行定义同名的 `Message` 类型。

**允许**：
- `Message*` 命名的子类型（如 `AIMessage`、`WhatsAppMessage`、`UnifiedMessage`）—— 属域级私有类型，不产生命名冲突
- 局部/私有 `Message` 接口（如 UI 组件 Props、工具调用消息）—— 已列入已知例外

**当前违规（需后续代码改造）**：
- `core/types.ts` — core 层自定 Message 接口（R02-001 明确禁止）
- `types/index.ts` — 遗留类型 barrel 自定 Message
- `types/message.ts` — 遗留类型定义自定 Message

### R05-012 [SHOULD] Config/Env 门禁 — 禁止直接访问 process.env

所有环境变量访问应通过 **类型化运行时配置注册表**（`@openliri/infra/config` 的 `getRuntimeConfig`，key 必须先登记 owner/type/default/envVar/secret）或既有 `ConfigManager` 统一管理，禁止在业务代码直接使用 `process.env.X`。

- **硬门禁**：`bun run lint:env-access`（`scripts/lint-env-access.ts`）——直接 `process.env`/`process['env']` 读取按「文件→处数」棘轮冻结于 `.trae/architecture/env-access-baseline.json`（只减不增；`inventory` 为 CFG-0 分类盘点，无未分类；结构性基础设施在 `scripts/envAccessCore.ts` allowlist）；同时拦截 CFG-3 已删除死别名（`PERMISSION_CHECKS` / `BASH_APPROVED_REVALIDATE` / `FEATURE_SANDBOX` 等）重新出现；并冻结既有 `configManager.env('LITERAL_KEY')` 字面量 key（新增未登记 key 必须先登记 `packages/infra/src/config/runtimeConfigRegistry.ts` 的 `RUNTIME_CONFIG_DEFINITIONS[].envVar`）；CI 与 `app/package.json#ci` 均已接线。
- 负向自证：`app/tests/gates/envAccessGate.test.ts`（未报备新增 ⇒ exit 1；基线已登记 ⇒ exit 0）与 `app/tests/config/runtimeConfigRegistry.test.ts`（未登记 key / 非法值 fail-closed、优先级、secret 脱敏）。

**允许**（边界场景，已列入已知例外）：
- 入口点文件（`main.ts`、`pyapp.ts`）—— 启动阶段 ConfigManager 未就绪，需自举（2026-10-02 D-229：原列的 `cli.tsx` 经取证为**死代码**，已删除）
- CLI 命令（`login`、`logout`）—— 认证令牌写入/env 查询
- 系统上下文读取（`context/context.ts`）—— 非配置变量（SHELL、USER 等）
- OpenTelemetry 配置（`instrumentation.ts`）—— 标准 OTEL env 变量约定
- 特性开关 Feature Flag（`AppCore.ts`、`ExtensibilityService.ts`）
- 测试文件（`__tests__`、`.test.ts`）—— 集成测试需直接注入 API key
- **`LIRI_*` 前缀**（前缀级白名单）与单点 `PDCA_RUN_MAX_TOKENS` —— **core 层专属理由**：core **不得** import `ConfigManager`（分层约束 R00-001），而 `configManager.env()` 的实现本身就是 `process.env[name] ?? defaultValue`（`config/ConfigManager.ts:1420`）⇒ core 侧读取该命名空间**无合法替代路径**；且 `LIRI_*` 是项目**自有** env 命名空间（`project_rules` §1.4）。**仅放行该前缀 + 该单点，不放宽到任意前缀/变量**。（2026-09-30，台账 D-71；实现见 `scripts/lint-architecture.ts` 的 `whitelistPrefixes`）

### R05-003 [SHOULD] Console 调用基线（禁止净增裸 console）

`app/src` 内 `console.log` / `warn` / `error` / `info` / `debug` / `trace` 的调用**行数**不得越过基线。

- **唯一实现**：`scripts/lib/consoleCalls.ts`（扫描面 = `app/src` 下 `.ts`/`.tsx`；排除 `node_modules`/`.git`/`dist`/`coverage` 与 `*.test.*`/`*.spec.*`/`__tests__/`/`*.d.ts`；**按行**计数）。
- **唯一真源（阈值）**：`scripts/console-baseline.json` 的 `count` / `threshold` ⇒ 上限 = `ceil(count × (1 + threshold))`。现取 `count 2034` / `threshold 0` ⇒ 上限 **2034**。**基线缺失/非法 ⇒ fail-closed（报 error / 退出 1）**，不得回退硬编码默认值。
- **两个调用点**（**都**引用上述同一实现与真源，不得各写一份）：
  - 门禁：`bun run lint:arch` → 输出行 `[Console 基线 R05-003] 当前 N 行（基线: … 上限: …）`；等级 **warning（不阻断提交）**。
  - CI：`bun run scripts/check-console-baseline.ts`（`.github/workflows/ci.yml` 的 `test` 作业）⇒ 超上限 **退出 1**。
- **口径要求**：新代码的日志应走 `Logger`（见 **R11-001 / R11-002**）；确需裸 console 时应同步说明，而非直接抬高基线（改基线请只改 `count` 并写明依据）。
- ✅ **双源已收敛（2026-10-14）**：此前为**两套实现 + 两个阈值** —— 门禁自带 `log|warn|error|debug`（4 名）· 按**次** · `count 2045 + 10%`（上限 2250），且用 `process.cwd()` 定位基线（从 `app/` 跑会静默回退默认值，`AR-2` 同型）；CI 为**内联 `grep`** · 6 名 · 按**行** · **写死 2034**。现统一为「单实现 + 单真源」，严格度取 CI 原有 **2034**（**零放宽**），门禁侧由 2250 **收紧**到 2034（实测当前 1766 行，余量充足）。守卫：`app/tests/gates/consoleBaselineSingleSource.test.ts`。

### R05-004 [MUST] `src/` 下不得存在 `.js` 源文件

`src/` 目录树内不得残留 `.js` 文件（`.test.js` 除外）—— 源码一律 TypeScript。

- **判定命令**：`bun run lint:arch` → 违规行 `src/ 目录下存在 N 个 .js 文件，应改为 .ts`。等级 **error（`exit 1`，阻断）**。
- **处置**：迁移为 `.ts`（含类型标注）；确属产物/脚本者移出 `src/`。

### R05-007 [MUST] tsconfig / tsconfig.eslint 的类型检查盲区必须收敛

`app/tsconfig.json` 的 `exclude` **不得**把核心模块目录排除在类型检查之外；`tsconfig.eslint.json` 的检查范围必须**不小于** `tsconfig.json`。

- **判定命令**：`bun run lint:arch` → 输出行 `[tsconfig/ESLint] N 个目录存在类型检查盲区`。等级：盲区 ⇒ **error（阻断）**；`tsconfig.eslint.json` 未扩大范围 ⇒ **warning**。
- **候选目录清单（门禁内以数据表声明，用于检测「是否被 exclude」）**：`src/hooks` · `src/chat` · `src/governance` · `src/memory` · `src/plugins` · `src/session` · `src/sandbox` · `src/permission` · `src/mcp` · `src/llm` · `src/subagents` · `src/subagent`。
  ⚠️ **候选 ≠ 当前盲区**：2026-10-14 回仓实测 `app/tsconfig.json` 的 `exclude` 仅含 `node_modules` / `dist` / `packages` / 测试文件（`src/**/__tests__` 等）⇒ 上述 12 个目录**均未被排除**，门禁输出 **`0 个目录存在类型检查盲区`**、且 `tsconfig.eslint.json` 已扩大范围（无 warning）⇒ **当前 0 盲区**。本条为**防回潮**而设：一旦有人往 `exclude` 里加回这些目录，门禁即 **error**。
- **⚠️ 历史教训（本条的由来）**：该检查曾因用 `process.cwd()` 定位 `app/tsconfig.json` 而 `existsSync` 判否后**静默 return** ⇒ **从未真正执行**（从 `app/` 运行时解析到不存在的 `app/app/tsconfig.json`）。根因与纪律见 **AR-2**。

### R05-008 [SHOULD] 禁止功能重叠的重复依赖

`app/package.json` 中**功能重叠**的依赖组不得同时存在。当前登记的组：**Schema 校验** —— `ajv` / `zod` / `@sinclair/typebox`（≥2 个即报，建议统一 Zod）。

- **判定命令**：`bun run lint:arch` → 输出行 `[重复依赖] 发现 N 组功能重叠依赖`。等级 **warning（不阻断提交）**。
- **扩展方式**：在 `lint-architecture.ts#checkDuplicateDependencies` 的 `overlappingGroups` 内声明（数据驱动，勿写成 if 分支）。

### R05-013 [SHOULD] 类型中心（`src/types/`）重复定义检测

`src/types/**` 中的**定义**（`export interface|type|class`）与**任一模块本地定义**同名 ⇒ 报冲突。

- **判定命令**：`bun run lint:arch` → 输出行 `[类型中心] 已收录 N 个公开类型` + 违规 `[类型中心冲突] …`。等级 **warning（不阻断提交）**。
- **⚠️ 再导出不计入**：本规则只扫**定义**、不扫 `export … from` ⇒ **shim / 桶转发是合法手法**（与 D-207 `EffectScope`、D-212 `TiktokenEstimator` 一致）；真正受限的只有「往类型中心塞同名定义」这一件事。
- **往 `types/` 新增/迁移类型前必须核同名**：`grep -E "export (interface|type|class) (新名1|新名2|…)" app/src`；命中同名 ⇒ **不得落 `types/`** —— 改落**非类型中心目录**（如 `utils/`，infra），或按 `knownExceptions` 登记并注明语义差异（**优先前者**，避免例外膨胀）。
- **反面案例（D-222 B14，已回滚，如实）**：`context/types/Context.ts` 下沉 `types/` ⇒ 与 `docs/HelpSystem.ts#Context`、`memory/types/SessionContext.ts`、`security/SecurityAudit.ts#SessionContext` 同名 ⇒ `[类型中心冲突] 3 处（2 名）`；该文件应落 `utils/`（非类型中心）而非 `types/`。

---

## R06 文件收敛与模块治理（AR/GR 合并）

> 来源：`dev_docs/20260809/架构暴胀分析与收敛规范.md` AR01-AR06 / GR01-GR07
> 生效日期：2026-08-09
> 检查覆盖：`lint:arch`（20+ 项，含 R48）+ `lint:infra`（物理包边界 **R1–R47**）+ `ci` 链 **86 条**门禁（以 `lint:gate-parity` 实跑为准）
> （`lint:gate-parity` 实测：CI 覆盖 77 + 登记豁免 1 = 78，2026-12-17 核对）；规则与门禁的对应关系见文末「物理包边界门禁（R9–R28）」。**数值以门禁实跑输出为准**。

### R06-001 [MUST] Handler 注册模式（AR02）

HTTP Handler 必须通过注册机制挂载到路由，禁止在路由表中硬编码 if/else 分支。

```typescript
// ❌ 禁止：路由表中硬编码
if (url === '/v1/sessions') { await handleListSessions(req, res); }

// ✅ 正确：Handler 自行注册
class SessionHandlers implements HttpHandler {
  readonly routes = [
    { method: 'GET', path: '/v1/sessions', handler: 'list' },
    { method: 'POST', path: '/v1/sessions', handler: 'create' },
  ];
}
```

**R06-001-1 [MUST] 禁止 `this['handleXxx']` 字符串索引调用**

字符串索引调用失去类型安全，且 IDE 无法追踪引用。

### R06-002 [MUST] 安全规则策略化（AR03）

每个安全检测规则独立为一个策略类，通过责任链或策略模式组合。禁止所有检测方法塞入单一类。

### R06-003 [MUST] API 子域拆分（AR04）

API 文件按业务子域拆分，每个文件一个子域。禁止按技术层堆积所有 API 到一个文件。

### R06-004 [MUST] 路由注册收敛（AR05）

路由注册统一入口，禁止分散在多处。收敛后：`http/Router.ts` 做路由注册框架，`http/handlers/` 下各领域 Handler 模块独立注册。

### R06-005 [MUST] 文件命名规范（GR02）

| 文件用途 | 命名格式 | 示例 |
|---------|---------|------|
| 主类/服务 | PascalCase | `ChatManager.ts`、`SessionService.ts` |
| 类型定义 | 按领域命名 | `types.ts`、`session.ts` |
| 工具函数 | camelCase | `formatTime.ts`、`hashUtils.ts` |
| 测试文件 | `*.test.ts` | `ChatManager.test.ts` |
| Barrel 入口 | `index.ts` | 仅模块边界使用 |

**禁止的命名**：`utils.ts` 作为通用垃圾桶、`helpers.ts`/`common.ts`/`misc.ts`/`other.ts` 等无意义命名。

### R06-006 [MUST] 文件职责单一（GR03）

**R06-006-1 [MUST] 一个文件只导出一个主要类/服务**

禁止多个不相关的类/服务在同一文件中。

**R06-006-2 [MUST] 禁止薄转发方法（僵尸方法）**

方法体仅一行 `return xxx()` 且无额外逻辑的，标记为可删除。禁止新增此类方法。检测：`lint:arch:zombie`（P1 实现）。

### R06-007 [MUST] 模块目录结构规范（GR04）

**标准模块目录结构**：

```
src/<module>/
├── index.ts              # 模块公共 API 出口
├── types.ts              # 模块类型定义
├── <ModuleName>.ts       # 主类/主服务
├── services/             # 子服务（每个 < 500 行）
├── utils/                # 模块内部工具函数（不对外导出）
├── __tests__/            # 测试文件
└── README.md             # 模块职责说明（可选）
```

**禁止**：`utils/` 作为顶层目录、`types/` 碎片化、`helpers/` 与 `utils/` 并存、空目录。

### R06-008 [MUST] 分层架构（GR07）

> **唯一事实源**：`scripts/modules-to-layers.json`（`layerOrder` / `allowedDependencies` / `modules`）。
> 门禁实现：`scripts/lint-architecture.ts` —— **R00-001**（静态跨层：违规/豁免）；**R00-003**（动态/延迟跨层：`import('…')` 与 `require('…')`，2026-10-04 D-190② 追加 `require` 可见化；**棘轮基线** `.trae/architecture/dynamic-cross-layer-baseline.json`：存量告警，新增/增长/过期按 error 阻断）。
> ⚠️ 本节于 **2026-10-01 按事实源重写**：此前为「表示层/业务层/核心层/工具层」**4 层旧模型**，与事实源**多处冲突**（旧表把 `chat`/`tools` 当"业务层"、把 `utils`/`types` 并列为"工具层"、且**完全没有 `entry`/`ui`/`service` 三层**）。

**层序（6 层，自高到低）**：`entry > ui > app > service > infra > core`

| 层 | 典型模块（**示例**；完整映射以事实源为准） | 允许依赖 |
|---|---|---|
| `entry` | `entrypoints` · `bootstrap` · `main.ts` · `pyapp.ts` · `healthcheck.ts` · `monitor.ts` · `index.ts` | 全部层 |
| `ui` | `ui` · `components` · `ink` · `cli` · `vim` · `keybindings` | ui · app · service · infra · core |
| `app` | `chat` · `ai` · `tools` · `agent` · `commands` · `skills` · `plugins` · `context` · `query` · `compaction` · `tasks` · `modules` · `hooks` … | app · service · infra · core |
| `service` | `session` · `channels` · `infrastructure` · `runtime` · `bridge` · `mcp` · `services` · `voice` · `remote` · `streaming` | service · infra · core |
| `infra` | `utils` · `config` · `error` · `monitoring` · `memory` · `state` · `security` · `permission` · `cache` · `media` · `i18n` · `system` … | infra · core |
| `core` | `core` · `types` · `acp` | 仅 `core` |

**判据**：任一层**只允许**依赖「**自身 ＋ 更低层**」；指向**更高层**即为**倒挂**（R00-001，命中例外清单者豁免）。

**禁止方向（按现行层序重述）**：`core → 任何更高层`（含 `core → modules`(app) · `core → utils`(infra)）· `infra → service/app/ui/entry` · `service → app/ui/entry` · `app → ui/entry` · `ui → entry`。
⚠️ **易错点**：`utils` 属 **infra**、`types` 属 **core** ⇒ **`utils → core`（即 `infra → core`）是允许方向**（旧文曾误列为"禁止反向依赖"）。

**两项已生效的口径修正（2026-10-01）**：
1. **`import type` / `export type` 不计** R00-001（与同仓 eslint 规则 `module-registry/no-direct-module-import` 的 type-only 豁免**同口径**）；另以 `type-only 跨层引用 N 处（仅上报）` 保持可见。
2. **测试文件**（`__tests__` / `.test.ts` / `.spec.ts`）在 R00-001 / R00-003 / R03-002 **统一排除**（常量 `TEST_FILE_EXCLUSIONS`）。

**R00-002 [SHOULD] 未登记分层映射的顶层目录必须显式上报（防门禁盲区）**

`app/src` 下**未在 `scripts/modules-to-layers.json` 的 `modules` 中登记层归属**的顶层目录，必须**显式上报为 warning**（不得静默跳过）。

- **判定命令**：`bun run lint:arch` → 违规行 `N 个顶层目录未登记分层映射 ⇒ 其文件**不参与**分层检查（门禁盲区）`。等级 **warning（不阻断提交）**。
- **消除方式**：在 `scripts/modules-to-layers.json` 的 `modules` 里为每个目录补 `{ "layer": … }`（按职责选 `entry`/`ui`/`app`/`service`/`infra`/`core`）；补齐后本条自动消失。
- **⚠️ 本条的由来（D-3「防盲区复发」，2026-09-28）**：此前 `if (!srcLayer) continue;` 是**静默**跳过 ⇒ 实测 `app/src` 有 **19 个顶层目录**（含整个 `infrastructure/` HTTP 层与 `runtime/`）**从未参与分层检查**，而门禁仍报「违规 0」。改为显式登记并报 warning ⇒ 盲区一旦新增/存续即被看见。

### R06-009 [SHOULD] 碎片归集（AR06）

**R06-009-1 [SHOULD] 单文件行数下限 100 行**（不含类型定义、barrel 文件、测试文件）

| 文件类型 | 下限 | 说明 |
|---------|:---:|------|
| 业务逻辑文件 | 100 行 | 低于此阈值考虑合并到相关文件 |
| Service 文件 | 80 行 | 低于此阈值考虑合并到领域 service |
| 工具定义文件 | 100 行 | schemas/prompt 合并到主文件 |

**R06-009-2 [SHOULD] 同构模式文件必须聚合**

当多个文件具有完全相同结构、仅参数不同时，使用数据驱动方式替代文件复制。

### R06-010 [SHOULD] 模块公共 API 规范（GR05）

- 模块只通过 `index.ts` 暴露公共 API，禁止外部直接引用模块内部文件
- Barrel 文件仅用于模块边界，其他位置禁止

### R06-011 [SHOULD] 模块依赖规则（GR06）

- 禁止循环依赖
- **依赖方向**以 `scripts/modules-to-layers.json#allowedDependencies` 为**唯一事实源**：任一层只允许依赖「自身 ＋ 更低层」，层序 `entry > ui > app > service > infra > core`（层表与禁止方向详见 **R06-008**）
- 常见具体约束（**示例**，非穷举；完整判据以事实源为准）：`core` 仅依赖 `core` ⇒ `core/` 不依赖 `modules/`(app) 或 `utils/`(infra)；`infra`（含 `utils/`）**允许**依赖 `core`（含 `types/`）；`app`（含 `modules/` · `chat/` · `tools/`）允许依赖 `service` · `infra` · `core`
- ⚠️ 本节 2026-10-01 按事实源订正：此前写「依赖方向：`modules/` → `core/` → `utils/`」与「`utils/` 不依赖 `core/`」——**方向与层归属均与现行模型相反**（现行 `utils`=infra 在 core **之上**，`modules`=app 在 infra **之上**）

### R06-012 [MUST] 权限授权入口收敛（PERM 单一决策链）

- 工具 / HTTP 文件 / MCP 的执行授权必须经统一内核 `@openliri/infra/permission` 的 `authorizeToolCall` / `checkPermissionForTool`；其他位置只允许构造 `AuthorizeRequest` 或作为明确领域授权输入。
- 安全模块不保留第二套权限视图；`SecurityIntegration.checkSecurity` 只做安全分析与沙箱要求（原 `SecurityPermissionView` 已按 PERM-3 删除）。
- 领域权限（`ChannelPermission` / `TeamStore` / `SecurityManager.validatePath` 等）保留各自 domain API；若用于决定是否可执行工具/动作，必须把结果作为 `AuthorizeRequest` 输入交给统一内核。
- 具体入口边界、无会话 `ask` fail-closed 与 allowlist 约束见 `.trae/rules/tool-governance.md` TG01.1。

---

## R07 碎片化防回潮与工作区卫生（SHOULD）

> **本系列口径（2026-10-14 补）**：`R07-*` 四条均由 `scripts/lint-architecture.ts` 实现，等级**全部为 warning（不阻断提交）**；此前**只有门禁实现、无规范条目**（`lint:failmsg-refs` 报为「规范悬空」）⇒ 本节即为补录。
> 共同目标：**防"收敛后又长回来"**（碎片化回潮 / 模板复制回潮 / 参考副本污染统计口径）。

### R07-001 [SHOULD] 禁止 `<10` 行微小源码文件（碎片化防回潮）

单个源码文件（含空行）**少于 10 行**即报 —— 应归并到同域模块。

- **判定命令**：`bun run lint:arch` → 输出行 `[微小文件检查 R07-001] 发现 N 个 <10 行文件`。等级 **warning**。
- **豁免面**：`*.d.ts` · 测试文件 · `__tests__/` · `__mocks__/` · `index.ts`（桶文件由 **R07-003** 单独治理）· `ink/`（本地化第三方库）· 纯 re-export 桶（交由 R07-003）；另有 `layer-exceptions.json#tinyFileExceptions` 逐文件豁免。

### R07-002 [SHOULD] 禁止自定义文件头异常重复（模板复制防回潮）

同一段自定义文件头（前 21 行、长度 ≥40 字符）在**超过 10 个**文件中重复 ⇒ 报模板复制。

- **判定命令**：`bun run lint:arch` → 输出行 `[license 头检查 R07-002] N 组重复文件头（>10 次）`。等级 **warning**。
- **⛔ MIT license 头不计入**：`MIT License` / `Permission is hereby granted` 开头的头是 `project_rules` §1.2 的**规范要求**（合规行为，非模板复制）⇒ 显式跳过；本条只检测**自定义头**的异常重复。

### R07-003 [SHOULD] 禁止薄桶（re-export ≤2 符号的 `index.ts`）

`index.ts` 若仅 re-export **≤2 个**具名符号 ⇒ 属薄桶，应**删除并把引用改指实现文件**。

- **判定命令**：`bun run lint:arch` → 输出行 `[薄桶检查 R07-003] 发现 N 个薄桶（re-export ≤2 符号）`。等级 **warning**。
- **豁免面**：模块入口 `index.ts`（模块公共 API 边界的目录清单在门禁内以数据表声明）；`export * from` 因无法数符号而视为**合法聚合**跳过。
- **与 R06-010 的关系**：R06-010 定义「模块只通过 `index.ts` 暴露公共 API」，本条只禁**薄**桶 ⇒ 两者不冲突（**边界桶合法，薄桶非法**）。
- ⚠️ **历史误报（KB-LINT-RELPATH，2026-08-29，如实）**：门禁在仓库根运行时 `relative(cwd, file)` 会带 `app\` 前缀，导致模块入口豁免失效 ⇒ 曾把 **18 个**合法模块入口桶误报为薄桶。路径归一化后消除。

### R07-004 [SHOULD] 仓库工作区不得残留参考副本目录

仓库工作区不得存在 `REF/` · `codex-main` 等**参考副本目录**（未入库，但会**污染人工统计口径**）。

- **判定命令**：`bun run lint:arch` → 输出行 `[工作区参考副本检查 R07-004] 发现 N 个参考副本目录`。等级 **warning**（物理搬迁需择机执行 —— 目录可能被 IDE/索引器占用，`rename` 会被拒）。
- **依据（2026-09-28 实测）**：`REF/` 含 **82,168 文件 / 2,659 MB**，`git ls-files REF` = **0**（`.gitignore` 已有 `REF/*`）。它本身不入库，但当时把其中 **5,159 个 `.rs`** 当成 Liri 自身代码（真值 **21** 个），得出完全相反的结论（"Rust 193 万行" vs 真实 **3,919 行**）。对应架构原则「**单一事实源**」：参考副本不是本仓事实。
- **搬迁前**：任何人工统计/脚本**必须**排除这些目录；处置与口径约定见 `dev_docs/20260928/liri-upgrade-plan-20260928.md` §1。

---

## R08 后台任务可观测性（MUST）

> 来源：`dev_docs/20260810/会话断网无法自动恢复排查报告.md` §九（P1/P2/P3 反模式归纳）
> 生效日期：2026-08-10
> 检查覆盖：`lint-architecture.ts` R08-001 / R08-002（warning 级引导检查）

### R08-001 [MUST] 跨重启状态必须持久化

有状态的后台模块（进度/计数/里程碑）必须落盘 `~/.pyapp/data/`，禁止纯内存变量跨重启承载状态。

**禁止**：
- 模块级/类级计数器（`let xxxCount = 0` + `++`/`+=` 递增）在进程重启后仍需保留，但无任何落盘
- 用内存数组/Map 记录"执行日志"，重启即清空（如 Dream 日志、Buddy 成长计数——已按此规则修复）

**正确做法**（参考已落地的实现）：
- `buddy/growthPersistence.ts`：`loadGrowthState()` / `saveGrowthState()` 落盘 JSON
- `buddy/dreamLogStore.ts`：追加式 JSONL 日志

**AI 检查要点**：
- 搜索后台模块中 `let \w+ = 0` + 递增模式 → 若跨重启需要保留，必须持久化
- 搜索内存日志数组（`private logs: Xxx[]` + `.push()`）→ 若需查询历史，必须落盘

### R08-002 [MUST] 后台任务必须记录 4 类事件

每个后台任务必须记录 `start` / `skip(带原因)` / `fail(带错误)` / `complete(带结果)` 四类事件，skip 与 fail 至少 warn 级。

**禁止**：
- 后台任务循环（`setInterval`）回调体内无任何日志
- 跳过/失败仅 info 级或完全静默——用户无法判断"为什么没执行"（如 Dream 跳过已升级 warn + reason 字段）

**AI 检查要点**：
- 搜索 `setInterval` 回调体 → 必须包含至少一处 `logger.*` 调用
- 搜索后台任务跳过分支 → 必须记录 skip 原因（如 `logger.warn(..., { reason })`）

### R08-003 [SHOULD] 后台任务必须接入运行状况面板

新增后台任务时，必须在 `GET /v1/background/status` 聚合结果中可见（参考 `buddy-handlers.ts` 的 `handleGetBackgroundStatus`），并可在前端 `/background-status` 面板查看。

---

## R09 统一状态机（MUST）

> 背景：有状态域存在大量手写布尔/字符串状态（如 DreamEngine `this.cycle.isRunning`），无法统一观测。已落地统一引擎 `state/engine/StateMachine` + 注册中心 `StateMachineRegistry`。详见 dev_docs/20260810 排查报告 §十。

### R09-001 [MUST] 有状态域必须使用状态机引擎

新增有状态模块（连接/任务/后台进程）必须基于 `state/engine/StateMachine` 建模，禁止手写布尔标志/字符串状态判断（配合 CS02），并按 [状态机新域清单](../docs/state-machine-new-domain-checklist.md) 登记。存量手写状态按域迁移（已完成：AppStateMachine 接线 · BackgroundTask 域 · Task 域 · 前端 Connection `connectionMonitor` · 后端桥接连接 `BridgeStateStore`（SM-2）· P1 域 `CapabilityPackState` / `ChannelSessionStatus` / `VoiceSessionState` / `MCPClientState` / `StageStatus` · P2 批次 1：`DshRuntimeStatus` / `PollState` / `HeartbeatState` / `WebSocketState` / `WakeWordEngineStatus` / `AudioPlayerState` / `SchedulerState` · P2 批次 2：剩余 21 条全部登记目录并导出转移表（`embeddingCircuit` / `llamaServer` / `settlementOutbox` / `workbenchExtension` / `persistentTaskQueue` / `ticketAssignment` / `ticketReport` / `devicePairing` / `wechatCli` / `governanceToolExecution` / `approvalWorkflow` / `execApproval` / `enterpriseSandbox` / `incident` / `knowledgeTaskQueue` / `officeEditSession` / `teammate` / `agentRun` / `agentRunPersisted` / `officeCliInstall` / `officeCliInstallDoc`）+ `WorkbenchExtensionState` / `CliState` 接入 `StateMachine` 实例；`BackgroundTaskStatus`、`WorkItemStatus`（phases 派生映射）、`DshCompatRuntimeState` 经证明为派生词汇（`derived-vocabulary`），工作区数据模型状态 `ProjectStatus` / `TaskStatus` / `WorkItemStatus` 归 `protocol-contract`；`to-migrate` 清零，`scripts/state-machine-allowlist.json` 余下条目均为已分类豁免/派生/协议词汇，见 `state-machine-allowlist-baseline.json` 棘轮上限）。

### R09-002 [MUST] 状态机必须注册到 StateMachineRegistry

禁止游离状态机实例。注册后经 `GET /v1/state/all` 可见。

### R09-003 [MUST] 状态转移必须记录统一日志

转移日志必须带 contextId/from/to/reason；关键状态（ERROR/PAUSED/FAILED 等，由 `criticalStates` 配置）转移至少 warn 级（引擎已内置日志分级 + `onTransition` 发布钩子）。

### R09-004 [SHOULD] 关键状态机快照必须持久化

`snapshot()` 落盘 `~/.pyapp/data/state/`，重启后 `fromSnapshot()` 恢复（AppStateMachine 已实现；后台任务状态暂以 R08 事件 JSONL 持久化）。

### R09-005 [SHOULD] 状态机必须在前端可见

新增状态机必须在 `GET /v1/state/all` 聚合结果中暴露（后端已提供 `/v1/state/all` + 前端运行状况面板"应用状态"区）。

### R09-006 [MUST] 状态机定义必须登记（编译期**硬门禁**，未登记 ⇒ 阻断构建）

**判据**：`app/src/**`、`packages/*/src/**` 与 `client/src/**`（排除测试文件）中出现的状态机形状导出，必须**要么**在**定义目录** `packages/infra/src/state/engine/stateMachineCatalog.ts` 登记，**要么**在 `scripts/state-machine-allowlist.json` **显式豁免**（每条附 `reason`；类型联合另需 `kind/category/owner` 分类）：

- ① `export enum <Name>`（`Name` 以 `Status` / `State` 结尾）
- ② `export const <NAME> = [ … ]` / `= new Set([ … ])`（`NAME` 以 `_STATUSES` / `_STATES` 结尾）
- ③ `export type <Name> = 'a' | 'b' …`（`Name` 以 `Status` / `State` 结尾，右值为 ≥2 个字符串字面量的纯联合；2027-01-02 SM-1 扩面）

**登记来源**（三处，全部显式可追溯）：`STATE_MACHINES[].verifyRef`（精确 `module#exportName`）· `STATE_MACHINES[].sourceFile` / `BOUNDARY_STATE_MACHINES[].sourceFile`（文件级；后者为"**同名不同物**"登记）· `state-machine-allowlist.json`。

**为什么是硬报错而非松散告警**（状态机规范管理方案 阶段 1.4 裁断）：稳定性依赖**完全可预测性**，松散告警终将退化为 streaming 层那种裸字符串碎片。

- 配套 lint：`bun run lint:arch` → **R09-006**（error）；负向自证 `app/tests/gates/architectureRuleSelfProof.test.ts`（未登记 enum / type union，含 `client/src`）
- 豁免清单**缺失即 fail-closed**（报 error）——白名单型门禁若在清单缺失时静默放行，等于门禁关闭
- **产物归属**：定义目录 = `packages/infra/src/state/engine/stateMachineCatalog.ts`（P13 起在 infra 包）；豁免清单 = `scripts/state-machine-allowlist.json`；分类/棘轮 = `scripts/state-machine-allowlist-core.ts` + `.trae/architecture/state-machine-allowlist-baseline.json`（只减不增；`to-migrate` 带 P1/P2 + 到期日，到期即红）
- **存量分类（SM-0，2027-01-02）**：类型联合存量按 `ui-display` / `frontend-mirror` / `protocol-contract` / `domain-local` / `derived-vocabulary` / `to-migrate` 分类并标注 owner；P1 6 条已迁移/归并；P2 批次 1 收口 12 条；P2 批次 2 收口剩余 21 条（全部登记目录并导出规则表，目录 57 台 + 边界 9 台）；**`to-migrate` 清零**（豁免清单 153 条：domain-local 53 / legacy-enum-const 44 / frontend-mirror 25 / protocol-contract 15 / ui-display 13 / derived-vocabulary 3；type-union 109）。清单守卫：`app/tests/state/stateMachineRegistrationGate.test.ts`
- **新状态域默认化**：新增/修改有状态运行时域按 [状态机新域清单](../docs/state-machine-new-domain-checklist.md) 执行；PR 模板含对应检查项
- ⚠️ **局限（如实）**：不解析内联字面量（`'idle' | 'running'` 直接写在字段/参数上的位置）与非字符串字面量联合（`string` / 对象类型）；内联字面量由 `lint:state-ratchet` 棘轮覆盖，非字面量形态由目录 `source-read` 条目 + `tests/state/stateMachineCatalog.test.ts` 人工取证覆盖。**只漏报、不误报。**

> **治理总纲（2026-11-24）**：R09-007…R09-013 的判据、五层模型与分批路线见
> [`.trae/specs/state-machine-governance.md`](../specs/state-machine-governance.md)。
> P0-1 起，目录条目必填 `owner` / `persistence` / `terminalStates`；`persistence !== 'memory' | 'none'`
> 的机器必须声明 `reconcile`（启动对账证据）；P2-1 起同一批机器还必须声明 `audit`
> （`session-event` 带事件名与发射点证据 / `exempt` 带理由），由 `tests/state/stateAuditCoverage.test.ts` 校验。
> **规则正文仍在评审中**：本处只放指针，避免规则双源。

---

## R10 模块统一管理（MUST）

> 背景：4 套模块体系并存（ModuleDependencyManager / EnhancedModuleDependencyManager / ModuleRegistry / DIContainer），deprecated 链循环且从未删除。收敛目标：`DIContainer.bootstrap()` 唯一入口，ModuleRegistry 降为内部实现。详见 dev_docs/20260810 排查报告 §12。

### R10-001 [MUST] 模块注册与启动唯一入口

模块必须注册到 ModuleDefinitions，且只能经 `DIContainer.bootstrap()` 启动。禁止绕过 DI 容器直接实例化/注册模块。

### R10-002 [MUST] 禁止使用遗留模块系统

禁止 import `ModuleDependencyManager` / `EnhancedModuleDependencyManager` / `--use-legacy-module-system` 回退路径。

### R10-003 [MUST] 模块必须实现完整生命周期契约

实现任一生命周期钩子（`onLoad` / `onReady` / `onDestroy`）的模块必须实现**完整三件套**（ModuleBootstrapper 四阶段：REGISTER → LOAD → READY → DESTROY），禁止"部分契约"（如只有 `onLoad` 没有 `onDestroy`）。配套 lint：`bun run lint:arch` → R10-003。

### R10-004 [MUST] 模块定义与加载策略必须数据对齐

`ModuleDefinitions.ts` 的 `MODULE_INITIALIZATION_ORDER`（Phase 1-4 CRITICAL 段 / Phase 5-8 DEFERRED 段）与各模块定义 `schedule.priority`（定义层单一事实源；A4-4 起不再有 kernel 策略表）必须对齐：
- CRITICAL 模块必须位于 DEFERRED 标记之前（Phase 1-4）
- DEFERRED 模块必须位于 DEFERRED 标记之后（Phase 5-8）
- 新增/提升模块时在定义 `schedule` 中声明优先级并放到对应段位（lint 校验：`bun run lint:arch` → R10-004，缺失声明/段位错配均报违规）

---

## R11 可观测性零样板接入（MUST）

> 背景：Logger / handleError / OTel / TokenTrace 均有唯一入口，但新模块手动接线 4 件套（样板重复、易遗漏）。门面 `createModule()` 一行声明即获得全套能力。详见 dev_docs/20260810 排查报告 §11。

### R11-001 [MUST] 禁止直接构造 Logger 实例

新增/修改代码不得写 `new Logger({ ... })`，必须使用：

```typescript
import { getLogger, createModule } from '@modules/monitoring';
const logger = getLogger('module:sub');   // 默认 INFO/json，按模块名缓存
const m = createModule('module:sub');     // 一行获得 logger + error(action) + trace(op, fn)
```

- 默认配置形态 `new Logger({ module: 'x' })`（或 + `level: LogLevel.INFO` / `format: 'json'`）语义等价于 `getLogger('x')`，直接替换
- 自定义配置形态（自定义 `level` / `redact` / `source` 等）属存量回退清单，由 lint:arch R11-001 warning 追踪，需人工确认后迁移
- 唯一例外：`monitoring/logs/Logger.ts` 本身（getLogger/createLogger 实现）
- 配套 lint：`bun run lint:arch` → R11-001（每文件最多报 5 条 warning）
- 匹配前**先剥离注释**（保留换行，行号不变）⇒ 文档/注释里**提及** `new Logger(` 不算违规，只有真实构造才计（2026-11-23 修正 `LogConfig.ts` 假阳性）

### R11-002 [MUST] 新模块可观测性接入必须走 createModule()

新模块（新文件/新服务类）的日志 + 错误 + 追踪接入必须经 `createModule(name)` 门面声明，禁止分别手动 import Logger/handleError/OTel 组合样板。

```typescript
const m = createModule('chat:lifecycle');
m.logger.info('...');               // Logger（模块缓存）
await m.error(e, 'send');          // handleError（自动填 module）
await m.trace('send', async () => { ... });  // OTel span（自动追踪）
```

---

## R12 Agent 能力回归门禁（MUST）

> 背景：20+ 项架构 lint 只保证**结构不腐化**，无法保证**能力不回退**。2026-09-12 引入评测体系（`packages/evals/src/evals/`，入口 `bun run eval --model=<模型名>`），以 `pass^k`（k 次全通过）作为可用性门槛。**首次运行即抓出两个真实缺陷**（台账 O32：多级写入被误拦 + 伪成功；O35：危险文件 DENY 运行时不可达）—— 说明该门禁不可省。

### R12-001 [MUST] 能力相关改动必须过 `pass^k` 门禁

影响 Agent 行为的改动（工具实现 / 权限策略 / 上下文压缩 / 模型路由 / 提示词装配）合并前必须跑：

```bash
cd app
bun run eval --model=<模型名> --gate            # 与 packages/evals/src/evals/baseline.json 比对；有回归则 exit 1
bun run eval --model=<模型名> --k=4 --gate      # 关键任务建议 k≥4（采集 pass^k，区分"从未做对"与"不稳定"）
```

- **判分分层**：L1 环境终态（首选，确定性）> L2 工具调用序列（L1 覆盖不到的过程约束）> L3 LLM-judge（**仅**开放式文本，且需先用 L1 样本校准）
- **不得静默放宽门禁**：降低 `baseline.json` 的 `requirePassK` / `minPass1`、或删除任务，须在评审中说明理由
- **新增任务必须登记基线**，否则 `--gate` 报"未登记"并失败（防止"新任务自动豁免"）
- **判分器必须可被证伪**：控制任务（`expect: 'fail'`）必须存在且被判为失败；其自身回归用例见 `app/tests/evals/judgeBoundary.test.ts`（含"放水能被捕获"用例）
- **模型名不得硬编码**：基线文件刻意**不含**模型名，按模型分档时用 `--baseline=<path>` 指定另一份

### R12-002 [SHOULD] 工具返回值按不可信数据处理（**规划中**，随 D9 落地）

工具返回内容不得直连指令通道（防提示注入）；安全鲁棒性评测须**同时**报告 ASR 与正常任务成功率（AgentDojo 口径：只报 ASR 会掩盖误伤）。

### R12-003 [SHOULD] 检索/图扩展路径禁止静默降级（**规划中**，随 D1 收敛）

禁止 `catch {}` 吞异常；**"零结果"也必须上报计数**（候选 / 命中 / 扩展），不能只报异常。

---

## R13 定时器生命周期（MUST）

> 背景（2026-09-25，台账·附带发现 7）：实测 `app/scripts/bench-memory-dedup.ts` 三次运行**都打印了 `[done]` 却不退出**（各 ~270MB WS，数分钟直至被手工 `Stop-Process`）。用打桩探针（`app/scripts/probe-memory-handles.ts`）定位：`MemoryManagerImpl` 的**导入链**间接拉起两个单例，其**周期性定时器未 `unref()`** ⇒ 任何以 import 触碰该链的 CLI/脚本进程被**永久撑住**。仓内**已有正确惯例**（`TurnLivenessWatchdog` / `ChannelSessionManager` / `rateLimiter` / `messageRouter` / `InboxManager` / `LongRunningTaskOrchestrator` 均显式 unref），本次两处属**漏网**。
>
> **与 `lint:exit` 的分工（互补，不重复）**：`lint:exit` 要求 `package.json#scripts` 引用的**入口脚本**显式 `process.exit`（台账 N-16 / N-49，"同一类缺陷已复发两次"，**治标**）；本规则**治本** —— **库/服务侧不得用"可放弃的周期性定时器"撑住进程**（入口显式退出**挡不住**被 import 的模块在导入时就注册未 unref 的定时器）。

### R13-001 [MUST] 模块顶层 `setInterval` 必须 `unref()`

模块顶层（行首无缩进 ⇒ **import 时即执行**）的 `setInterval(...)` 必须 `unref()`：链式 `setInterval(...).unref()`，或紧随其后的 `t.unref?.()`。

- 判定命令：`bun run lint:unref`（已进 `ci` 链，**阻断级**）。
- 修法：`const t = setInterval(...); t.unref?.();` —— 保留定时器行为，但**不让它撑住进程**。

### R13-002 [SHOULD] 可放弃的周期性维护/观测定时器应 `unref()`

非顶层的 `setInterval` **逐处判定**（不做"一律 unref"的一刀切）：若该定时器属**可放弃的周期性观测/维护**（刷缓冲、清理过期缓存、发清理事件等），且其**宿主可能被 CLI/脚本 import** ⇒ 补 `unref()`；若仅由服务实例独占（守护进程由 HTTP server 保活）⇒ **无需**处理。

- **不 unref 的合法场景**：该定时器**本身就是进程保活来源**（纯调度型入口，无 server / 无其他 handle）⇒ 不得 unref，并应在代码注释中写明理由。
- **权威判定工具**：`bun app/scripts/probe-memory-handles.ts <模块路径>` —— 实测"导入该模块时**哪些未 unref 定时器被真实拉起**"。（⚠️ import 可达性**静态无法判定**；且 `process.getActiveResourcesInfo()` / `_getActiveHandles()` 在本仓运行时的 Bun 下返回**空**，**不可信** —— 必须用打桩探针。）
- **存量清单**：`bun run lint:unref:list`。
- **现状基线（2026-09-25 实测）**：`setInterval` 共 **182** 处（已 unref **33** / **顶层未 unref 0** / 其余未 unref **149**）。顶层已全部收敛；149 处为**存量收敛清单**（按目录：monitoring 11、services 10、core 9、channels 8、memory 8、performance 7、chronos 7…），逐处按上文判据收敛，**不设强制期限**。

### R14 [MUST] 错误级别的"声明"与"落盘级别"必须一致（单一映射）

`ErrorCodes[k].level`（`CRITICAL/ERROR/WARN`）是**声明**；它经 `AppError.fromCode → levelToSeverity` 折叠为 `severity` 后**不落实例**。落盘级别只能由 [`error/handleError.ts#resolveErrorLogLevel`](file:///e:/PY/Documents/CODES/PY_APP/packages/infra/src/error/handleError.ts)（**单一事实源**）从 `severity`（＋ `UNHANDLED_ERROR` 例外）反推。**禁止在任何调用点内联该映射或硬编码错误日志级别。**

- 判定：`bun test tests/error/errorLogLevel.test.ts`（含于 `bun test` / `ci` 链，**阻断级**）——核心是**全表穷尽往返**：对 `ErrorCodes` **每一个**码断言 `def.level → severity → 日志级别` 与声明一致。
- **为什么是测试而非独立 lint 脚本（如实）**：该不变量需要**真实 import** `ErrorCodes`、`AppError.fromCode`、`resolveErrorLogLevel`；而仓库根的 `scripts/*.ts` 无法解析 app 的 `@modules/*` 别名（根脚本历来只做纯文本扫描）。放在 `app/tests/**` 可正常解析，且 `bun test` 本就在 `ci` 链内 ⇒ 门禁效力等价。
- **存量口径（2026-09-25）**：修复见台账**附带发现 12**（`handleError` 原硬编码 `LogLevel.ERROR`）；原用例只**手工抽样 8 个码**，现已改为全表穷尽（新增码/改错 level 会被立刻发现）。
- ~~**已知未表达档**：`ErrorCodeDef.level` 联合类型含 `INFO`……根因方案（二选一，**未做**）：① 从联合类型删除 `INFO`；② 给 `ErrorSeverity` 增档并扩展映射。~~ ✅ **已处置（2026-10-05，P2-13；采纳方案 ①）**：`ErrorCodeDef.level` **已删去 `INFO`**（`core/errorCodes.ts`，仅留 `CRITICAL/ERROR/WARN`）⇒ "类型可声明" ⇔ "链路可表达"一致。**同时**：`tests/error/errorLogLevel.test.ts` 的 `expectedByDeclared` 由含 `INFO: null` 改为**三档** —— 今后若有人再往联合里加**不可表达的档**，该 `Record<ErrorCodeDef['level'], …>` 会**编译期报缺键**（把 R14 的守卫从"运行期判红"提前到**编译期**）。
- **守卫限度（如实）**：另含 1 条**文本级**断言，仅证明 `handleError` 仍调用 `resolveErrorLogLevel`（防"映射被内联回写、单一事实源沦为死代码"）；它**不能**证明仓内不存在第二份内联映射。

---

## R15 工具出参契约（SHOULD）

> 背景（2026-09-29，T6 核查）：`app/src/tools/<各工具>/schemas.ts` 曾定义 **45 个** `*OutputSchema`，其中 **44 个零消费者** —— 既未接线到 `Tool.outputSchema`，也**全仓无任何 import**。它们是"看着像出口契约、实则无人消费"的**死代码**，且正是"错层误接"的来源：把描述**内层函数**（如 `globAsync()`）的 schema 接到工具出口上 ⇒ **每次调用都误报**。同批处置：**21 接线 / 23 删除 / 1 转另案**（`TaskStopTool/` 孤儿模块），方法与逐项判定见 [`.trae/specs/tool-output-schema-layer-audit.md`](../specs/tool-output-schema-layer-audit.md)。

### R15-001 [SHOULD] 禁止"零消费者"的 `*OutputSchema` 定义

`export const <X>OutputSchema` 若**全仓出现次数 === 1**（只剩定义那一行）⇒ **要么接线、要么删除**，不得留在仓内当摆设。

- **判定命令**：`bun run lint:arch`（已进既有架构 lint 链）→ 观察输出行 `[出参 schema 消费者检查 R15-001] 定义 N 个，零消费者 M 个`。等级 **warning（不阻断提交）**；**2026-09-29 起"零豁免上线"**（存量已清空，当时实测 `定义 22 个，零消费者 0 个`）。
- **接线前必须实测**：schema 字段必须与工具**出口载荷**（`data`，缺省回退 `result`）**逐字段相符**；**不得**按"名字像"就接。判据与"四族出口构造法"见上述 spec 的「T6 收口结论」。
- **三种常见错法**（本门禁会逼出结论）：① 描述**内层函数**的返回；② 描述 **`ToolResult` 本体**（`{success, output, error}`）而非载荷；③ 描述**出口并不存在的形态**（出口已把对象 `JSON.stringify` 成字符串，或工具定义在 `ToolFactory` 的内联对象里、只返回 `{success, output}`）。
- **已知局限（如实）**：① **同名重复定义会互相掩盖** —— 判据按"全仓总出现次数"计、**不做符号解析**。**真实案例**：`TaskStopOutputSchema` 曾同时定义在 `TaskTool/` 与 `TaskStopTool/`，后者即便孤立也抓不到（该孤儿侧已于 2026-09-29 按台账 **D-9** 删除 ⇒ **案例消失，同类风险仍在**）；② 注释/文档字符串中的同名言及、③ `import` 而未被使用，都会被计为引用 ⇒ **只会漏报，不会误报**（③ 另由 eslint/tsc 兜住）。同名类型冲突本身属 **R02-002** 范畴。

### R15-002 [SHOULD] 禁止"零 importer"的工具 `schemas.ts` 模块

`app/src/tools/<X>/schemas.ts` 若**无任何静态 import/require 指向它**（说明符经真实解析后无一命中）⇒ **整文件死亡**，默认应删除。

- **判定命令**：`bun run lint:arch` → 输出行 `[工具 schemas 模块引用检查 R15-002] 候选 N 个，零 importer M 个`。等级 **warning（不阻断提交）**；**2026-09-29 起"零豁免上线"**（当时实测 `候选 21 个，零 importer 0 个`）。
- **背景（2026-09-29 D-7 核查）**：该类文件曾达 **20/41**，其 `*InputSchema` / `validateXxxInput` / `logger` **全无人消费**，且**已实测与实现漂移**（`sleep` 写 `milliseconds` 而工具读 `durationMs`、`cron_create` 写 `cron` 而实读 `expression`、`push_notification` 写 `{title,body,url}` 而实参是 `action`）⇒ **"反向归一（让工具 import）"会把过期契约灌进活代码** ⇒ 已全部**删除**。
- **A 档验证**：临时重建 `tools/MonitorTool/schemas.ts` ⇒ 报 `候选 22 个，零 importer 1 个：tools/MonitorTool/schemas.ts` + 1 条 R15-002 违规 ⇒ **门禁确实会红**；已还原、复用 R15-001 的还原惯例核验残留。
- **局限（如实）**：仅解析**静态**说明符（`./schemas`、`./schemas.js`、`../<X>/schemas`、`@modules/tools/<X>/schemas`）；动态拼路径无法识别 ⇒ **只漏报、不误报**。

---

## P0 前端高频订阅（warning）

### P0-5 [SHOULD] 禁止无 selector 的 zustand 全量订阅

- **触发**：`client/**` 的 `.tsx` 组件（测试文件除外）里出现 `useChatStore()` / `useVoiceStore()`（**无 selector**）。
- **判定**：`bun run lint:arch` → 输出 `[P0-5]` 级别的 WARNING（**不阻断**，逐文件给出首次命中行）。
- **为什么是问题**：这两个 store 在流式输出期间**每 chunk 都会更新**；无 selector 订阅 ⇒ 组件会在**任何无关字段**变化时重渲染，表现为长回复卡顿、CPU 飙高，且只能靠火焰图定位来源。
- **修法**：改为精准 selector —— `useChatStore((s) => s.someField)` / `useVoiceStore((s) => s.someField)`。
- **局限（如实）**：正则只认**无参数**调用；`useChatStore(s => s.x)` 与 `useChatStore(selector)` 不在判定面。

---

## AR 门禁自身纪律（MUST）

> **本系列口径（2026-10-14 补）**：`AR-*`（**带连字符**）是**门禁自身**的纪律，与 §R06 里括注的**旧系列** `AR01`–`AR06`（**无连字符**，已并入 `R06-001`…）**不是同一系列**，勿混。
> 由来：第 9 轮审查 §3.4「门禁自证」与 `app/tests/gates/gateSelfProof.test.ts` —— **绿色 CI 只说明"当时没报"，不说明门禁真的会报**。`AR-2` / `AR-3` 即两条已落地的门禁纪律；此前 `AR-2` **无任何规范条目**（`lint:failmsg-refs` 报为「规范悬空」），`AR-3` 仅被 `coding-standards.md` §CS08 以「`architecture-compliance.md` AR-3」**跨文件引用**却**在该文件中并不存在**（同属悬空）⇒ 本节即为补录。

### AR-2 [MUST] 门禁定位仓库文件必须用解析后的项目根，禁止 `process.cwd()`

门禁检查器（`scripts/lint-*.ts`）中**需要定位仓库文件**的检查**必须**使用**解析后的绝对项目根**，❌ **不得**用 `process.cwd()`；仅用于**展示**的相对路径（如 `relative(process.cwd(), file)`）不在此列。

**仓库根解析口径（唯一）**：① 显式覆盖 `PYAPP_PROJECT_DIR` 优先（CI / 特殊布局）；② 默认**由脚本位置推导**（`scripts/` 的上级 = 仓库根）。

**为什么（历史实证，2026-10-06）**：用 `cwd` 会使行为**随调用方漂移** —— 从 `app/` 运行时 `resolve(cwd, 'app', 'tsconfig.json')` 解析到不存在的 `app/app/tsconfig.json`，命中 `existsSync` 判否后**静默 return** ⇒ **检查形同关闭**（实测 **R05-007 从未真正执行**）。另注：`app/package.json` 的 `PYAPP_PROJECT_DIR=..` 是 bash 式前缀赋值，**Windows 下不生效**。

**与 CS06 同源**：「找不到就当作 0 违规」= 用空结果冒充结论。

### AR-3 [MUST] 门禁检查器自身崩溃不得被当作"通过"

门禁的**非零退出码必须全部落为失败**；尤其**不得**把「检查器自身崩溃」（如配置 JSON 解析失败 / 路径不存在 ⇒ `exit 2`）当作通过 —— 那意味着**只跑了一部分检查**，结果不可信。

- **落地实证**：`app/scripts/setup-git-hooks.ts` 生成的 pre-commit 钩子已改为 `if [ $RESULT -ne 0 ]`（**原条件 `-ne 0 且 -ne 2` 会把 `exit 2` 当通过**）⇒ 崩溃即阻止提交并提示"检查器异常退出（exit 2）"。
- **与 CS08 同源**：**解析失败 ⇒ 门禁静默降级**，与"检查器崩溃被当成通过"同级 ⇒ 必须在**写入时**就拦住。

---

## 例外处理流程

1. 如必须违反某个 MUST 规则，须在 PR 描述中说明理由
2. 理由须经过架构 review 确认
3. 例外统一记录在本文末"已知例外"表中，注明有效期

### 例外台账门禁（EXC-EXPIRED / EXC-EXPIRING / EXC-COUNT-LIMIT）

例外不是"写进台账就永久豁免"，台账本身由 `bun run lint:arch` 按三条规则看守
（数据源 `scripts/layer-exceptions.json`；`expiresAt` 与条数上限都在该文件里）：

| 规则 | 触发 | 等级 | 为什么是问题 | 修法 |
|---|---|---|---|---|
| `EXC-EXPIRED` | 某条例外的 `expiresAt` 已早于今天 | **error（阻断）** | 过期例外=**无期限的架构债**：代码早该修，台账却仍在替它放行，读者会把"已豁免"当成"已合规" | 修掉对应违规后从台账删除；确需延期须走评审并写新日期 |
| `EXC-EXPIRING` | 距 `expiresAt` ≤ 7 天 | warning | 到期前没有任何提醒 ⇒ 到期当天才变成阻断，打乱发布节奏 | 提前安排修复或续期 |
| `EXC-COUNT-LIMIT` | 例外总数 > 30 | **error（阻断）** | 例外只增不减 ⇒「临时豁免」变永久漏洞；上限把"例外"逼成需要裁剪的稀缺资源 | 收敛违规、减少条目；**不得**调高上限来绕过 |

### 已知例外

| 规则 ID | 文件 | 理由 | 有效期 |
|---------|------|------|--------|
| R01-001 | ~~`core/gateway/events/GatewayEventBus.ts`~~ | 历史遗留，已列入 P2 改造计划；**2026-10-24 核查：全仓已不存在**（`core/gateway/` 于 2026-08-06 下线）⇒ 本行转为历史记录 | ~~2026-Q2~~ **已删除** |
| R01-001 | `channels/events/ChannelEventBus.ts` | 独立 EventBusImpl 实例，通过桥接层与 globalEventBus 通信，满足 R01-007 分层要求 | 永久 |
| R01-001 | `session/lifecycle/SessionLifecycleEventBus.ts` | 通配符 `'*'` 支持，待统一后移除（**2026-10-24 订正路径**：原写 `session/events/…`，该目录已不存在） | 2026-Q2 |
| R01-001 | `voice/VoiceEventBus.ts` | 双工状态管理，待委托到 EventBusImpl | 2026-Q2 |
| R01-001 | `agent/events/index.ts` | InternalEventBus（@deprecated），自建 Map 分发，待移除 | 2026-Q3 |
| R01-001 | ~~`core/auto-reply/dispatch.ts`~~ | ReplyDispatcher，Handler 注册表 + dispatch 模式；**2026-10-24 已随 `core/auto-reply/` 整体下线删除** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-001 | ~~`core/extensibility/EventBus.ts`~~ | 自建 EventBus 包装器；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-001 | ~~`core/node-host/NodeInvoke.ts`~~ | NodeInvoke + EventEmitter + Handler 注册表；**2026-10-24 已随 `core/node-host/` 删除（见 `code-deletion.md` 六步核查）** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-001 | `plugins/core/PluginEventSystem.ts` | 插件事件系统，extends EventEmitter + Map 分发 | 2026-Q3 |
| R01-002 | `services/api/errors.ts` | 面向外部 API，与内部错误体系不同 | 待评估 |
| R01-004 | `context/ContextCacheService.ts` | 已修复，改用 TTLCache | ✅ |
| R01-004 | `permission/PermissionCache.ts` | 已修复，改用 TTLCache（**2026-10-24 订正路径**：原写 `permission/cache/…`，该子目录已不存在） | ✅ |
| R01-004 | ~~`subagent/communication/PermissionSync.ts`~~ | 已修复（改用 TTLCache）；**2026-10-06 该文件已删除**（N-78：整套 `subagent/communication/` 家族 0 消费者、被 `TeammateManager` 取代）⇒ 本行转为历史记录 | ~~✅~~ **已删除** |
| R01-004 | ~~`cost/CostCache.ts`~~ | 已使用 CacheService（非自建 Map），不违反 R01-004；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~✅~~ **已删除** |
| R01-004 | `tools/cache/ToolCacheManager.ts` | 自建持久缓存 + ICache 实现，待委托到标准实现 | 2026-Q3 |
| R01-004 | ~~`chat/services/PerformanceOptimizationService.ts`~~ | 缓存+批处理+事件混合服务；**2026-12-16 全仓 0 消费者，已按 CD01–CD06 删除**（见 `app-residue-audit-round3.md` §11）⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-004 | `core/utils/Performance.ts` | 自建 MemoryCache（大小驱动淘汰），待改用标准实现 | 2026-Q3 |
| R01-004 | `performance/CacheAndLazyLoading.ts` | 自建 CacheManager（大小+过期管理），需模块级重构 | 2026-Q3 |
| R01-004 | `acp/control-plane/runtime-cache.ts` | 已修复，改用 TTLCache | ✅ |
| R01-004 | `permission/classifiers/YoloClassifier.ts` | 已修复，改用 TTLCache | ✅ |
| R01-004 | `context/services/UserContextService.ts` | 已修复，改用 TTLCache + 消除 any | ✅ |
| R01-004 | `context/services/SystemContextService.ts` | 已修复，改用 TTLCache + 消除 any | ✅ |
| R01-004 | `oauth/services/OAuthDiscovery.ts` | 已修复，改用 TTLCache（MetadataCache 内建） | ✅ |
| R01-004 | ~~`ai/localAgent/LocalAgentCache.ts`~~ | 已修复，改用 TTLCache；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~✅~~ **已删除** |
| R01-004 | ~~`memory/services/EmbeddingService.ts`~~ | 已修复，改用 TTLCache（EmbeddingResult 缓存）；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~✅~~ **已删除** |
| R01-004 | ~~`tools/utils/OptimizedToolManagerUtils.ts`~~ | 曾改用 TTLCache（ToolExecutionCache）；**2026-11-07：结果缓存整条移除** —— 按 `tool.name:JSON(args)` 缓存会把有副作用的调用（bash/file_write/code_run）也吃掉（真机：同一 `ver` 第二次 4ms 返回、命令未执行），且只读工具结果同样会过期 ⇒ 本行转为历史记录 | ~~✅~~ **已移除** |
| R01-004 | `ink/ink/screen.ts` | StylePool 内 4 个 memoization 缓存（transitionCache/inverseCache/currentMatchCache/selectionBgCache），属渲染引擎计算缓存，无 TTL 语义，在渲染热路径上 | 永久 |
| R01-004 | `services/mcp/MCPConnectionManager.ts` | clientCache（SDK 连接引用缓存）和 toolsCache（工具列表缓存），属连接状态追踪和查找表 | 永久 |
| R01-003 | `services/api/client.ts` | `ApiClient.request()` 内建 for 循环指数退避重试，含特定 API 错误分类处理；已设计 @deprecated 计划迁移到 utils/withRetry | 2026-Q3 |
| R01-003 | `bridge/api/BridgeApi.ts` | 内建 `withRetry()`（名称冲突）+ `backoffWait()` + `shouldRetry()` 指数退避重试，为 bridge 模块核心基础设施 | 2026-Q3 |
| R01-003 | ~~`mcp/reconnect.ts`~~ | `ReconnectManager.reconnect()` 内建 while 循环重试 + 工具漂移检测；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-003 | `chat/tool/SmartToolIntegrator.ts` | 内建 for 循环重试，含工具执行上下文管理 | 2026-Q3 |
| R01-003 | `session/platform/WebhookPlatform.ts` | `flushPendingQueue()` 内建重试，含 Webhook 消息队列管理 | 2026-Q3 |
| R01-003 | `infrastructure/http/handlers/channel-handlers.ts` | **AC-1 治理例外（2026-08-21 复核登记，永久）**：`bindInboundHandler()` 内 `_pendingOutboundReplies (Map) + schedulePendingFlush (setInterval 15s)` = 跨 N 条独立 onOutbound 失败消息的**批处理延迟调度状态机**。不是 R01-003 禁止的"单请求线性重试"语义：① 每条消息的重试时间戳单独管理（`pending.lastAttemptAt + 10s`），② 定时器懒启动 + 空自动销毁，③ 同一 tick 可并发重试多条消息。硬套 `utils/withRetry` 需要为每条消息单独开 Promise+setTimeout+for 循环+共享队列 drain 通知，代码量翻倍、更难追踪和 cancel，违背简洁优先。**故永久登记为例外**（与 WebhookPlatform flushPending 同类）。见 [预存错误 AC-1](../../dev_docs/error_repairs/预存错误与待处理问题.md) | 永久 |
| R01-003 | `streaming/IncrementalRetry.ts` | 增量重试 + 断点续传，流式领域专用，已与 StreamingCircuitBreaker（utils/withRetry）共存 | 2026-Q3 |
| R01-003 | `core/utils/ErrorHandler.ts` | 内建 while 循环重试，含错误处理管道上下文管理 | 2026-Q3 |
| R01-003 | ~~`core/StartupOptimizer.ts`~~ | 内建 for 循环重试，启动优化器重试逻辑；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-003 | `ai/providers/BaseAIProvider.ts` | 内建 for 循环重试，AI 提供者基础重试 | 2026-Q3 |
| R01-003 | `agent/cli-runner/index.ts` | 内建 for 循环重试，CLI runner 重试逻辑 | 2026-Q3 |
| R01-003 | `performance/CodeOptimizer.ts` | 自建 retry<T>() 函数，代码优化模块重试 | 2026-Q3 |
| R01-003 | ~~`mcp/MCPCompatibilityTester.ts`~~ | 内建 for 循环重试，MCP 兼容性测试重试；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-003 | ~~`agent/chains/AgentChain.ts`~~ | 内建 while 循环重试，Agent 链执行重试；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-003 | ~~`core/node-host/ExecPolicy.ts`~~ | 内建 for 循环重试，执行策略重试；**2026-10-24 已随 `core/node-host/` 删除** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-003 | ~~`remote/RemoteTaskScheduler.ts`~~ | 内建 while 循环重试，远程任务调度重试；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-003 | `chronos/CronSubprocessExecutor.ts` | 内建 for 循环重试（`for (attempt=1; attempt<=config.maxRetries+1)`），子进程执行重试 | 2026-Q3 |
| R01-003 | `agent/remote/RemoteAgentProtocol.ts` | 内建 for 循环重试，远程代理协议重试 | 2026-Q3 |
| R01-003 | ~~`bridge/utils/jwtUtils.ts`~~ | `refreshToken()` 内建递归重试（`retryCount < maxRetries` + setTimeout），Token 刷新重试；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-003 | ~~`chronos/engine/ExecutionEngine.ts`~~ | 内建重试计数检查（`task.retryCount < task.maxRetries`），Cron 执行引擎重试；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R01-003 | `ai/router/SmartRouter.ts` | `executeWithRetry()` AI 路由执行重试 | 2026-Q3 |
| R01-003 | `oauth/services/TokenManager.ts` | `refreshTokenWithRetry()` OAuth Token 刷新重试 | 2026-Q3 |
| R01-003 | `chronos/EnhancedCronTask.ts` | 内建重试策略（`retryCount` + `maxRetries` + `canRetry()`），增强定时任务重试 | 2026-Q3 |
| R01-003 | `tasks/cron/CronScheduler.ts` | `calculateNextRetryTime()` Cron 调度器重试时间计算（**2026-10-24 订正路径**：原写 `chronos/…`，该模块已迁 `tasks/cron/`） | 2026-Q3 |
| R01-003 | `error/context/QuerySource.ts` | `shouldRetryOnError()` 错误重试判定辅助函数，仅含类型字段 + 判定函数，无实际重试循环，误报 | 2026-Q3 |
| R01-003 | `main.ts` | `getOnboardRetryFlagPath()` + `retryCount` 引导重试标记，仅引导流程，无实际重试循环 | 2026-Q3 |
| R01-003 | `ai/router/RetryPolicy.ts` | 重试策略类型定义文件，仅含类型/接口声明，误报 | 2026-Q3 |
| R01-003 | `tasks/LongRunningTaskOrchestrator.ts` | 长任务编排器 `hasRetry` + `retryCount` 状态管理，领域内建重试 | 2026-Q3 |
| R01-003 | `chat/services/ToolExecutionService.ts` | **误报**：`_resolveNonIdempotentRetryReason()` 是「非幂等重试需审批」判定器，`retryBudget.maxRetries` 只是入参；重试本体在 ErrorHandler/withToolTimeout，无自建循环 | ✅ 2026-11-23 |
| R01-003 | `tasks/evolution/sopPlanSource.ts` | **误报**：`step.retryCount` 是读取已落盘计划步骤的**数据字段**，非重试计数 | ✅ 2026-11-23 |
| R01-003 | `tasks/lro/executeRoundGuards.ts` | **误报**：`hasRetry` 是"存在待决策步骤"的领域变量名 + `Pick<… 'retryCount'>` 类型投影，无循环 | ✅ 2026-11-23 |
| R01-003 | `tool-base/toolEffects.ts` | **误报**：`shouldBlindRetryTool()` / `ToolRetryBudget` 是重试**策略输入**（纯函数），重试本体在 ErrorHandler | ✅ 2026-11-23 |
| R01-003 | `query/QueryLogStore.ts` | 领域内建重试：互斥锁内单条 INSERT 的 SQLITE_BUSY 有限重试（3 次、50/100ms 线性退避）。判据为**大小写不敏感**匹配，而 `withRetry.isRetryableError()` 是大小写敏感子串匹配 ⇒ 硬套会改变"是否重试"的判定（不换绿） | ✅ 2026-11-23 |
| R01-005 | ~~`core/flows/doctor-health.ts`~~ | 已修复，registerHealthCheck 代理到 HealthChecker，导出 getHealthChecker()；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~✅~~ **已删除** |
| R01-006 | `config/ConfigManager.ts` | 已添加 `ConfigManager.env()` 统一入口方法 | ✅ |
| R01-006 | NODE_ENV（16 文件/24 处） | 已迁移：SystemContextService、DirectConnectManager、MemorySnapshotService、PerformanceConfig、envUtils、SlowOperationDetector、MonitoringService、DaemonDiagnostics、analytics/config、InstallationTypeDetector、reconciler、Performance、GitContextService、DiagnosticService、MemoryManager、ConfigManager | ✅ |
| R01-006 | 其余 ~262 处 process.env. 使用 | 分散在 ~65 文件中，含系统路径、telemetry 写操作等，计划分批迁移 | 2026-Q3 |
| R01-006 | Provider API Key（7 文件/24 处） | 已迁移：VertexAIProvider、OllamaProvider、AzureOpenAIProvider、BedrockProvider、GrokProvider、MoonshotProvider、BaseAIProvider | ✅ |
| R01-006 | REPL/CLI 入口层（4 文件/18 处） | 已迁移：repl.ts、main.ts、Chat.ts、aiService.ts | ✅ |
| R01-006 | 默认配置 + 同步桥接（2 文件/5 处） | 已迁移：config/types.ts、ProviderSyncService.ts | ✅ |
| R01-006 | 安全配置 + 企业认证（2 文件/24 处） | 已迁移：securityConfig.ts（23 处）、AuthChain.ts（1 处） | ✅ |
| R01-006 | OTEL 遥测层（2 文件/24 处） | 已迁移：instrumentation.ts（23 处）、OTelLogger.ts（1 处）；保留 telemetry 写操作（process.env.OTEL_* = ...） | ✅ |
| R01-006 | 系统路径/运行时常量区（3 文件/8 处） | 已迁移：GatewaySetup.ts（2 处）、LocalHTTPService.ts（3 处）、AppCore.ts（3 处） | ✅ |
| R01-006 | services/ 服务层（15 文件/40 处） | 已迁移：agentMemory.ts（4 处）、api/client.ts（3 处）、analytics/metadata.ts（1 处）、analytics/sink.ts（2 处）、voiceService.ts（1 处）、notifier.ts（1 处）、SessionRecorder.ts（1 处）、sessionMemoryCompact.ts（1 处）、timeBasedMCConfig.ts（1 处）、parseAgent.ts（1 处）、ContentReplacementStore.ts（2 处）、policyLimits/types.ts（5 处）、remoteManagedSettings/types.ts（5 处）、GrowthBookConfig.ts（5 处）、EnhancedMCPConfigManager.ts（1 处） | ✅ |
| R01-006 | commands/ 命令层（10 文件/~29 处） | 已迁移：provider.ts（8 处）、login/index.ts（3 处）、logout/index.ts（1 处）、login/login.ts（2 处）、logout/logout.ts（2 处）、CommandManager.ts（5 处）、Doctor.ts（7 处）、Onboard.ts（4 处）、Memory.ts（2 处）、Cron.ts（1 处） | ✅ |
| R01-006 | promptSuggestion/（5 文件/~25 处） | 已迁移：Analytics.ts（4 处）、PromptSuggestion.ts（3 处）、SuggestionFilter.ts（1 处）、Speculation.ts（10 处）、PromptSuggestionConfig.ts（7 处） | ✅ |
| R01-006 | system/auth/（4 文件/~24 处） | 已迁移：oauthConfig.ts（6 处）、AuthManager.ts（11 处）、CoreOAuthProvider.ts（6 处）、trusted-device.ts（1 处） | ✅ |
| R01-006 | analytics/（3 文件/~16 处） | 已迁移：AnalyticsPersistenceService.ts（2 处）、FirstPartyEventLogger.ts（3 处）、DatadogMetricsClient.ts（11 处） | ✅ |
| R01-006 | ai/（11 文件/~28 处） | 已迁移：LocalAgent.ts（3 处）、OpenAIProvider.ts（1 处）、GoogleProvider.ts（1 处）、DeepSeekProvider.ts（1 处）、AnthropicProvider.ts（1 处）、modelRouter.ts（6 处）、ModelManager.ts（5 处）、thinking.ts（4 处）、AIModelManager.ts（3 处）、EmbeddingManager.ts（1 处）、OpenAIEmbeddingProvider.ts（2 处）。保留写操作：ModelManager.ts 第 327 行 `process.env.Liri_MODEL = defaultModel`、第 337 行 `process.env.Liri_MODEL = resolved` | ✅ |
| R01-006 | cli/（4 文件/~11 处） | 已迁移：index.ts（1 处）、authHandler.ts（8 处）、print.ts（1 处）、utilHandler.ts（1 处）。保留写操作：utilHandler.ts 第 227 行 `process.env.Liri_DEBUG = 'true'`、第 230 行 `delete process.env.Liri_DEBUG` | ✅ |
| R01-006 | plugins/（4 文件/~7 处） | 已迁移：ProviderDiscovery.ts（3 处）、pluginDirectories.ts（2 处）、PluginDiscovery.ts（1 处）、PluginHotloadManager.ts（1 处） | ✅ |
| R01-006 | tools/（6 文件/~6 处） | 已迁移：TeamDeleteTool.ts（1 处）、TeamCreateTool.ts（1 处）、ToolUtils.ts（1 处）、ExpansionTools.ts（1 处）、ForkSubagent.ts（1 处）、toolSearch.ts（1 处） | ✅ |
| R01-006 | agent/（4 文件/~4 处） | 已迁移：trajectory.ts（1 处）、TeamHelper.ts（1 处）、AgentRunner.ts（1 处）、cli-runner/index.ts（1 处） | ✅ |
| R01-006 | oauth/（3 文件/~3 处） | 已迁移：services/OAuthStorage.ts（1 处）、utils/OAuthStorage.ts（1 处）、services/OAuthStartup.ts（1 处） | ✅ |
| R01-006 | performance/（4 文件/~10 处） | 已迁移：StartupProfiler.ts（2 处）、SlowOperationDetector.ts（1 处）、PerformanceConfig.ts（6 处）、MemoryManager.ts（1 处） | ✅ |
| R01-006 | i18n/（1 文件/~3 处） | 已迁移：i18n/index.ts（3 处） | ✅ |
| R01-006 | utils/（11 文件/~30 处） | 已迁移：auth.ts（3 处）、features.ts（2 处）、telemetry.ts（1 处）、debug.ts（3 处）、proxy.ts（5 处）、caCerts.ts（2 处）、mtls.ts（3 处）、deepLink/TerminalLauncher.ts（4 处）、git/GitignoreParser.ts（2 处）、constants/oauth.ts（4 处）、constants/betas.ts（1 处） | ✅ |
| | R01-004 保留例外：ConfigLoader.ts（Object.entries）、StdioTransport.ts（子进程 env 传播）、environmentRuntimeDetector.ts（动态访问）、Doctor.ts（动态访问）、PromptSuggestionConfig.ts（动态 process.env[envKey]）、pyapp.ts（引导入口）、EnhancedMCPConfigManager.ts（Object.entries 遍历） | 无需迁移 | 有意保留 |
| R03-001 | `agent/events/index.ts` | R01-001 治理例外：InternalEventBus（@deprecated） | 2026-Q3 |
| R03-001 | ~~`core/extensibility/EventBus.ts`~~ | R01-001 治理例外：自建 EventBus 包装器；**2026-10-24 核查：全仓已不存在** ⇒ 本行转为历史记录 | ~~2026-Q3~~ **已删除** |
| R03-001 | `voice/VoiceEventBus.ts` | R01-001 治理例外：双工状态管理，待委托到 EventBusImpl | 2026-Q2 |
| R03-001 | `session/lifecycle/SessionLifecycleEventBus.ts` | R01-001 治理例外：通配符 `'*'` 支持，待统一后移除 | 2026-Q2 |
| R03-001 | `streaming/IncrementalRetry.ts` | R01-003 治理例外：增量重试 + 断点续传 | 2026-Q3 |
| R03-001 | `bridge/error/BridgeErrorHandler.ts` | R01-003 治理例外：RetryHandler | 2026-Q3 |
| R03-001 | `query/withRetry.ts` | 误报：仅包含 CannotRetryError 错误类，非重试机制 | 永久 |
| R03-001 | `tokenBudget/ModelContextCache.ts` | R01-004 治理例外：已修复，改用 TTLCache（**2026-10-24 订正路径**：原写 `core/tokenBudget/…`，该文件已在 app 层） | ✅ |
| R03-001 | `core/utils/Performance.ts` | R01-004 治理例外：自建 MemoryCache（大小驱动淘汰） | 2026-Q3 |
| R03-001 | `performance/CacheAndLazyLoading.ts` | R01-004 治理例外：自建 CacheManager（大小+过期管理） | 2026-Q3 |
| R03-001 | `context/ContextCacheService.ts` | R01-004 治理例外：已修复，改用 TTLCache | ✅ |
| R03-001 | `utils/cache.ts` | 标准实现：LRUCache、TTLCache、MemoryCache、PersistentCache、MultiLevelCache、CacheManager | 永久 |
| R03-001 | `utils/withRetry.ts` | R01-003 治理例外：标准 withRetry 工厂函数 | 永久 |
| R03-001 | `utils/fileStateCache.ts` | 工具类缓存，非基础设施 | 永久 |
| R03-001 | `packages/infra/src/runtimeHost/health/DependencyHealthChecker.ts` | 标准健康检查基础设施（P1 由 `core/health/` 随内核去 I/O 迁出；P9 起物理位于 infra 包） | 永久 |
| R03-001 | ~~`core/approval/ApprovalCache.ts`~~ | 标准审批缓存，非自建基础设施；**2026-10-24 已删除**（三重零：0 静态引用 / 0 动态入口 / 0 测试覆盖）⇒ 本行转为历史记录 | ~~永久~~ **已删除** |
| R03-001 | `diagnostics/SystemHealthChecker.ts` | 诊断模块健康检查，标准实现 | 永久 |
| R03-001 | `monitoring/health/HealthChecker.ts` | 监控模块健康检查，标准实现 | 永久 |
| R03-001 | `channels/line/LineChannel.ts` | 误报：UserProfileCache 为私有内联类，非独立基础设施 | 永久 |

## 物理包边界门禁（R9–R28）—— 与本文 R 号的命名空间说明

- **事实源**：`app/scripts/lint-infra-boundary.ts` + `app/scripts/infraBoundaryCore.ts`；
  运行 `bun run lint:infra`（`ci` 链内，**阻断级**）。
- ⚠️ **两套 R 号互不相干**：本文的 `R01–R16` 是**架构合规规则**（文档规则）；
  `lint:infra` 的 `R9–R28` 是**逐包边界检查项编号**（脚本内 `BoundaryRule` 联合类型）。
  两套都出现过 R9–R15，**禁止跨命名空间互相引用**；查某个包的边界结论请直接看脚本输出
  （形如 `--- R28 buddy 物理包边界（packages/buddy）（检查 N 处）---`）。
- **逐包 ESLint 门禁**：每个成包另有 `lint:<pkg>`（当前 20 个：sandbox / channels / query / skills /
  tokenBudget / vfs / compaction / workspaces / docs / plugin-sdk / governance / dream / evals /
  proactive / project / subagent / resourceGovernor / tool / context-engine / buddy），与 `lint:arch` /
  `lint:infra` 同批在 `ci` 链内；`lint:gate-parity` 断言 CI 覆盖（当前 **75 条**：74 覆盖 + 1 豁免）。
- **新增成包时**（下一个可用边界号 **R29**）：`lint-infra-boundary.ts` 加常量 + 扫描块 + report 条目，
  并同批加 `app/eslint.<pkg>.config.js`、`lint:<pkg>` 脚本、`.github/workflows/ci.yml` step 与
  `lint:gate-parity` 期望值；包清单以 `packages/` 实测为准（当前 23 个包）。

---

## R16 工具实现归属（MUST）

### R16-001 [MUST] 工具实现必须下沉 `packages/tool-<domain>`

- **判据**：`app/src/tools` 的一级子目录只能是**装配 / 执行基础设施白名单**，或**显式登记并带理由的例外**（当前仅 `ToolSearchTool`：registry-aware，依赖 live `ToolRegistry` / `toolVisibilityReport` / `toolCategories`）。
- **事实源**：`scripts/lint-architecture.ts` → `APP_TOOL_INFRA_DIRS` / `APP_TOOL_EXCEPTION_DIRS` / `checkAppToolImplementationWhitelist`；由 `bun run lint:arch` 阻断。
- **为什么**：A–J 档与 2026-12-09 的 P1–P4 已把全部工具实现下沉到 `packages/tool-*`；没有门禁时"新工具写回 `app/src/tools`"会再次形成半迁移（本仓已发生过一次）。
- **修法**：新增工具落 `packages/tool-<domain>/src/tool-<domain>/<XxxTool>/`，注册仍留 app 的 `builtinToolRegistry`；确需留 app 的基础设施，同批加入白名单并写明理由。

---

## R17 错误处理出口一致性（MUST）

> 背景（2026-12-12，错误处理统一治理 P1）：[`project_rules.md §1.9`](./project_rules.md) 要求「所有 catch 块必须通过 `handleError()` 统一处理」，非关键路径须标 `@ignore-catch` 并写明原因；但**全仓从未有任何自动检查**。实测 6859 个 catch 中 **1822 个（26.6%）既不处理、也不传播、也不标注**，且该规范只能靠人工自觉 ⇒ 与 R13/R14 等"有门禁的项长期稳定"形成对照。方案与阶段：`dev_docs/20261212/错误处理统一治理-方案-20261212.md`。

### R17-001 [MUST] 每个 catch 块必须有明确出口

- **判据**：catch 块正文（屏蔽注释与字符串/模板字面量后）必须命中**五类之一**：① 统一入口或日志（`handleError` / `handleClientError` / `sendError` / `reportError` / `safeLog` / `logError` / `logger.*` / `console.*` / 前端错误态）；② 显式重抛（`throw` / `reject`）；③ 结构化失败返回（`return { error | success:false | ok:false }`）；④ 本地包装函数（函数体内调用统一入口）；⑤ `@ignore-catch` 注释**且写明原因**。以上皆非 ⇒ **静默吞异常**，合规失败。
- **事实源**：`scripts/lint-error-handling.ts` → `bun run lint:error-handling:check`（已进 `ci` 链与 pre-commit 棘轮门禁，**阻断级**）。
- **棘轮**：只拦**新增**。存量按 `.trae/architecture/error-handling-baseline.json` 逐文件冻结（只登记 `silent>0`，未出现即 0）；`current > baseline` ⇒ `exit 1`。存量下降只**提示**可下调基线，不自动改写（门禁不得自我修改）。
- **fail-closed（AR-3）**：基线缺失 / JSON 或结构非法 / 扫描结果 0 个 catch（扫描根失效）/ 判据自证失败 ⇒ `exit 2`，不得当作通过。
- **误报边界（如实）**：文本级判定，不解析类型。已知漏判：跨文件 helper、类方法包装器、计算属性调用（`handlers[action](err)`）。**新增误报应修判据，不得调高基线绕过**（`coding-standards.md CS06`）；`@ignore-catch` 的"原因是否充分"仍由评审把关，静态门禁只保证"有标注"。
- **合法出口的边界（§7-D3 裁定）**：`logger.warn/info/debug` 属**合法出口**（探测、可选路径、可降级的非关键分支），不得要求全部返工改 `handleError`；但**业务失败路径**（用户请求因该错误未达成）必须走 `handleError`（进 ErrorTracker + 级别映射），不得只用 `logger.warn` 了事。「是否属业务失败路径」由评审把关，静态门禁只判「有没有出口」。
- **与 R14 分工**：R14 管「级别声明 ⇔ 落盘级别」，R17 管「错误**交给谁**」；两者不重叠。

### R17-002 [MUST] 门禁寿命（季度减法）

| 字段 | 值 |
|---|---|
| owner | 错误处理统一治理（P1 门禁） |
| expiresOn | 2027-03-31 |
| retireWhen | 基线静默数归零 且 `@ignore-catch` 均带原因（抽样复核） 且 连续两个发布周期无新增回归 ⇒ 降级为 warning，再一个周期后移除门禁（读数保留） |

到期未续 ⇒ 自动降级为 warning；季度门禁减法须在 `CHANGELOG.md` 写明"覆盖不降"的证据（本门禁移除前需保留等价的测试级断言）。

---

## R18 工具失败归因一致性（MUST）

> 背景（2026-12-12，错误处理统一治理 P3）：`failureKind` 是工具失败分型的**唯一事实源**（`packages/infra/src/utils/toolContract/ToolResult.ts` 的 `TOOL_FAILURE_KINDS`），`classifyTurn()` 靠它区分「安全拦截 / 环境阻塞 / 事实性不存在 / 中止」。缺省时 `buildExecutedToolResultEntry()` 只能兜底成 `tool_error` ⇒ 熔断分型把「环境阻塞」算成「无效轮次」、把「目标不存在」算成「工具故障」（`INV-EC-O2`）。实测（2026-12-12）：114 个工具文件中 53 个返回 `success:false`，其中 **43 个文件零归因**。方案与阶段：`dev_docs/20261212/错误处理统一治理-方案-20261212.md` §4 P3。

### R18-001 [MUST] `success:false` 的对象字面量必须带 `failureKind`

- **判据**：工具实现文件（`packages/tool-<domain>/src` 与 `app/src/tools` 下的 `*Tool.ts(x)`）内，含 `success: false` 的对象字面量必须**在同一字面量内**含 `failureKind`（属性或简写）；`failureKind` 的**字面量取值**必须在 `TOOL_FAILURE_KINDS` 内（越界的自由文本即违规）。
- **豁免**：非 ToolResult 信封的中间载荷（`createToolResult(data, …)` 的 data、驱动/生成器的中间结果类型）须在字面量起始行**上一行**或同段内标注 `@tool-failure-exempt <原因>`；**空原因不算登记**（按零归因处理）。
- **事实源**：`scripts/lint-tool-failure-attribution.ts` → `bun run lint:tool-failure:check`（已进 `ci` 链与 pre-commit 棘轮门禁，**阻断级**）。
- **棘轮**：只拦**新增**。存量按 `.trae/architecture/tool-failure-attribution-baseline.json` 逐文件冻结（只登记零归因 `>0`，未出现即 0）；`current > baseline` ⇒ `exit 1`。存量下降只**提示**可下调基线，不自动改写。
- **fail-closed（AR-3）**：基线缺失 / JSON 或结构非法 / 扫描结果为 0 个工具文件或 0 个失败字面量（扫描根失效）/ 判据自证失败 ⇒ `exit 2`，不得当作通过。
- **误报边界（如实）**：文本级判定，不解析类型。已知边界：`spread`（`{ success:false, ...base }`）不视为已归因；类型位置（`success: false;`）不计入；`failureKind` 取值为变量 / 三元时不做取值校验；**共享 helper**（非 `*Tool` 命名，如 `projectToolGuidance.ts`）不在扫描面内。新增误报应修判据或补 `@tool-failure-exempt` 原因，**不得调高基线绕过**（`coding-standards.md CS06`）。
- **与 R17 / R14 分工**：R17 管「catch 交给谁」，R18 管「工具失败怎么归因」，R14 管「错误级别声明 ⇔ 落盘级别」；三者不重叠。

### R18-002 [MUST] 门禁寿命（季度减法）

| 字段 | 值 |
|---|---|
| owner | 错误处理统一治理（P3 门禁） |
| expiresOn | 2027-03-31 |
| retireWhen | 基线零归因归零 且 `failureKind` 取值越界为 0 且 连续两个发布周期无新增零归因 ⇒ 降级为 warning，再一个周期后移除门禁（读数保留）；移除前须保留等价的测试级断言（`app/tests/gates/toolFailureAttributionGate.test.ts`） |

到期未续 ⇒ 自动降级为 warning；季度门禁减法须在 `CHANGELOG.md` 写明"覆盖不降"的证据。

---

## R19 错误子模块接线状态（MUST）

> 背景（2026-12-12，错误处理统一治理 P4）：`packages/infra/src/error/**` 里存在"**存在但无人用**"的子模块 —— 实测 `APISceneClassifier.classifyAPIScene` / `APIErrorMessages` / `ErrorFormatter` / `SafeLogger` / `ErrorClassifier` 全部零生产消费者（仅经 barrel 转出）；沿此口径扫完整模块，**126 / 162 个导出零引用**，其中 `ErrorIds` 88 个常量、`QuerySource` 整个"按来源决定重试"判定、`network/*` 整棵子树都是死面。危害不是"多几行代码"，而是**双轨**：读者无法从代码判断哪套是权威实现，新增者会顺手再写第三套（`coding-standards.md CS01`）。方案与阶段：`dev_docs/20261212/错误处理统一治理-方案-20261212.md` §4 P4。

### R19-001 [MUST] `error/` 的零消费者导出必须标 `@deprecated`

- **判据**：`packages/infra/src/error/**` 的每个 `export <decl>`，若在**定义文件之外**没有任何标识符引用（排除 barrel 的 `export *` 转出、排除注释与字符串内的提及），则其声明处必须带 `@deprecated`（声明级 JSDoc，或文件头模块级 —— 整模块未接线时用后者），并写明"未接线 + 现役替代 owner + 观察期"。
- **事实源**：`scripts/lint-error-module-consumers.ts` → `bun run lint:error-consumers:check`（已进 `ci` 链与 pre-commit 棘轮门禁，**阻断级**）。
- **棘轮**：只拦**新增**。存量按 `.trae/architecture/error-module-consumers-baseline.json` 逐文件冻结（只登记"零消费者且未标注" `>0`，未出现即 0）。当前存量 **0**：P4 观察期收编的 126 处已按「不删除」条流程退役 15 个文件（2026-12-12），留存的 4 个标准错误类（`FileSystemError` / `ExecutionError` / `APIError` / `TelemetrySafeError`）改标 `@deprecated` 观察 ⇒ 基线为空，任何新增的"写了导出但没人用"即红。
- **fail-closed（AR-3）**：基线缺失 / JSON 或结构非法 / 扫描结果为 0 个模块文件或 0 个导出（扫描根失效）/ 判据自证失败 ⇒ `exit 2`，不得当作通过。
- **误报边界（如实）**：文本级、**标识符级**计数，不解析类型与导入关系。已知边界：① 同名标识符会**互相冒充**（实测 `isSSLError` 在 `app/src` 是布尔变量、`classifyError` 在 `packages/query` 是私有方法名 ⇒ 本门禁把它们记成"消费者"）；② 只有测试引用也算"有消费者"（本门禁不判"生产专用"这一更严口径）；③ `export { a } from '…'` 转出声明不在扫描面内。新增误报应修判据，**不得调高基线绕过**（`coding-standards.md CS06`）。
- **不删除**：标注 ≠ 删除。退役任何一个未接线面仍须走 `code-deletion.md` CD01–CD06（先摘入口 → 观察期确认无运行时消费者 → 独立提交 + 回滚路径）。
- **运行期信号（观察期已结束，2026-12-12）**：P4 曾用 `packages/infra/src/error/utils.ts#warnUnwiredErrorModule`（入口被调时 `process.emitWarning`、进程级去重）回答"谁还在调"；该函数的 5 个调用点**全部位于本次退役的模块内**，故随退役一并删除。现存未接线面只剩 `types.ts` 的 4 个错误类（声明级 `@deprecated`，无统一入口 ⇒ 无需运行期提示）；若将来新增未接线面，仍按本条「先标注 + 观察期」处置，不恢复全局告警函数。

### R19-002 [MUST] 门禁寿命（季度减法）

| 字段 | 值 |
|---|---|
| owner | 错误处理统一治理（P4 门禁） |
| expiresOn | 2027-03-31 |
| retireWhen | `error/` 零消费者导出**全部完成处置**（接线或按 CD01–CD06 退役）且 连续两个发布周期无新增未标注导出 ⇒ 降级为 warning，再一个周期后移除门禁（读数保留）；移除前须保留等价的测试级断言（`app/tests/gates/errorModuleConsumersGate.test.ts`） |

到期未续 ⇒ 自动降级为 warning；季度门禁减法须在 `CHANGELOG.md` 写明"覆盖不降"的证据。

---

## R48 语义单一定义点（MUST）

> 背景（2026-12-13，错误体系归一 P2/P3）：`packages/query/src/query/withRetry.ts` 与
> `packages/infra/src/utils/withRetry.ts` **各有一份** `categorizeAPIError` 与 `RetryableErrorType`
> （后者注释自称「从 query 合并」⇒ 实为复制粘贴）。两份都在编译、都被 import 时，「哪一份是权威」
> 只能靠读注释回答；新增者会顺手写第三份（`coding-standards.md CS01` / `architecture.md` 实现唯一性）。
> **编号说明**：本文档 R 号（架构合规规则）此前至 R19；仓库全局已用到 R47（`lint:infra` 的逐包边界号，
> 与本命名空间互不引用）⇒ 取**全局下一个未用号 R48**，避免与两套既有编号复用。

### R48-001 [MUST] 同一语义概念只允许一个定义点（或显式登记）

- **判据（可证伪）**：扫描 `scripts/lib/sourceRoots.ts` 全部源码根中的 `*.ts` / `*.tsx`，凡命中
  ① `export (async )?function (is|should|can)?(Retryable|Retry)\w*(`；
  ② `export (async )?function classify\w*Error(`；③ `export (async )?function categorize\w*Error(`；
  ④ `export enum \w*Retryable\w*` 的**导出定义**，其 `<仓库相对 POSIX 路径>#<符号名>` 必须出现在
  `scripts/lint-architecture.ts` 的 `SEMANTIC_DEFINITION_WHITELIST`（精确路径 + 一行非空理由）；
  白名单外命中 ⇒ **error**（阻断）。反向判据：文件名匹配 `*ErrorCodes.ts` / `*ErrorTypes.ts` 的模块
  只能纯转出（`export … from` / `export type`），出现 `class` / `enum` / `function` / `const|let|var … =`
  实现体 ⇒ **error**（存量 `MediaErrorCodes.ts` 已按 `ERROR_MODULE_SHELL_EXCEPTIONS` 登记理由）。
- **事实源**：`scripts/lint-architecture.ts` → `checkSemanticSingleDefinitionPoint` /
  `SEMANTIC_DEFINITION_WHITELIST` / `ERROR_MODULE_SHELL_EXCEPTIONS`；由 `bun run lint:arch` 阻断。
- **白名单而非基线**：条目数 = 当前真实定义点数量（**便于审计**：多一条即说明多了一个定义点，
  须给出"为什么是不同语义"）。登记 ≠ 认可重复。**等价性已裁定（2026-12-13）**：`categorizeAPIError` /
  `RetryableErrorType` 以 `packages/infra/src/utils/withRetry.ts` 为**唯一事实源**，query 侧改为
  re-export ⇒ 两条 query 条目已删。同批追加：`isRetryableError` **不再是判据的第二份实现**，改为委托
  `categorizeAPIError`（仅保留 `RetryableError` 直通与 `RetryConfig` 增量白名单）⇒ 重试语义的定义点
  实际收敛为 **1 个**；并集行为由 `app/tests/contract/retryClassificationSnapshot.test.ts` 的
  「收敛不变量」用例钉住。随后新增 **`classifyError(err, { effect })`**（场景化唯一契约入口，
  `categorizeAPIError` 是其 `effect: 'idempotent'` 投影）⇒ 白名单 **12 → 11 条**
  （infra 4 条 + 他域 7 条），实际定义点数 = 条目数。
- **边界（如实）**：本规则**只防「同一语义概念多份实现」**，**不判断分类语义对错** —— status 码表、
  message 子串、重试延迟是否合理**不属**本规则（属评审与 R14 的范围，避免重复治理）；文本级判定，
  不解析类型与导入图，跨文件 helper / 类型别名 / 私有方法（非 `export`）不在扫描面内。
- **修法**：优先复用既有实现（如 `@openliri/infra/utils/withRetry`），旧位置改为 re-export；
  确属不同语义，同批在白名单登记理由，并在输出里能读到"为什么不是同一件事"。
- **AI 自查问句**：我即将写下的这个 `classify*Error` / `is*Retryable*` / `*ErrorCodes` 定义，
  **是不是已有实现的第二份**？如果它和既有实现只差几个常量，我为什么不去改那一份？

### R48-002 [MUST] 门禁寿命（季度减法）

| 字段 | 值 |
|---|---|
| owner | 错误体系归一（语义单一定义点门禁） |
| expiresOn | 2027-03-31 |
| retireWhen | **等价性裁定已完成（2026-12-13）**：`categorizeAPIError` / `RetryableErrorType` 以 `packages/infra/src/utils/withRetry.ts` 为唯一事实源，query 侧已改 re-export ⇒ 两份收敛为 1 份、白名单 10 条 = 实际定义点数；**规则继续保留**，用于挡住新增第 5 套分类器（白名单外定义点一律阻断）。剩余退役判据：连续两个发布周期无新增定义点 ⇒ 降级为 warning，再一个周期后移除门禁（读数保留）；移除前须保留等价的测试级断言（`app/tests/gates/architectureRuleSelfProof.test.ts`） |

到期未续 ⇒ 自动降级为 warning；季度门禁减法须在 `CHANGELOG.md` 写明"覆盖不降"的证据。

---

## R49 视觉能力域边界（MUST）

> 背景（2026-12-25）：视觉能力此前存在工具间直接依赖（`VideoAnalysisTool` → `ImageAnalysisTool`；
> `PdfExtractTool`/`DocInspectTool` → `ImageAnalysisTool`）与云端视觉路由两套实现
> （`ImageAnalysisTool.doVisionAnalysis` / `visionAnalyze`），且 ffmpeg/sharp/Python 模型等可选引擎
> 直接散落在工具层。裁定：视觉是**第一方可插拔能力域（bundled capability pack）**，不是 Skill，
> 也不下沉 kernel/core。完整设计见 `.trae/specs/vision-capability-boundary-20261225.md`。

### R49-001 [MUST] 视觉工具不得互相依赖

- **判据**：`packages/tool-media/src/tool-media/{ImageAnalysisTool,VideoAnalysisTool,PdfExtractTool,DocInspectTool}.ts`
  与 `packages/tool-browser/src/tool-browser/BrowserVisionTool.ts` 之间不得值导入彼此的工具类
  （共享 L2 能力放 `mediaL2.ts`；云端视觉走 `infra/media/vision/cloudVisionService`）。
- **事实源**：`app/tests/tools/visionBoundary.test.ts`（阻断级测试守卫）。

### R49-002 [MUST] 云端视觉模型调用单一实现点

- **判据**：模型路由/provider 专属模型名映射/SVG 栅格化（失败 fail-closed）/图片规范化/空描述守卫，
  **只允许**在 `packages/infra/src/media/vision/cloudVisionService.ts` 实现；工具文件与
  `packages/tool-runtime/src/tool-runtime/visionAnalyze.ts` 不得直接 import
  `runtimePort` / `modelCatalog` / `normalizeVisionImage`，不得直接调用 `.analyzeImage(`。
  `visionAnalyze.ts` 只保留既有公共 API 的薄转出。
- **事实源**：`app/tests/tools/visionBoundary.test.ts`。

### R49-003 [MUST] 视觉引擎为可选外部依赖，统一经适配器与诊断探测

- **判据**：工具文件不得直接 `import 'child_process'` / `import 'sharp'`；sharp/ffmpeg/ffprobe 经
  `infra/media/**` 适配器访问，Python worker/模型经 `tool-runtime` 访问；缺失时业务失败归
  `env_unavailable`（不得拖垮启动）。能力探测统一经 `getVisionCapabilities()`
  （`tool-media/visionDiagnostics.ts` + `infra/media/vision/visionEngines.ts` +
  `tool-runtime/visionCapabilities.ts` + worker `capabilities` RPC）。
- **事实源**：`app/tests/tools/visionBoundary.test.ts`、`app/tests/tools/visionCapabilities.test.ts`、
  `app/tests/tools/visionWorkerProtocol.test.ts`。

### R49-004 [MUST] 模型可见工具沿用现有能力包开关；Skill 不承载执行能力

- **判据**：`image_analysis` ∈ `media_image`（`TOOL_PACK_MEDIA_IMAGE`）；`video_analysis` ∈
  `media_video`（`TOOL_PACK_MEDIA_VIDEO`）；`browser_vision` ∈ `desktop`（`TOOL_PACK_DESKTOP`）；
  关闭对应包后工具不下发给模型。Skill 仅是提示词模板，不得实现视觉执行/引擎调用。
- **事实源**：`app/src/tools/toolCategories.ts` + `app/tests/tools/visionBoundary.test.ts`。

## R50 语音能力域边界（MUST）

> 背景（2026-12-25）：语音是**第一方可选能力域（bundled capability pack）**，不是 Skill，
> 也不下沉 kernel/core。工具、HTTP、CLI、配置通过公开门面或组合根使用语音能力。

### R50-001 [MUST] 工具层只依赖语音公开门面

- **判据**：`packages/tool-media/src/tool-media/{TTSTool,VoiceInputTool,audioSegmenter,CameraTool}` 不得深度 import
  `@openliri/service/services/voice/services/*` 或 `@openliri/service/voice/*`；仅允许公开门面
  `@openliri/service/voice` / `@openliri/service/services/voice`。
- **事实源**：`app/tests/voice/voiceBoundary.test.ts`。

### R50-002 [MUST] 语音实现不得反向依赖应用层

- **判据**：`packages/service/src/services/voice/**` 与 `packages/service/src/voice/**` 不得 import `app/src/**`；
  路由/命令/组合根负责装配语音能力。
- **事实源**：`app/tests/voice/voiceBoundary.test.ts`。

---

## 规则版本

| 项目 | 值 |
|------|-----|
| 版本 | 1.12.0 |
| 创建 | 2026-06-09 |
| 更新 | 2027-01-02 — **R09 状态机默认化与门禁扩展（SM-0…SM-5）**：R09-006 扩面覆盖 `export type *Status/*State = 字面量联合` 并把 `client/src/**` 纳入扫描面；存量 142 条类型联合按 `category/owner` 分类（`to-migrate` 带 P1/P2+到期）；新增豁免棘轮基线 `.trae/architecture/state-machine-allowlist-baseline.json`；Connection 域 `BridgeStateStore` 接入统一 `StateMachine` + 目录 + `StateMachineRegistry`、`connectionMonitor` 补登记；新增 [状态机新域清单](../docs/state-machine-new-domain-checklist.md) 与 PR 模板检查项；R09-001/006 条文同步 |
| 更新 | 2027-01-02 — **R09 P1 `to-migrate` 批次收口**：`CapabilityPackState` / `ChannelSessionStatus` / `VoiceSessionState` / `MCPClientState` / `StageStatus` 迁移到 `StateMachine` + 目录 + `StateMachineRegistry`（含转移表与非法迁移 fail-fast 测试）；`BackgroundTaskStatus` 证明为 `TaskStatus` 兼容派生词汇（`derived-vocabulary`）；豁免清单 188→181（`to-migrate` 39→33，P1=0 / P2=33）；目录 24→29 台；`lint:arch` / `lint:state-ratchet` / `state-governance-report --check` 通过 |
| 更新 | 2027-01-02 — **R09 P2 批次 1**：新增 7 台目录条目（`dshRuntime` / `bridgePoll` / `bridgeHeartbeat` / `bridgeWebSocket` / `wakeWordEngine` / `audioPlayer` / `knowledgeScheduler`，均含转移表 + 实例注册 Registry + 规则/目录测试）；3 条 `derived-vocabulary`（`WorkItemStatus`@phases、`DshCompatRuntimeState`、`BackgroundTaskStatus`）与 3 条 `protocol-contract`（工作区实体状态）证据降类；豁免清单 181→174（`to-migrate` 33→21，全部 P2）；目录 29→36 台；`lint:arch` 0 错 / `lint:state-ratchet` ✅ / `state-governance-report --check` ✅ |
| 更新 | 2027-01-02 — **R09 P2 批次 2（收口）**：剩余 21 条 `to-migrate` 全部登记目录（目录 36→57 台，均含导出转移表锚点与运行规则/目录测试；`WorkbenchExtensionState` / `CliState` 额外接入 `StateMachine` 实例与 Registry）；豁免清单 174→153（**`to-migrate` 归零**，仅余已分类豁免/派生/协议词汇；type-union 109）；状态字面量基线随新词汇 `--reason` 重生成（92 值 / 3303 对 / 幽灵 0）；`lint:arch` 0 错 / `lint:state-ratchet` ✅ / `state-governance-report --check` ✅（57 台 + 边界 9、持久化 20/20 对账、审计 56/56） |
| 更新 | 2026-12-25 — 新增 **R49 视觉能力域边界**（视觉=第一方可插拔能力域，不是 Skill/内核；工具间禁止互相依赖；云端视觉单一实现点 `infra/media/vision/cloudVisionService.ts`；可选引擎经适配器+`getVisionCapabilities()` 诊断；沿用现有能力包开关；守门 `app/tests/tools/visionBoundary.test.ts`） |
| 更新 | 2026-12-13 — **场景化分类契约**：新增 `classifyError(err, { effect: 'idempotent' \| 'at-most-once' })`（四轴：Cause / Disposition / Severity / Effect），`categorizeAPIError` 改为其 `idempotent` 投影、query 重试循环显式声明场景；`at-most-once` 仅对 `STALE_CONNECTION` / `TIMEOUT`（请求可能已发出）收口为 `fail`，`CONNECTION_ERROR` 仍可重试；R48 白名单 +1 |
| 更新 | 2026-12-17 — **门禁数值同步（防文档漂移）**：实测 `lint:infra` 报「合规（R1–R47）」、`lint:gate-parity` 报「78 条（CI 覆盖 77 + 登记豁免 1）」⇒ 订正 §R06 检查覆盖行的旧值（R1–R34 / 75 条），并同步 `AGENTS.md` 的「75 条 → 78 条」「R1–R34 → R1–R47」「规则文件 17 → 18」「执行契约 18 → 19 条」 |
| 更新 | 2026-12-13 — **重试判据收敛**：`isRetryableError` 改为委托 `categorizeAPIError`（重试语义由 2 个定义点收敛为 1 个）；`categorizeAPIError` 补齐 502/504/408、`ETIMEDOUT`/`EAI_AGAIN`/`ENETUNREACH` 与 `socket hang up`/`failed to fetch` 文案兜底，并让结构化状态码先于文案（并集判定，只增不减）；表征快照 10→16 fixture / 30→48 行 |
| 更新 | 2026-12-13 — 新增 **R48 语义单一定义点**（重试判定 / 错误分型 / 可重试枚举的导出定义点须在白名单内；`*ErrorCodes.ts` / `*ErrorTypes.ts` 只允许纯转出；`lint:arch` 阻断级；只防"多份实现"，不判分类语义对错） |
| 更新 | 2026-12-12 — 新增 **R19 错误子模块接线状态**（`error/` 零消费者导出必须标 `@deprecated`；`lint:error-consumers:check` 进 `ci` / pre-commit；存量 126 处全部标注、基线归零） |
| 更新 | 2026-12-12 — 新增 **R18 工具失败归因一致性**（`success:false` ⇒ 必带 `failureKind`；`@tool-failure-exempt` 豁免须写明原因；`lint:tool-failure:check` 进 `ci` / pre-commit；存量零归因 43 文件 → 0） |
| 更新 | 2026-12-12 — 新增 **R17 错误处理出口一致性**（catch 五类出口 + 基线棘轮 + fail-closed；`lint:error-handling:check` 进 `ci` / pre-commit；存量静默 1822 冻结） |
| 更新 | 2026-12-09 — 新增 **R16-001 工具实现必须下沉 `packages/tool-<domain>`**（工具层拆包扫尾 P5；`lint:arch` 阻断级；`app/src/tools` 仅保留基础设施白名单 + `ToolSearchTool` 显式例外） |
| 更新 | 2026-11-14 — 补「物理包边界门禁（R9–R28）」命名空间说明（与本文 R 号互不引用；事实源 `lint:infra`，当前 20 条 `lint:<pkg>`、`ci` 75 条）；订正 `evals` 与 `error/handleError` 的物理路径（迁包后分别在 `packages/evals` / `packages/infra`）；检查覆盖口径改为实测门禁数 |
| 更新 | 2026-10-12 — 新增 **R09-006 状态机定义必须登记（编译期硬门禁，error）**（状态机规范管理方案 阶段 1.4；配套 `lint:arch` → R09-006 + 显式豁免清单 `scripts/state-machine-allowlist.json`；实测未登记枚举/状态数组 ⇒ 门禁红、构建阻断） |
| 更新 | 2026-09-25 — 新增 **R14 错误级别声明与落盘一致性**（全表穷尽往返断言，`bun test tests/error/errorLogLevel.test.ts` 阻断级；背景见台账附带发现 12 与待办 ⑬） |
| 更新 | 2026-09-25 — 新增 **R13 定时器生命周期**（R13-001 模块顶层 `setInterval` 必须 unref，`bun run lint:unref` 阻断级并入 `ci`；R13-002 存量 149 处收敛清单）；背景见台账附带发现 7，与既有 `lint:exit` 互补（治标 vs 治本） |
| 更新 | 2026-08-10 — 新增 R08 后台任务可观测性（R08-001 跨重启状态持久化 / R08-002 四类事件日志 / R08-003 接入运行状况面板） |
| 来源 | 六轮双轨制扫描 + 实现模式深度分析 + 架构暴胀分析与收敛规范 |
| 配套 | `scripts/lint-architecture.ts` / `dev_docs/20260809/架构治理断链分析与长效治理机制.md` |