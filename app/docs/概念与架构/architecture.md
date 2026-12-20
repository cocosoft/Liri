# 系统架构

## 整体架构（六层 · 与 `lint:arch` 同一口径）

> 下面这张图与门禁**同一套词汇**：层的名字、顺序与依赖方向都来自
> `scripts/modules-to-layers.json`（`layerOrder` + `allowedDependencies`）。
> `bun run lint:arch` 报出「service → ui 反向依赖」时，可直接在下图找到对应的两层。
>
> **依赖只允许向下**（右侧列即该层允许 import 的层；表内无的依赖一律视为违规）：

```mermaid
graph TB
    subgraph entry["entry（入口）"]
        entrypoints[entrypoints / bootstrap / main.ts / pyapp.ts / scripts]
    end

    subgraph ui["ui（用户界面）"]
        ink[ink 渲染引擎 / components / cli / vim / keybindings]
    end

    subgraph app["app（应用语义）"]
        tools[tools 工具面 / ToolRegistry]
        chat[chat 对话编排]
        query[query · TAOR 循环]
        agent[agent / tasks / skills / plugins]
        ctx[context / tokenBudget / compaction]
        sandbox[sandbox / vfs / modules]
    end

    subgraph service["service（服务编排）"]
        session[session 会话]
        channels[channels 通道]
        infraHttp[infrastructure HTTP / runtime CoreAPI]
        mcp[mcp / bridge / streaming / voice]
    end

    subgraph infra["infra（基础设施）"]
        config[config / environment / external·SQLite]
        monitoring[monitoring / diagnostics / trace-recording]
        security[security / permission]
        storage[memory / cache / state / utils / constants]
    end

    subgraph core["core（内核 @openliri/kernel）"]
        kernel[packages/kernel · SPI / DI / identity / 纯工具]
    end

    entry --> ui
    ui --> app
    app --> service
    service --> infra
    infra --> core

    entry -.->|可直达任意层| core
    ui -.-> service
    ui -.-> infra
    ui -.-> core
    app -.-> infra
    app -.-> core
    service -.-> core
```

**各层允许的 import 边界**（照抄 `allowedDependencies`，改动须先改该 JSON）：

| 层 | 允许依赖 | 典型内容 |
|---|---|---|
| `entry` | entry, ui, app, service, infra, core | 进程入口、启动引导、脚手架脚本 |
| `ui` | ui, app, service, infra, core | Ink/CLI 渲染、组件、键位 |
| `app` | app, service, infra, core | 对话编排、TAOR、工具、任务、Agent |
| `service` | service, infra, core | 会话、通道、HTTP/运行时 API、MCP |
| `infra` | infra, core | 配置、日志、安全、存储与驱动适配 |
| `core` | core | 内核契约（SPI/DI/identity）与零依赖工具 |

## 技术栈

| 层级 | 技术 |
|------|------|
| **运行时** | Bun（必需） |
| **语言** | TypeScript（`app/src` + `packages/*/src` + `client/src`，模块口径见 [STATUS.md](../../../STATUS.md)）+ Rust（`app/native` 原生模块） |
| **终端 UI** | React + Ink |
| **AI 接口** | DeepSeek API（默认），支持多 Provider 切换（OpenAI、Gemini 等） |
| **协议层** | ACP（Agent Communication Protocol）+ MCP + LSP |
| **安全** | AST 级命令分析、细粒度权限控制、安全审计、Docker 沙箱 |
| **可观测性** | OpenTelemetry（Tracing + Metrics）、结构化日志、告警体系 |
| **存储** | SQLite + FTS5 全文搜索、文件系统持久化、缓存层 |
| **原生模块** | Rust（Bash AST 解析、安全分析、压缩） |

## 启动架构（T0–T3）

应用采用四阶段分层启动，核心功能先就绪、重型模块延迟加载：

```mermaid
flowchart TD
    T0["T0 · 并行预读取<br/>MDM / Keychain（不阻塞主链）"] --> T1["T1 · 模块系统初始化<br/>仅 CRITICAL 模块"]
    T1 --> T2["T2 · 模式分发<br/>REPL / MCP / Daemon / Test / Healthcheck"]
    T2 --> T3["T3 · 后台批次加载<br/>DEFERRED 模块；ON_DEMAND 首次请求时按需加载"]
```

模块按优先级分三级（`LazyModuleStrategy`）：**CRITICAL** 在 T1 初始化、**DEFERRED** 在 T3
批量加载、**ON_DEMAND** 首次访问时加载。新增 CRITICAL 必须写清触发理由 —— 由
`bun run lint:critical-modules` 的棘轮守住（只减不增）。

## 改动落点速查（改代码前先定位落点）

| 我要改的东西 | 该放哪一层 | 先看哪里 |
|---|---|---|
| 新增一个工具 | app | [最小可行贡献 · A](../../../CONTRIBUTING.md) + `tools/toolCategories.ts` |
| 新增一条 HTTP 路由 | service | `infrastructure/http/handlers/` + `.trae/docs/api-spec.md` |
| 新增一个消息通道 | service | `channels/ChannelCatalog.ts` + `channels/routing/` |
| 新增内核契约/机制（零 I/O） | core | `packages/kernel/src/core/README.md` |
| 新增目录/环境解析 | infra | `environment/paths.ts`（唯一路径入口） |
| 新增会话存储实现 | service + infra | `session/storage/` + `external/` |

## 架构原则

### 模块化

所有功能以模块形式组织，通过依赖注入容器管理：

- 模块间通过接口通信
- 依赖显式声明
- 支持模块热替换

### 事件驱动

使用事件总线进行模块间通信：

- 解耦消息发送者和接收者
- 支持异步处理
- 可扩展的监听器链

### 安全优先

多层次安全控制：

- 治理策略控制工具权限
- 沙箱隔离执行环境
- 审计日志记录所有操作
- 内容安全过滤

## 数据流

```mermaid
sequenceDiagram
    participant User as 用户
    participant Channel as 渠道适配器
    participant Gateway as 网关
    participant Coord as Coordinator
    participant Agent as Agent
    participant Tools as 工具系统
    
    User->>Channel: 用户输入
    Channel->>Gateway: 转发请求
    Gateway->>Coord: 分发处理
    Coord->>Agent: 调用 Agent
    Agent->>Tools: 选择并执行工具
    Tools-->>Agent: 返回结果
    Agent-->>Coord: 整合响应
    Coord-->>Gateway: 返回处理结果
    Gateway-->>Channel: 包装响应
    Channel-->>User: 展示给用户
```


