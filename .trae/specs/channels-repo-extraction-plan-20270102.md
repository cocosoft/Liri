# 渠道模块独立化与插件化实施方案（openliri/liri-channels）

- **状态**：📋 方案待评审 v2（2027-01-02）；本轮只更新方案，不改代码
- **目标更新（v2）**：
  1. **轻量化 Liri 内核**：渠道实现、平台适配器、渠道专属 SPI/feature flag/事件从 Liri 仓库与内核中移出，默认不进入 Liri core 构建；
  2. **渠道成为宿主无关的第三方插件包**：既能被 DSH 这类 Cordis 插件宿主安装/加载，也能被 Liri 使用；
  3. **归入 openliri 组织独立维护**：仓库形态对齐 `openliri/liri-office-mcp`（独立仓库、Bun workspace、CI/Release、按版本被 Liri 消费）。
- **分析对象**：`packages/channels`（`@openliri/channels`）、`packages/kernel` 中的渠道专属契约，以及 `app/src` / 其他 `packages/*` 的消费与装配面。
- **关联规范/先例**：`.trae/specs/channels-plugin-extraction-precondition.md`、`.trae/specs/module-extraction-to-packages.md`、`../liri-office-mcp`、`../liri-dsh-plugin`。

---

## 1. 结论

**剥离方向成立，但必须按“宿主无关核心 + 宿主适配器”拆分，不能把现有 `packages/channels` 整包原样复制到新仓库。**

| 目标 | 结论 |
|---|---|
| 单仓内与 `app/src` 解耦 | ✅ 已成立（包内非自引用 `@modules/*` 为 0） |
| 直接整包搬仓即可独立构建 | ❌ 不成立：仍依赖 `@openliri/infra`/`@openliri/kernel`/`@shared/*` 源码路径，且 Liri 内核里还有渠道专属契约 |
| 拆成宿主无关核心 + DSH 插件 + Liri 适配器后独立建仓 | ✅ **推荐方案** |
| 轻量化 Liri 内核 | ✅ 可行，必须同时清理 `packages/kernel` 的渠道专属内容，并移除 Liri 对渠道源码/构建变体的静态依赖 |

**推荐目标仓库**：`openliri/liri-channels`（命名沿用 `liri-office-mcp` 的 `liri-*` 约定）。

**推荐包拆分**：

| 包 | 角色 | 是否依赖 Liri 私有包 |
|---|---|---|
| `@openliri/channels` | 宿主无关核心：契约、运行时、注册表/目录、配置 schema、去重/限流/配对策略、26 组平台适配器与传输基础能力 | **否**（终态） |
| `@openliri/channels-liri` | Liri 集成层：Liri 入站路由、会话/执行/Inbox/文件/预算/移动端/追踪/监控等业务适配，全部通过注入端口工作 | **否**（Liri 能力由 Liri app 注入实现） |
| `@openliri/channels-dsh` | DSH Cordis 插件 bundle：DSH manifest/patch、`apply(ctx, config)`、DSH 宿主端口适配（agent/session/credentials/config） | **否**（只依赖 DSH 公开服务与 peer 包） |

Liri 仓库最终只保留：**端口实现（薄）、HTTP/CLI/UI 表面、插件装载/生命周期接线**。渠道协议、适配器与大部分渠道业务逻辑迁入 `openliri/liri-channels`。

> 与上一版差异：上一版把“整包迁为 Liri 卫星仓（L1）”作为推荐；本次目标明确要求 DSH 类第三方插件与轻量化内核，因此升级为 **宿主无关核心（L2）+ 双宿主适配器**，不再把 `@openliri/infra`/`@openliri/kernel` 作为渠道包的终态依赖。

---

## 2. 现状证据与阻塞项（2027-01-02 实测）

### 2.1 包体与依赖

- `packages/channels`：**294 个非测试 `.ts` 文件 / 50,247 行**，27 个通道目录（含 `mobile` 网关；26 组平台适配器）。
- 包内依赖：
  - `@openliri/infra/*`：94 文件 / 222 次；其中值导入 92 文件 / 217 次；
  - `@openliri/kernel/*`：21 文件 / 27 次；其中值导入 17 文件 / 21 次；
  - `@shared/*`：10 文件 / 16 次，含 1 个值导入（`@shared/ownership`）；
  - 外部运行期依赖：`@opentelemetry/api`、`@larksuiteoapi/node-sdk`、`dingtalk-stream`、`bun:bundle`；
  - 自引用 `@modules/channels/*`：177 文件 / 681 次；
  - 非自引用 `@modules/*`（`app/src`）：**0**。
- 包本身 `private: true`，`exports` 直接导出 `.ts`，无独立 build/test/publish；Liri 中留有 100 个 `app/tests/channels` 测试文件 + 关联测试（共 101 个 `.test.ts` 与 1 个辅助文件）以及 18 篇渠道文档。

### 2.2 Liri 内核中的渠道专属内容（轻量化必清）

`packages/kernel` 并非零渠道耦合，至少包括：

| 位置 | 内容 | 处理方向 |
|---|---|---|
| `packages/kernel/src/core/featureFlags.ts` | `FEATURE_CHANNELS`、`FEATURE_CHANNEL_*`、`CHANNEL_QUESTION_ANSWER`、`CHANNEL_TOOL_POLICY`、`CHANNEL_INBOUND_ALERTS`、`CHANNEL_OUTBOUND_ALERTS`，以及被 Liri chat 读取的 `CHANNEL_UNTRUSTED_TAINT` | 渠道开关迁入渠道包/宿主配置；`UNTRUSTED_ORIGIN_TAINT` 泛化为 Liri 安全策略并移出渠道命名 |
| `packages/kernel/src/core/events/EventBus.ts` | `CHANNEL_CRITICAL_ERROR` / `CHANNEL_MESSAGE_RECEIVED` / `CHANNEL_CONNECTED_COUNT_CHANGED` 事件常量 | 迁入渠道包或宿主事件端口；kernel 不声明渠道事件 |
| `packages/kernel/src/core/spi/GatewayService.ts` | `IOutboundGatewayPort` 及 DTO | 迁入 `@openliri/channels` 宿主契约或 `channels-liri`；更新 `spiWiringCore.ts` |
| `packages/kernel/src/core/spi/InboundGatewayService.ts` | `IInboundGatewayPort` 及 DTO | 同上 |
| `packages/kernel/src/core/endpoints.ts` | `DEFAULT_WECHAT_BOT_ENDPOINT` | 迁入渠道常量；kernel 只保留通用基础设施/模型供应商端点 |
| `packages/kernel/src/core/SessionSpanTracer.ts` | `CHANNEL: 'Liri.channel'` | 渠道侧经 telemetry 端口自行定义 span 类别 |
| `scripts/lint-kernel-purity.ts` | 现有 kernel 纯度门禁 | 增加“kernel 不得出现渠道专属符号/导入”的规则 |

### 2.3 Liri 宿主消费面

- 外部消费文件 **136** / 导入 **268**：
  - `app/src` 25 文件：入口、HTTP handlers、CLI/命令、bootstrap、tasks、chat/ai；
  - 其他 6 个包 9 文件：`service`（4）、`tool-session`（2）、`auto-reply`、`proactive`、`office`、`office-mail`（各 1）；
  - 测试 102 文件（101 个 `.test.ts` + 1 个辅助文件）。
- 已有可复用解耦成果：
  - `runtimePorts.ts`（CoreAPI 推送注入）；
  - `servicePorts.ts`（execution/inbox/files 推送注入）；
  - `ChannelCatalog` 单一事实源 + 惰性加载；
  - `ChannelBootstrapper` 已支持按通道工厂注册插件通道。
- 仍需处理的宿主耦合：SQLite `app.db` 的 `channel_configs`/去重/追踪/告警表、`resolvePyappHome()`/`resolveDataDir()`/`resolvePairingsDir()` 路径、密钥文件与加密、`configManager.env()`、身份作用域、附件路径守卫、日志脱敏、OTel 追踪、`bun:bundle` 构建裁剪。

### 2.4 DSH 插件形态（已核对本机安装版文档）

DSH 插件事实（来自本机安装版 `dsh-doc` 参考与本机 `liri-dsh-plugin` 先例）：

- 插件包通过 `package.json` 的 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` 声明 bundle；
- `cordis.patch.yml` 用 `insert:` 插入插件行（`id` / `name` / `config`）；
- Host 插件导出 `apply(ctx, config)` + 可选 `inject`/`Config`（或导出 Service class），注册副作用放在 `ctx.effect` / `ctx.on` 中并返回清理函数；
- 配置通过 `Config` schema / config editor 管理；密钥通过 `ctx.credentials` 记录，不写入配置；插件不直接改写用户 profile 的 `cordis.patch.yml`；
- DSH Agent 公开 API：`ctx.agents.create(...)` / `resume(...)` / `get(...)`，`handle.agent.followup/steer/cancel/whenIdle`；流式与对话结果可通过 `agent/assistant-stream`、`assistant/message` 等事件观察；
- DSH 插件安装由 `@deepseek-ai/dsh-plugin-manager` 管理，安装时会校验 bundle 声明、Host 平台与 peer/`engines.dsh` 兼容性；
- `@openliri/dsh-plugin`（`../liri-dsh-plugin`）已给出可复用的 bundle 工程模板：peerDependencies、`cordis.patch.yml`、locale、docs、构建脚本与 manifest 测试。

**DSH 约束带来的设计结论**：渠道核心不能依赖 Liri 的 `infra`/`kernel`；DSH 宿主适配必须通过 DSH 的 agent/session/credentials/storage 服务实现宿主端口，不能把 Liri 的 `app.db`、CoreAPI 或 `configManager` 带进 DSH。

---

## 3. 目标架构

### 3.1 仓库布局（`openliri/liri-channels`）

```text
openliri/liri-channels/
├─ package.json                  # Bun workspaces（root private）
├─ bun.lock
├─ tsconfig.json
├─ README.md / LICENSE / CHANGELOG.md
├─ packages/
│  ├─ channels/                  # @openliri/channels
│  │  └─ src/
│  │     ├─ contracts/           # 宿主契约、通道插件契约、消息/DTO/错误
│  │     ├─ runtime/             # ChannelRuntime、启动/停止、注册、事件、目录
│  │     ├─ adapters/            # 26 组平台适配器（子路径导出 + 惰性加载）
│  │     ├─ config/              # config schema / 元数据
│  │     ├─ policy/              # DM 策略、配对、工具策略（可注入）
│  │     ├─ delivery/            # 目标、格式、序列化、投递路由（通用部分）
│  │     ├─ routing/             # 去重、限流、帧校验、附件策略（通用部分）
│  │     ├─ store/               # 存储接口 + 默认轻量实现（可选 JSON/内存）
│  │     └─ secrets/             # 凭据接口与加密辅助（密钥由宿主提供）
│  ├─ channels-liri/             # @openliri/channels-liri
│  │  └─ src/                    # Liri 入站路由/会话/执行/Inbox/预算/监控/移动端适配
│  └─ channels-dsh/              # @openliri/channels-dsh
│     ├─ package.json            # dsh.bundle.patch、peerDependencies、files
│     ├─ cordis.patch.yml
│     ├─ locale/{en,zh}.json
│     ├─ docs/DETAIL.md
│     ├─ icon.svg
│     └─ src/index.ts            # apply(ctx, config)、DshHostPort、Config
├─ tests/                        # 独立测试（含插件 manifest、端到端桩）
├─ scripts/                      # build / smoke / clean-consumer
└─ .github/workflows/
   ├─ ci.yml                     # typecheck + test + build + clean pack/install + dsh manifest
   └─ release.yml                # npm/GitHub Packages + GitHub Release
```

### 3.2 包职责边界（按现有目录映射）

| 现有 `channels` 内容 | 目标归属 | 说明 |
|---|---|---|
| `types/IChannel.ts`、`base/`、`accounts/`、`ChannelCatalog.ts`、`config-metadata.ts`、`constants.ts`、`platform/` | `@openliri/channels` | 通道插件契约、目录、配置元数据与适配器基础 |
| 27 个平台目录（`telegram`/`discord`/`qq`/`feishu`/`wecom`/`wechat`/`slack`/`email`/…/`mobile` 视宿主能力拆出） | `@openliri/channels/adapters/*` | 只依赖通用契约与公共 SDK；平台专属逻辑留在各自适配器 |
| `routing/attachmentPolicy`、`channelErrorClass`、`contentDedup`、`messageFrameValidation`、`rateLimiter`、`messageSplitter`、`deliveryFormatters`、`DeliveryTarget` | `@openliri/channels` | 通用传输/路由基础；路径/配置/日志走端口 |
| `policy/`（DM、配对）、`secrets/`（接口/加密逻辑）、`dedup/`（通用去重） | `@openliri/channels`（存储走 `ChannelStorePort`） | 不直接绑定 Liri SQLite/路径 |
| `DeliveryRouter`、`settings/bootstrap` 的通用注册启动部分 | `@openliri/channels`（宿主可注入 store/logger） | 与平台适配器解耦，保留降级链语义 |
| `routing/messageRouter`、`session/ChannelSessionManager.ts`、`turn/TurnManager.ts`、`MessageMirrorService.ts`、`RuntimeFooterFactory.ts`、`GatewaySessionTracer.ts`、`bridge/*`（Inbox 审批/预算缓解/回复）、`mobile/*`（设备配对/网关）、`monitoring/*`（追踪/死信/告警状态）、`log/*`、`cache/*` 的 Liri 路径/SQLite 绑定部分 | `@openliri/channels-liri` | Liri 业务语义与持久化语义；通过 `LiriChannelHostPorts` 调用 Liri CoreAPI/服务/DB/安全能力 |
| `toolPolicy.ts`、`dmPolicyFallback.ts`、`routing/textApproval.ts` 中等可复用策略 | 通用部分进 `@openliri/channels`，Liri 安全判定与不可信来源 taint 留在 Liri | Liri 的工具权限/安全策略不能被渠道包绕过；DSH 侧使用 DSH 自己的权限/审批 |
| `runtimePorts.ts` / `servicePorts.ts` 的**接口** | `@openliri/channels/contracts`（泛化为 `ChannelHostPort` 子端口） | Liri 现有实现迁移为 Liri app 侧端口实现 |

> 说明：`mobile` 是 Liri 特有的设备配对/网关能力，DSH 没有强制要求；可放 `channels-liri`，核心仅保留可复用的配对/令牌原语。

### 3.3 核心宿主契约（`@openliri/channels/contracts`）

核心不 import Liri/DSH，而是接收一个由宿主实现的 `ChannelHostPort`。建议最小分端口（后续按实际调用收敛，不预先造 1:1 包装）：

```ts
export interface ChannelHostPort {
  conversation: ChannelConversationPort;
  store: ChannelStorePort;          // config / pairing / dedup / secrets / traces（按宿主能力提供）
  credentials: ChannelCredentialPort;
  config: ChannelConfigPort;        // env / 插件配置读取
  identity: ChannelIdentityPort;    // owner / tenant 作用域
  security: ChannelSecurityPort;    // 附件路径校验、脱敏、访问控制
  telemetry?: ChannelTelemetryPort; // 日志/指标/追踪（缺省 no-op）
}

export interface ChannelConversationPort {
  submit(input: ChannelInboundTurn): AsyncIterable<ChannelTurnEvent>;
  cancel?(conversationKey: string, reason?: string): Promise<void>;
  resolveInteraction?(
    questionId: string,
    answers: string[],
    conversationKey?: string
  ): Promise<boolean>;
}
```

- `ChannelInboundTurn` / `ChannelTurnEvent` / `ChannelInboundMessage` / `ChannelDelivery` 定义在核心契约中，供适配器、Liri 适配器、DSH 适配器与三方插件共同使用。
- 平台适配器复用现有 `IChannelPlugin` 形态（meta / capabilities / config / lifecycle / outbound / security / pairing），避免第三方适配器作者重新学习一套接口。
- 核心运行时提供：
  - `createChannelRuntime({ host, adapters, config })` → `start()` / `stop()` / `getFacade()`；
  - `ChannelFacade` 暴露给宿主的注册、目录、健康、发送、配置/凭据、诊断等操作；
  - 通过 `ChannelCatalog` 按需懒加载平台适配器，**不使用 `bun:bundle` feature 裁剪**；改为子路径导出 + 动态 `import()`，由宿主决定安装/启用哪些适配器。

### 3.4 关键改动：移除对 `infra`/`kernel`/`@shared` 的直接依赖

| 现有依赖 | 新实现 |
|---|---|
| `@openliri/infra/monitoring`（日志/指标/OTel） | `ChannelLoggerPort` + 可选 `ChannelTelemetryPort`；默认 no-op/console 实现；Liri 注入原 logger/OTel，DSH 注入 DSH 日志或默认实现 |
| `@openliri/infra/error`、`handleError` | 渠道包自有 `ChannelError` 分类（或标准 Error + code）；宿主适配层映射到 Liri `AppError`/`handleError` 或 DSH 错误 |
| `configManager` | `ChannelConfigPort`（宿主配置/env 注入）；渠道配置存储走 `ChannelStorePort` |
| `resolvePyappHome/DataDir/DataSubDir/DbPath/PairingsDir` | `ChannelStorePort` 的路径/存储实现由宿主提供；核心不调用 Liri 路径函数 |
| `Database`（`@openliri/infra/external`）与各 SQLite store | 核心只定义 store 接口；Liri 实现原 `app.db` 表与语义，DSH 用 DSH storage/JSON 适配；可提供轻量 JSON 默认实现用于独立测试 |
| `validateDeliveryAttachmentPath`、脱敏中间件、签名/安全工具 | `ChannelSecurityPort`；Liri 注入既有安全实现，DSH 使用 DSH workspace/sandbox 约束 |
| `EventBus` / `ChannelEventBus` | 核心定义最小 `ChannelEventSink` / 内部事件分发；Liri 桥接其全局事件总线时通过宿主事件端口；kernel 不再声明渠道事件 |
| `requestScope` / `DependencyRegistry` / `bootstrap` | `ChannelIdentityPort` + 构造注入；不在核心使用 Liri DI 容器 |
| `@openliri/kernel` 常量/feature flag/tracer | 常量和渠道配置迁入核心；`feature()` 开关由宿主配置或按需子路径加载替代；span 经 `ChannelTelemetryPort` |
| `@shared/*` 类型 | 核心自有契约 DTO；Liri 在端口实现中显式映射 `InboxItem`/`FileRegistry`/`Ownership` 等类型，不跨仓共享源码 |

**边界验收命令（终态）**：
- `rg "@openliri/(infra|kernel)|@shared/|@modules/" packages/channels/src packages/channels-dsh/src` → 0（不区分类型导入）；
- `rg "@openliri/(infra|kernel)|@shared/|@modules/|@deepseek-ai/" packages/channels-liri/src` → 0（仅允许包自身依赖与公开契约）；
- 核心包可单独 `bun install && typecheck && test && build`，无需 Liri 检出或 vendor tarball。

### 3.5 Liri 侧目标形态

Liri 保留一个薄适配层（建议 `app/src/channels-host/`）：

```text
app/src/channels-host/
├─ liriChannelHostPorts.ts    # 用 Liri CoreAPI/service/config/Database/security 实现 ChannelHostPort
├─ loadLiriChannels.ts        # 动态加载 @openliri/channels-liri，构造 runtime，启动/停止
└─ channelHostService.ts      # 给 HTTP/CLI/UI 用的门面；必要时暴露为 Liri 插件服务
```

Liri app 保留的薄壳：

- `entrypoints/channelRuntime.ts`：改为只调用 `@openliri/channels-liri` 暴露的启动/停止/健康门面；
- `spiWiringTail.ts` / 组合根：构造 `LiriChannelHostPorts`，不再调用渠道内部实现；
- `infrastructure/http/handlers/channel-*.ts`、`channel-surface-routes.ts`、`LocalHTTPService.ts`：保留为 HTTP 薄壳，调用渠道包门面；
- `commands/*`、`cli/handlers/pairingHandler.ts`、`repl.ts`、`bootstrap/gracefulShutdown.ts`、`tasks/*`：保留宿主入口，调用门面；
- 渠道前端 UI（`client/src`）：保留在 Liri（与 `office-mcp` 保留 UI 同口径）。

Liri 侧加载方式分两步落地，避免一开始被 Liri 通用插件宿主形态卡住：

1. **首个切仓里程碑**：`loadLiriChannels.ts` 作为专用薄 loader 动态导入 `@openliri/channels-liri`，传入 `liriChannelHostPorts`；Liri core 不静态 import 渠道，也不再把渠道打包进核心。
2. **后续统一插件化**：把 `ChannelHostService` 注册为 Liri 插件宿主可注入的通用宿主端口，`@openliri/channels-liri` 以 Liri 插件 manifest 形式安装/启停；与 `@openliri/channels-dsh` 共享核心契约，但不在本方案中强行改动 Liri 插件 SDK 的全部机制。

**发行方式**：Liri core/桌面包可采用“可选插件包随发行物分发但运行时动态加载”，或由用户/市场安装 `@openliri/channels-liri`；无论哪种，**构建图必须证明核心不引用渠道模块与厂商 SDK**。现有用户升级后通过 Liri 宿主端口继续读写原 `app.db` 配置、配对、密钥与数据目录，不需要数据迁移。

### 3.6 DSH 插件目标形态（`@openliri/channels-dsh`）

`package.json`（示意，版本/peer 范围按目标 DSH 版本锁定）：

```json
{
  "name": "@openliri/channels-dsh",
  "version": "0.1.0",
  "type": "module",
  "main": "lib/index.js",
  "types": "lib/types/index.d.ts",
  "exports": {
    ".": { "types": "./lib/types/index.d.ts", "default": "./lib/index.js" },
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg",
    "./package.json": "./package.json"
  },
  "files": ["lib", "locale", "docs", "cordis.patch.yml", "icon.svg", "src", "types"],
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "peerDependencies": {
    "@deepseek-ai/cordis": ">=4.2.1 <5.0.0"
  },
  "dependencies": {
    "@openliri/channels": "0.1.x"
  }
}
```

> 实际实现时，若 `src` 导入 DSH 的 `@deepseek-ai/dsh-agent` / `dsh-session` 类型，则把对应 DSH 包加入 `peerDependencies` + `devDependencies`，并设置与目标 DSH 版本匹配的兼容范围/`engines.dsh`；安装前用 `dsh-plugin-manager` 的兼容性规则校验。

`cordis.patch.yml`：

```yaml
- insert:
    - id: openliri-channels
      name: '@openliri/channels-dsh'
      config:
        channels: []
```

`src/index.ts` 形态：

```ts
export const name = 'openliri-channels';
export const inject = ['agents', 'sessions']; // 需要 credentials/storage 时放入可选 inject，并按实际 DSH 服务校验
export const Config = /* 渠道/宿主配置 schema */;
export function apply(ctx: /* Cordis Context */, config: Config): void {
  const host = createDshHostPort(ctx, config);
  const runtime = createChannelRuntime({ host, adapters: builtinChannelAdapters, config });
  ctx.effect(() => {
    void runtime.start();
    return () => runtime.stop();
  }, 'openliri-channels');
}
export default { name, inject, Config, apply };
```

DSH 端口映射（首期范围）：

| `ChannelHostPort` | DSH 实现（已核对公开文档的能力） | 约束 |
|---|---|---|
| `conversation` | 按渠道会话键映射 DSH session/agent：`ctx.agents.create({ sessionId, agentOptions })` / `resume(...)`；入站调用 `handle.agent.followup({ content, source })`；用 `agent/assistant-stream` / `assistant/message` 观察并转出回复 | 不新建 DSH 会话事件类型；不绕开 DSH 的权限/审批；session 归属与释放由 `ctx.effect`/handle 管理 |
| `store` | 首选 DSH storage 服务或 `$DSH_HOME` 下插件自有数据；不读取/不写 Liri `app.db` | 不持久化到用户 `cordis.patch.yml`；格式带版本 |
| `credentials` | DSH `ctx.credentials` 记录（`inject` 声明或在 `apply` 中安全获取） | 凭据不进插件配置、日志、源码 |
| `config` | `Config` schema + 用户 patch/config editor | 不直接改写 profile 文件 |
| `identity` | 由 DSH session/workspace 身份或显式 initiator 上下文提供；跨进程身份必须显式传递 | 不假定 Liri 的 ownerKey/租户模型 |
| `security` | 沿用 DSH 的权限/审批/sandbox/workspace 边界；附件访问按 DSH 策略 | 不在渠道包内另起一套放行逻辑 |
| `telemetry` | 可选：DSH 日志/OTel 或无操作默认 | 不依赖 Liri OTel 封装 |

**DSH 首期（v0）范围与诚实边界**：

- 支持文本入站 → DSH agent 会话 → 最终助手文本出站；支持单通道/多通道适配器的配置与生命周期；
- 附件/图片、流式卡片、频道内审批/提问回答、移动端配对、预算缓解卡片等 **不在 v0**；Liri 专属交互留在 `@openliri/channels-liri`；
- v0 对未支持的交互动作明确返回失败/不可用，不伪造成功；
- 插件显示元数据：`locale/en.json`、`locale/zh.json`（`meta.title` / `meta.description` / `meta.detail`）、原创或合规图标、`docs/DETAIL.md`，并实际验证安装后的呈现；
- 验证方式：manifest/patch 结构测试 + Cordis host fixture 单测 + 在本机/CI 可用 DSH 环境中通过 `plugin_manager` 安装 bundle，使用本地 webhook 通道做不触网的入站/出站冒烟；真实第三方 IM 凭据不进入 CI。

**注意**：DSH 并不存在名为“channel”的内置宿主服务（当前安装版包清单中只有 webhook/agent/session 等通用能力）。因此首期 DSH 适配以 **agent/session 公开 API** 为集成点，不假设不存在的 channel SPI；实现前必须按 DSH 的 `dsh-doc` 规则对目标版本的服务/事件签名做一次 live inspection 或读取对应包 README/source 确认。

---

## 4. 技术实施路径（按可合并任务拆分）

> 原则：先在 Liri 单仓完成“宿主无关化 + 内核清理”，再建立独立仓库并切割；每一步可单独编译/测试/回退。不要先把旧包原样搬到新仓再重构（会把所有断链一起触发）。

### Phase 0：基线与契约冻结（在 Liri 单仓）

**Task 0.1 建立迁移基线**
- 记录当前渠道测试（`app/tests/channels` 100 个测试文件 + 关联测试）、18 篇文档、公开导出与子路径清单、core/full 构建 metafile 基线。
- 固定迁移快照 commit/tag，约定新仓库名 `openliri/liri-channels` 与包名/版本 `0.1.x`。

**Task 0.2 确定核心接口与端口清单**
- 在 `packages/channels/src/channels/contracts/`（过渡位置）定义：
  - `ChannelHostPort` 及分端口（conversation/store/credentials/config/identity/security/telemetry）；
  - `ChannelInboundTurn`/`ChannelTurnEvent`/`ChannelDelivery`/`ChannelError`；
  - 平台适配器契约（沿用/收敛 `IChannelPlugin`）。
- 产出 Liri/DSH 两列端口映射表（复用 §3.5/§3.6），确认 Liri 每个现有能力都有注入实现；不新增无消费者的抽象。

**验收**：基线命令全绿；接口评审通过；没有业务行为变化。

### Phase 1：渠道核心去 Liri 化 + 拆分边界（仍在 Liri 仓库）

**Task 1.1 在 `packages/channels` 内分离 core 与 Liri 集成目录**
- 按 §3.2 表移动文件，形成清晰目录：
  - `src/core/**`（宿主无关）与 `src/liri/**`（Liri 集成），或直接拆为过渡包 `packages/channels-core` + `packages/channels-liri`；
- 去除包内 `@modules/channels/*` 自引用（改相对路径/包内子路径），保留公开子路径清单。

**Task 1.2 用端口替换 `@shared` / `infra` / `kernel` 依赖**
- 按依赖类别分批：
  1. 类型/事件/常量/feature flag（`@shared/*`、kernel 常量、`@modules`）→ 核心契约与配置；
  2. 日志、错误、telemetry → `ChannelLoggerPort` / `ChannelTelemetryPort` / `ChannelError`；
  3. config/env/identity/security → 对应端口；Liri 实现留在 Liri 侧；
  4. 存储/路径/数据库（`Database`、SQLite stores、配对/密钥/媒体缓存路径）→ `ChannelStorePort`/`ChannelCredentialPort`，Liri 用原表与路径语义实现；
  5. 通用工具（cache/retry/SafeInterval/EffectScope 等）→ 核心内聚到职责明确的模块或公共依赖，禁止新建 `utils/helpers` 垃圾桶。
- 每批替换后运行受影响渠道测试；保留行为等价回归（尤其是 DM 策略、去重、限流、投递降级链、密钥读取）。

**Task 1.3 Liri 侧端口实现**
- 在 Liri `app/src/channels-host/liriChannelHostPorts.ts` 实现 `ChannelHostPort`：
  - `conversation` → 现有 `routeChannelMessage`/CoreAPI.chatStream/execution/inbox/files 端口；
  - `store` → `Database`/`resolveDbPath`/既有 JSON 数据路径（保持表名/路径/密钥格式）；
  - `config`/`identity`/`security`/`telemetry` → 现有 `configManager`、`requestScope`、`validateDeliveryAttachmentPath`、日志/OTel/脱敏；
- 将现有 `runtimePorts.ts`/`servicePorts.ts` 的 Liri 实现改造成此端口对象的内部实现（保持推送注入，不再让渠道包 import Liri 值）。
- `@openliri/channels-liri` 目录只通过 `ChannelHostPort` 访问 Liri 能力，不 import `@openliri/infra`/`@openliri/kernel`/`@shared`。

**验收**：
- `packages/channels` 内 `@openliri/infra|@openliri/kernel|@shared|@modules/channels`（非公开别名）计数归零；
- 渠道测试与 Liri 相关集成测试全绿；Liri 应用可正常启动/连接/收并发消息；`bun run typecheck`、相关 lint 通过。

### Phase 2：清理 Liri 内核中的渠道专属内容（在 Liri 单仓）

**Task 2.1 移除 kernel 渠道专属契约/事件/开关**
- 修改 `packages/kernel/src/core/featureFlags.ts`：删除渠道专属默认开关；将 `CHANNEL_UNTRUSTED_TAINT` 泛化为 Liri 安全策略（例如 `UNTRUSTED_ORIGIN_TAINT`，或迁至 Liri 安全配置），更新 `app/src/chat/services/toolPreflight.ts`、`streamMessageToolSelectionFlow.ts`、`app/src/bootstrap/buildVariantBanner.ts` 及测试。
- 修改 `packages/kernel/src/core/events/EventBus.ts`：移除 `CHANNEL_*` 事件常量；渠道事件经 `ChannelEventPort`/字符串事件在宿主桥接。
- 移动 `GatewayService.ts`、`InboundGatewayService.ts` 与 `spi/index.ts` 导出到 `@openliri/channels` 宿主契约或 `@openliri/channels-liri`；更新 `app/src/entrypoints/spiWiringCore.ts` 与 `packages/kernel/tests`/相关测试。
- 将 `DEFAULT_WECHAT_BOT_ENDPOINT` 移到渠道 `constants`；移除 `SessionSpanTracer` 的 `CHANNEL` 枚举或改为宿主 telemetry 端口。
- 扩展 `scripts/lint-kernel-purity.ts`：禁止 kernel 中出现渠道专属导入/符号（至少锁定 `@openliri/channels`、`FEATURE_CHANNEL*`、`CHANNEL_*`、`GatewayService`/`InboundGatewayService`）。

**Task 2.2 Liri app 收薄**
- `app/src/entrypoints/channelRuntime.ts` 只调用渠道包门面；将预算缓解/告警/回复 effect 等 Liri 集成移到 `@openliri/channels-liri`。
- `spiWiringTail.ts`/`spiWiringCore.ts` 只注册端口/Liri 宿主实现，不再指向渠道内部模块。
- 保留 HTTP/CLI/UI 薄壳，但把内部逻辑改为调用 `ChannelFacade`；`channel-handlers.ts`/`channelManagementHandlers.ts` 等只做参数解析/鉴权/HTTP 响应，不直接操作渠道 registry/DB。
- 清理 `scripts/lib/channelPaths.ts` 的迁移后用途（生成脚本/文档生成移到新仓），更新 `lint-entrypoints.ts`、`kernel-api-surface.ts`、`.trae/architecture` 基线中渠道路径条目。

**验收**：
- `packages/kernel` 中渠道专属符号/导入为 0（白名单仅注释/纯通用端点除外）；
- Liri 默认 core 构建不引用渠道目录/包；渠道入口只经薄 loader；
- Liri 启动/停止/配置/收出发送/HTTP/CLI 回归通过。

### Phase 3：创建 `openliri/liri-channels` 并迁入分包

**Task 3.1 初始化仓库与工程规范**
- 对齐 `liri-office-mcp`：Bun workspace、`bun.lock`、`tsconfig`、LICENSE、README、CONTRIBUTING、SECURITY、`.github/workflows/ci.yml`、`release.yml`。
- 建立三包骨架：
  - `packages/channels`（`@openliri/channels`）
  - `packages/channels-liri`（`@openliri/channels-liri`）
  - `packages/channels-dsh`（`@openliri/channels-dsh`）
- 配置 `exports` 子路径（含 `./adapters/*`、`./contracts`、`. /dsh` 或独立包）、`sideEffects: false`；构建产出 ESM + `.d.ts`（或明确 Bun TS 源消费策略，但发布包必须有可用 dist 与类型）。

**Task 3.2 迁移代码、测试、文档**
- 以 `git subtree split --prefix=packages/channels`（或迁移记录允许的等价方式）保留历史迁入 `liri-channels`；
- 将 Phase 1 的 core / liri 目录拆入对应包；将 `app/tests/channels` 的 100 个单测、关联测试与测试辅助按归属迁入新仓并跑通；Liri 只保留宿主集成测试；
- 迁入 18 篇渠道文档、README 链接与必要截图/资源。

**Task 3.3 新增 DSH 插件包（`@openliri/channels-dsh`）**
- 按 §3.6 创建 `package.json`（`dsh.bundle.patch`、peer/dev dependencies、`files`）、`cordis.patch.yml`、`locale/en.json`、`locale/zh.json`、`docs/DETAIL.md`、`icon.svg`、`src/index.ts`；
- 实现 `DshHostPort`（先完成文本入站/最终回复出站；使用 `ctx.agents`/`ctx.sessions`、`ctx.effect`；凭据走 `ctx.credentials`；配置走 `Config`；不写 profile、不造 session 新事件类型）；
- 增加测试：manifest/exports/files、patch 行、locale/detail 存在性、`apply` 生命周期清理、DSH host fixture 下的入站/出站文本闭环；未支持的交互显式失败；
- 在可用的 DSH 环境执行一次真实 `plugin_manager install_bundle`/启用冒烟，记录验证范围与未验证项。

**Task 3.4 CI/Release 与清洁消费测试**
- CI：`bun install --frozen-lockfile`、`typecheck`、`test`、`build`、`npm pack` 后临时目录安装并导入核心包/DSH 包、DSH manifest 校验。
- Release：tag `v*` 构建三个包、`npm publish`（公开 npm 或 GitHub Packages，按 §6 决策）并创建 GitHub Release；不得把 Liri 凭据/数据带入包或 CI。
- Liri 侧增加消费发布包产物的集成 job（使用新仓 tarball 或版本），验证无源码路径依赖。

**验收**：新仓独立 clone 后无 Liri 目录可通过全部 CI；`@openliri/channels` 零 Liri 私有依赖；DSH 插件可安装并完成文本闭环；发布物清洁可安装。

### Phase 4：Liri 切仓、删除旧实现与瘦身验收

**Task 4.1 切换 Liri 依赖**
- Liri 的 `package.json`/workspace 依赖改为 `@openliri/channels-liri` 版本（可选依赖或随发行物分发的插件包），移除 `packages/channels` 源码与 `@modules/channels` 路径别名；
- 更新 25 个 `app/src`、9 个其他包文件、101 个测试文件的导入（测试迁新仓或改导入新包门面）；保留的 Liri 集成测试改测宿主端口与 HTTP/CLI/UI。
- 删除 Liri 内 `packages/channels` 目录（或经 `code-deletion` CD01–CD06 取证后在同一批收尾删除；不得长期保留双份源码）。

**Task 4.2 清理构建变体、脚本与门禁**
- 移除 Liri `DROP_CHANNELS_ALL`/`DROP_CHANNEL_*` 对渠道源码的依赖及构建脚本中的渠道 feature 分支；验证 core/full 构建不再解析渠道模块与 `@larksuiteoapi/node-sdk`/`dingtalk-stream`；
- 移除/改写 `lint:channels`、`scripts/lib/channelPaths.ts`、状态/文档生成中的渠道路径；将渠道生成与支持等级文档维护移到新仓；
- 更新 `.trae/architecture/*` 基线、证据台账、执行入口/工具名等路径引用（按现有门禁流程重生成，不手改口径）；
- 保留并更新 Liri 门禁：kernel 纯度、核心不引用渠道、Liri 插件装载与端口契约。

**Task 4.3 迁移兼容与发布验证**
- 数据兼容：使用旧版 Liri 生成的 `app.db`（`channel_configs`、去重/追踪/告警表）、配对文件、密钥文件与媒体缓存，验证新版升级后配置与凭据可读、通道可启动；
- 发布验证：Liri desktop/CLI 产物中，渠道作为可选插件加载；未安装/未启用插件时默认启动与 core 功能正常；启用后行为与旧版一致；
- 指标对比：记录迁移前后 Liri core 构建 metafile/产物大小、模块数、`node_modules` 中渠道 SDK 存在性、启动时间。

**验收**：Liri 主仓无 `packages/channels` 源码、kernel 无渠道专属契约/开关/事件；core 构建无渠道模块；旧数据兼容；全量测试/门禁通过；无第二份渠道实现。

---

## 5. 兼容性与关键设计约束

1. **不要用 `vendor @openliri/kernel/infra` 作为终态**：`liri-office-mcp` 的 vendor tgz 模式可用于仓库工程/短期过渡，但渠道要跑在 DSH 上且目标为轻量化内核，终态核心必须零 Liri 私有依赖；如过渡期需要临时包，需单独记录理由与退出日期。
2. **平台适配器与宿主无关**：平台适配器只依赖 `@openliri/channels` 契约和公共 SDK；Liri 专属业务（Inbox 审批、预算卡片、移动端、Liri 会话/执行/监控表）放 `channels-liri`，不得进核心或 DSH 适配层。
3. **配置/凭据/存储语义**：
   - Liri：保持 `app.db` 表名、数据目录、密钥格式与加密语义不变；由 Liri 适配层实现，避免升级丢配置；
   - DSH：配置走 DSH `Config`/用户 patch，密钥走 `ctx.credentials`，不复制 Liri 配置文件/不把凭据写进 config；不创建新的 session event 类型。
4. **安全边界**：Liri 的不可信来源 taint、工具最小权限、附件路径守卫、脱敏仍由 Liri 宿主策略裁决；渠道包只传递标准化来源元数据，不能削弱宿主策略。DSH 的权限/审批/沙箱由 DSH 拥有，渠道插件不绕过。
5. **懒加载/分包**：核心不使用 `bun:bundle` feature 裁剪；采用 `@openliri/channels/adapters/<id>` 子路径 + 动态 import；DSH/Liri 只加载已配置的适配器；CI 检查打包产物的 external/import 图，避免一个适配器拉起全部 SDK。
6. **无长期双轨**：新仓发布 `0.1.0-alpha.x` 后，Liri 在同一个切换 PR 中改为版本依赖并删除旧源码；回滚依靠 git revert/tag，不在主分支保留两套实现。
7. **仓库治理**：沿用 openliri/liri-office-mcp 的 workspace、CI/Release、tag 与许可证实践；但包依赖方向以“host-neutral core”为准，不照搬其对 Liri 内部包的 vendor 依赖清单。

---

## 6. 待确认决策（实施前锁定）

| # | 决策 | 建议默认 |
|---|---|---|
| D1 | 新仓库名与包名 | `openliri/liri-channels`；`@openliri/channels`、`@openliri/channels-liri`、`@openliri/channels-dsh` |
| D2 | 发布渠道 | `@openliri/channels` 与 `@openliri/channels-dsh` 优先公开 npm（MIT，便于第三方维护/DSH 安装）；若组织暂不允许公开，则 GitHub Packages；`channels-liri` 可随 Liri 插件发行 |
| D3 | Liri 首期加载方式 | 专用薄 loader 动态加载 `@openliri/channels-liri` + 注入 `LiriChannelHostPorts`；后续再并入 Liri 通用插件宿主 |
| D4 | Liri 插件分发形态 | core 不静态打包渠道；发行物可将 `@openliri/channels-liri` 作为可选插件包随包分发或按需安装；不要求用户重配数据 |
| D5 | DSH 首期范围 | v0 仅文本入站/最终文本出站 + 配置/生命周期/凭据；附件、流式卡片、审批/提问回答、移动端后置 |
| D6 | 平台适配器拆分粒度 | 先统一在 `@openliri/channels` 的 `./adapters/*` 子路径，按需懒加载；不立即拆 26 个 npm 包（避免发布复杂度） |
| D7 | Liri 专属前端归属 | 前端渠道管理/监控 UI 留 Liri（对齐 office-mcp 保留 UI）；后续如要做成通用插件 UI 再单独评估 |
| D8 | 是否保留 Liri 源码回退 | 仅保留 git 历史/tag 回滚，不在主分支保留旧包副本 |

---

## 7. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 94 个文件 `infra` 依赖 + 21 个 `kernel` 依赖改造面大 | 高 | 垂直切片端口化：先日志/错误/配置，再存储/安全/身份，最后 telemetry/事件；每批跑渠道测试与 Liri 集成测试；保留行为快照 |
| Liri 内核清理触碰安全策略（`CHANNEL_UNTRUSTED_TAINT`） | 高 | 泛化为 Liri 通用“不可信来源”策略，保留安全默认值与回归测试；不因搬渠道改变工具裁剪/taint 行为 |
| DSH 服务/事件签名与版本变化 | 中 | 以本机 DSH 版本为基线做 live inspection/README 核对；声明 peer/engines 兼容范围；CI 锁定目标版本并做真实安装冒烟 |
| 核心包拆分导致 DSH 侧“Liri 语义泄漏” | 中 | 严守 §3.2 归属表；DSH v0 只使用通用核心，Liri 专属模块只在 `channels-liri` |
| 存储/密钥路径变化导致配置丢失 | 高 | Liri 适配层复用原 `app.db`/路径/密钥格式；增加旧数据升级回归；禁止同批做数据迁移 |
| `bun:bundle` 裁剪失效/预编译包拉起全部 SDK | 中 | 核心去除 `bun:bundle` feature 依赖，改用子路径导出 + 动态 import；CI 检查产物 metafile 与 external 列表 |
| Liri 测试/文档/门禁路径漂移 | 中 | 迁测试到新仓、Liri 保留集成测试；集中清理路径常量/基线/证据台账；迁移后用 grep + lint + CI 全量复核 |
| Liri 通用插件宿主未就绪阻塞切仓 | 中 | 首期采用薄 loader + 端口注入，不等待 Liri 插件 SDK 全部改造；后续再合流 |
| 发布回归/无法回滚 | 中 | 0.1.0 预发布 + 清洁安装测试 + Liri 集成 job；切换 PR 独立可 revert；旧版本 tag/历史保留 |

---

## 8. 验收矩阵

| 验证项 | 判据 |
|---|---|
| 新仓独立构建 | 全新 clone、无 Liri 检出：`bun install --frozen-lockfile && bun run typecheck && bun test && bun run build` 通过 |
| 核心依赖边界 | `@openliri/channels` 源码内 `@openliri/infra`、`@openliri/kernel`、`@shared/*`、`@modules/*`、`@deepseek-ai/*` 均为 0 |
| Liri 内核轻量化 | `packages/kernel` 无渠道专属事件/开关/SPI/常量（门禁锁定）；Liri 主仓无 `packages/channels` 源码；core 构建 metafile 不含渠道模块及厂商 SDK |
| Liri 集成 | 旧 Liri 用户数据（配置/凭据/配对/去重/追踪）可直接被新版读取；启动、配置恢复、收发出站、HTTP/SSE/CLI/移动端回归通过；无渠道源码副本 |
| DSH 插件 | `package.json` 的 `dsh.bundle.patch`、patch 行、locale/detail/icon、exports/files 校验通过；在目标 DSH 版本安装/启用成功；本地 webhook 通道完成文本入站→agent→回复闭环；未支持交互明确失败 |
| 平台能力对拍 | 26 组平台适配器目录、27 个通道目录/目录条目与旧版逐项一致；配置 schema 契约测试通过 |
| 打包与裁剪 | 核心/全量/DSH 包各自安装测试通过；按适配器子路径导入不会拉起其他平台 SDK；发布 tarball 无 Liri 数据/密钥 |
| 发布 | 三个包可打包、版本/changelog/许可证完整；npm/GitHub Packages 发布 dry-run 或真实发布成功（凭据由组织配置） |

---

## 9. 不在本方案范围

- 本轮不修改代码、不执行迁移。
- 不重写 26 组平台适配器的业务协议；只做契约/依赖解耦、目录调整与宿主适配。
- 不把 Liri 的前端渠道 UI 与 HTTP/CLI 管理壳迁入渠道包（保留为宿主表面）。
- 不在 DSH v0 实现 Liri 专属的 Inbox 审批、预算缓解、移动端设备配对等能力；这些留在 `channels-liri` 或后续版本。
- 不改变 Liri 的安全默认值（不可信来源 taint、DM 默认 allowlist、附件白名单等）。
- 不处理与渠道无关的当前工作区未提交改动。
