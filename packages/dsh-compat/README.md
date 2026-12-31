# @openliri/dsh-compat

Liri 嵌入真实 DSH 运行时（`@deepseek-ai/dsh`）的兼容层：主进程**不重实现** DSH 插件标准，而是以
独立子进程运行官方 DSH，通过 `packages/dsh-compat/dsh-bridge` 暴露能力，并在 Liri 侧桥接工具/技能与
Workbench 面板。设计与验收记录见：

- `.trae/specs/liri-dsh-plugin-standard-compat-20261231.md`
- `.trae/specs/liri-dsh-compat-adr-20261231.md`

## 版本基线

| 项 | 值 | 位置 |
|---|---|---|
| DSH | `0.4.0-rc.2`（MIT，npm 公开） | `src/dsh-compat/constants.ts` |
| Node | 托管 `24.22.3`（满足 DSH `^24.22.3 \|\| >=26.13.1`） | 同上 |
| profile | 默认 `liri`（避开 DSH 保留名 `desktop`/`web` 等） | 同上 |

运行时布局（由 Liri 数据目录下的 `dataRoot` 解析，生产经 `@openliri/infra/environment`）：

```text
<dataRoot>/dsh-runtime/node/node(.exe)                 # 托管 Node
<dataRoot>/dsh-runtime/node_modules/@deepseek-ai/dsh  # 官方 DSH 包
<dataRoot>/dsh-home/profiles/<profile>/               # 隔离 profile（不写用户 ~/.dsh）
```

## 模块

| 文件 | 职责 |
|---|---|
| `runtimePaths.ts` / `version.ts` | 布局解析、profile 名校验、Node engines 判定 |
| `runtimeInspector.ts` | 运行时文件/版本 fail-closed 诊断 |
| `dshCli.ts` / `profileManager.ts` | `ensureProfile`、manifest 读写、`setBundleSelected`、`addBundle`/`removeBundle`（固定 `-w`） |
| `runtimeSupervisor.ts` | 启动 `node dsh/bin --profile --no-open --host 127.0.0.1 --port 0`，解析就绪 URL，日志/状态 token 全量脱敏，Windows 进程树终止 |
| `dshWebAuth.ts` / `dshWebProxy.ts` | 服务端 token→cookie 交换；本地回环代理（无 token URL，HTTP + WebSocket 转发，Host/Origin 改写满足 fence） |
| `dsh-bridge/`（bundle） | 运行在 DSH 内的 Host 插件：`/status`、`/snapshot`（tools/skills/commands）、`/prompt`、`/commands/execute`、`/tools/call`、`/skills/get`，`x-liri-bridge-token` 鉴权
| `bridgeClient.ts` / `bridgeSession.ts` | 客户端；`ensureBridgeBundle` 自动装入 bridge bundle 并启动会话 |
| `dshToolAdapter.ts` / `dshSkillAdapter.ts` | DSH 工具→Liri Tool（默认保守风险 `write`，可选 `authorize` 门禁）、技能摘要→正文加载 |
| `runtime.integration.test.ts` / `bridge.integration.test.ts` | env 门控真实运行时集成测试 |

## Liri 侧启用（默认内建懒启动，A 方案）

DSH 兼容随 Liri 默认打包内置，面板入口（`/workbench/dsh`，导航 `wb-dsh`）默认可见；**kernel 零改动**。

```bash
# 默认（未设置）：内建懒启动 —— 启动时不后台下载/拉起 DSH；首次打开 /workbench/dsh 面板时按需准备/启动
# 可选：LIRI_DSH_COMPAT_ENABLED=true   启动即装配（deferred prefetch 阶段拉起运行时并注册工具/技能）
#      LIRI_DSH_COMPAT_ENABLED=false  显式关闭（面板返回 disabled）
# 可选：LIRI_DSH_PROFILE=liri（默认）
# 自动预置：懒启动时默认允许（除非显式 false）；显式 eager 模式下默认关闭、需 AUTO_PROVISION=true 才允许
LIRI_DSH_COMPAT_AUTO_PROVISION=false
# 可选：自定义 npm 可执行命令（默认 npm）
LIRI_DSH_NPM_COMMAND=npm
# 可选：额外 DSH --patch 覆盖层文件（多个用平台路径分隔符分隔；加固补丁之外再追加）
LIRI_DSH_COMPAT_EXTRA_PATCHES=C:\path\to\gateway.patch.yml
# 可选：把 DSH 斜杠命令暴露为 Liri 工具 dsh__slash_command（默认关闭；write 风险，走 Liri 审批链）
LIRI_DSH_COMPAT_EXPOSE_COMMAND_TOOL=true
```

- 懒启动流程：`GET /v1/dsh-compat/panel` 首次请求触发按需启动并返回 `{enabled:true,state:'starting'}`；客户端面板每 1.5s 轮询，直到 `{enabled:true,state:'ready',url}` 后加载 iframe；启动/预置失败返回 `state:'error'`（面板显示错误 + 重试按钮，重试带 `?retry=1`）；`LIRI_DSH_COMPAT_ENABLED=false` 返回 `{enabled:false,state:'disabled'}`。工具/技能装配在懒启动完成时执行（仅打开面板后才注册进 Liri）。
- 实测（A 方案）：已有 runtime 时默认无 env 启动仅日志 `DSH 兼容面板已内置（按需启动）`、首次 panel 返回 `starting`、轮询后 `ready` 且代理页 200/`__DSH_BOOT__`、装配 `tools:5 skills:4 warnings:0`；`=false` 返回 disabled；空数据目录 + 默认懒启动首次打开自动预置 Node/DSH（约 229s）后 `ready`、页面 200、`tools:4 skills:4 warnings:0`；空目录 + `LIRI_DSH_COMPAT_AUTO_PROVISION=false` 进入 `state:'error'` 并给出 `RUNTIME_MISSING` 提示可重试。

- **启用 `dsh-superpowers` gate（示例）**：superpowers bundle 的 gate 行默认 `disabled: true` 且 `gate: false`。用 extra patch 启用（override 的 `config` 会整体替换，需写全要保留的字段）：
  ```yaml
  - id: dsh-superpowers-gate
    disabled: false
    config:
      gate: true
      artifactsWritable: true
      artifactPrefixes:
        - docs/superpowers/plans/
        - docs/superpowers/specs/
        - research/
        - notes/
      escapeSkill:
        enabled: true
        name: superpowers-workflow
      announceInPrompt: true
      verbose: true
  ```
  实测接入嵌入 DSH（`liri-thirdparty` profile + bridge）：gate 日志 `armed: gate on, escape hatch resolved`，`/prompt` 出现 `superpowers-gate`/`superpowers-bootstrap` 两个 section，skills 21、warnings 0；gate 只在 DSH 面板内 agent 会话拦截 write/edit（bridge 直调无 session 被跳过）。
  端到端拒绝实测（临时 `write` probe 工具 + `ctx.agents.create` 临时 Agent + `ctx.tools.execute({agent})`）：日志 `superpowers-gate: denied write`；对 `src/probe.ts` 的 `write` 返回 `isError:true`，文本 `Superpowers workflow gate: "write" on src/probe.ts is blocked until this session has loaded a skill...`；对 artifact 路径 `docs/superpowers/plans/probe.md` 放行返回 `wrote:...`（`artifactPrefixes` 豁免生效）。
- **自定义 Provider/企业网关（无需改代码）**：通过 `LIRI_DSH_COMPAT_EXTRA_PATCHES` 传入 DSH 原生 patch，例如用 `@deepseek-ai/dsh-llm-pi-ai/provider` provider 行添加自定义 OpenAI 兼容网关（不覆盖 `providers` 字典，保留内置路由）：
  ```yaml
  - insert:
      - id: llm-pi-ai-liri-gateway
        name: '@deepseek-ai/dsh-llm-pi-ai/provider'
        config:
          provider: liri-gateway
          displayName: Liri Gateway
          apiKeyEnv: LIRI_GATEWAY_API_KEY
          api: openai-completions
          baseURL: https://gateway.example/v1
          models:
            - id: my-model
  ```
  凭据两种方式：在 Liri 进程环境中提供 `LIRI_GATEWAY_API_KEY`（DSH 子进程继承），或在 DSH Web 的 Models 页面保存（存到隔离 profile 的 `.credentials.yaml`）。启动器 `LiriDshCompatStartup`/runtime 会校验补丁文件存在，缺失抛 `INVALID_ARGUMENT`。

- 自动预置（`runtimeProvisioner.ts`）：`ensureProvisionedRuntime` 先 fail-closed 校验托管运行时；仅当 `LIRI_DSH_COMPAT_AUTO_PROVISION=true` 时执行：用 npm 安装平台对应的 `node-<platform>-<arch>@24.22.3`（如 Windows x64 为 `node-win-x64`）并复制 `bin/node(.exe)` 到布局，再在 runtime 根目录安装 `@deepseek-ai/dsh@0.4.0-rc.2`（均带 `--ignore-scripts --no-audit --no-fund`），最后 `inspectRuntime` 复验。需要本机有可用的 npm 与网络；失败抛 `PROVISION_FAILED` 并带 npm 诊断。

- 加固补丁（`hardening.ts`，写入 `<dataRoot>/dsh-compat/hardening.patch.yml` 作为 `--patch` 覆盖层）：
  - 默认：禁用 DSH 遥测/使用分析/会话日志上传 5 行（`desktop-product-telemetry`、`product-analytics`、`session-log-download`、`session-log-deepseek`、`session-telemetry-otel`）；
  - `LIRI_DSH_COMPAT_HARDENING=false`：不附加加固补丁；
  - `LIRI_DSH_COMPAT_HARDENING=strict`（opt-in）：额外禁用 `ui-plugin-manager`、`plugin-recommendations`、`client-ui-plugin-recommendations`、`ui-settings-account`、`ui-account-notifications`（Liri 为唯一安装/信任入口；可能影响 DSH 面板内账号登录 UI，故不默认启用；未禁用 `deepseek-account`/`plugin-manager` 服务本体）。
  - 实测：默认 5 行与 strict 10 行在 `--dump-config --patch` 中均 `disabled: true`；strict 下 DSH 启动无 warning、代理页面 200、headless Chromium 渲染 0 控制台错误。
- 模型凭据注入：`dshCompatStartup` 启动时从 Liri `ModelRegistry` 读取已配置 Provider 的 API Key，经 `providerEnv.ts` 映射为 DSH/pi-ai 环境变量（`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`MOONSHOT_API_KEY`、`XAI_API_KEY`、`SILICONFLOW_API_KEY`、`AZURE_OPENAI_API_KEY`、`GOOGLE_CLOUD_API_KEY`（vertex）、`AWS_BEARER_TOKEN_BEDROCK`（bedrock））并传入嵌入 DSH 子进程；只注入当前 env 未设置的名字，密钥值不写日志（只记注入的变量名）。可用 `LIRI_DSH_COMPAT_INJECT_PROVIDER_KEYS=false` 关闭。若 DSH 自身 `.credentials.yaml` 已存键，按 DSH 规则该存储优先于 env。
- **Catalog 路由自动生成（覆盖所有 Liri ProviderType）**：DB 中启用中的内置 Provider 经 `buildCatalogProviderPatch` 生成 `@deepseek-ai/dsh-llm-pi-ai/provider` catalog 行：
  - 标准类型：`openai`→`openai`、`deepseek`→`deepseek`、`anthropic`→`anthropic`、`google`→`google`、`moonshot`→`moonshotai`、`grok`→`xai`；
  - 特殊类型：`azure`→`azure`（带 Liri baseURL）、`vertex`→`google-vertex`、`bedrock`→`amazon-bedrock`（就近目录端点，不带 Liri baseURL）；
  - 标准/azure 行携带 Liri baseURL（自定义网关端点生效），行不写 `models`（继承 pi-ai 已安装目录协议/模型）；有凭据或 env 时写 `apiKeyEnv`，否则省略以允许 pi-ai ambient discovery；与自定义 Provider 行合并为同一 `- insert:` 补丁文件。
  - 实测：真实 DB azure provider 端到端生成 `llm-pi-ai-liri-azure`（provider/apiKeyEnv/baseURL），DSH `tools:5 skills:4 warnings:0`、panel 200；默认初始化 DB 的 deepseek/google/openai 也生成对应 catalog 行（无 key 时省略 apiKeyEnv），DSH 启动警告 0、panel 200。
- **Liri 自定义 Provider 自动生成 DSH 路由（含真实 DB 端到端验证）**：同一启动阶段扫描 Liri DB 中启用中的 `providerType: 'custom' | 'ollama' | 'llamacpp'` 供应商，结合 `modelPricingService.getModelsByProviderId` 取其启用模型，由 `providerPatch.ts` 生成 `@deepseek-ai/dsh-llm-pi-ai/provider` 覆盖层（route key `liri-custom-<id>`、默认 `api: openai-completions`、`baseURL`/自定义 `headers`/模型列表）；API Key 不进补丁文件，改为对应环境变量 `LIRI_DSH_LIRI_CUSTOM_<ID>_API_KEY` 经子进程 env 注入；补丁写入 `<dataRoot>/dsh-compat/liri-providers.patch.yml`（mode 0600）并排在加固补丁之后、`LIRI_DSH_COMPAT_EXTRA_PATCHES` 之前（用户 extra patch 可覆盖）；缺 baseUrl/模型/凭据的自定义 Provider 会被跳过并记 warning。`LIRI_DSH_COMPAT_INJECT_PROVIDER_KEYS=false` 同时关闭标准 env 映射与自定义 Provider 生成。启动时序：懒启动与 eager 装配都经由 `dshCompatStartup` 完成 provider 环境/补丁构建后启动，因此首次懒启动同样携带 provider 覆盖层；若面板早于 deferred prefetch 注册懒启动器前请求，客户端轮询会在懒启动器注册后触发启动。**真实 DB 端到端实测**：经 `POST /v1/providers`（`providerType: custom` + custom headers）与 `POST /v1/models`（绑定 providerId）写入临时库后重启 daemon，日志 `生成 DSH 自定义 Provider 覆盖层 {providers:[{routeKey:'liri-custom-<id>', modelCount:1}]}` + `向嵌入 DSH 注入模型 Provider 环境变量`，生成 `<dataRoot>/dsh-compat/liri-providers.patch.yml`（row/provider/apiKeyEnv/headers/model 均正确），DSH 启动桥接 `tools:5/skills:4/warnings:0`、代理页面 200。
- `app/src/runtime/dshCompatRuntime.ts`：单例门面（`ensureDshCompatBridge` / `getDshCompatPanelUrl` / `stopDshCompatBridge`）。
- `app/src/entrypoints/dshCompatStartup.ts`：deferred prefetch 中把 `dsh__*` 工具注册进 `globalToolManager`（走 Liri 审批链），把 DSH 技能注册进 `skillRegistry`（同名跳过，不覆盖内置）。
- `GET /v1/dsh-compat/panel`（admin 读）返回无 token 的代理 URL；客户端 `/workbench/dsh` 页面以 iframe 嵌入（U1）。

## 测试

```bash
# 纯单元 + 假进程测试（不依赖真实 DSH 安装）
# 注意在包目录内运行：仓库根 bunfig.toml 的 preload 会加载 app 测试依赖（干净检出未安装 app 依赖时会失败）
cd packages/dsh-compat
bun test src

# 真实运行时集成（需先准备托管 runtime + 隔离 profile；见 ADR P0/P1）
cd packages/dsh-compat
LIRI_DSH_IT_DATA_ROOT=<dataRoot> \
LIRI_DSH_IT_PROFILE=liri-p0-web \
LIRI_DSH_IT_EXPECT_TOOL=liri_fixture_ping \
bun test src/dsh-compat/bridge.integration.test.ts src/dsh-compat/runtime.integration.test.ts
```

其他 env 门控：`LIRI_DSH_IT_EXPECT_SKILL`（技能存在+正文）、`LIRI_DSH_IT_EXPECT_MCP_TOOL`（config-only MCP bundle 工具）、`LIRI_DSH_IT_EXPECT_DENIED_TOOL`（C2 guard 拒绝经桥接生效）。

## 升级 DSH 版本（P5）

1. 安装新版本到隔离 runtime：`npm install @deepseek-ai/dsh@<version> --ignore-scripts`（锁定单一版本）。
2. 更新 `constants.ts` 中 `DSH_COMPAT_DSH_VERSION`（及必要时的 Node 版本/engines 范围）。
3. 检查 `dsh-bridge` 的 `inject` 服务名与其依赖的 API（`ctx.tools.execute`/`getAll`、`ctx.skills.list/get`、`ctx.commands.list/execute`、`ctx.agents.create`、`ctx.systemPrompt.assemble`）是否仍存在/签名兼容。
4. 更新/校验 fixtures（`host-tool`、`web-panel`、`mcp-config`、`policy-deny`）与第三方 bundle（`dsh-superpowers`、`dsh plugin` 版本门禁）。
5. 重新运行本包单测 + 集成测试 + 文档/架构门禁，并在 ADR 记录版本矩阵。

## 兼容矩阵与迁移/弃用策略

| DSH | Node | Node engines | 状态 | 说明 |
|---|---|---|---|---|
| `0.4.0-rc.2` | `24.22.3` | `^24.22.3 \|\| >=26.13.1` | verified | P0–P3 基线实测（bridge/tools/skills/commands/systemPrompt、superpowers、MCP 配置行、guard、proxy、headless 渲染、daemon 启动） |
| `0.4.1-alpha.1` | `24.22.3` | `^24.22.3 \|\| >=26.13.1` | verified | 2026-12-31 完整回归：host-tool、MCP 配置行（mcp:hello）、superpowers 19 技能、policy guard 拒绝、superpowers gate 拒绝 + artifact 豁免、命令执行、代理面板 headless 渲染（badge 1、0 控制台错误）；默认基线仍为 `0.4.0-rc.2` |

- 矩阵单一事实源：`src/dsh-compat/compatibility.ts` 的 `DSH_COMPAT_TESTED_VERSIONS`，单测 `compatibility.test.ts` 强制 `constants.ts` 基线必须对应一条 `verified` 记录且 Node engines 一致；`runtimeInspector` 默认接受矩阵中任意 `verified` 版本（显式 `expectedDshVersion` 时只接受该版本），`runtimeProvisioner` 默认仍安装 `constants.ts` 基线版本（可通过 option 指定版本）。
- **升级流程**：新版本先装到隔离 scratch → 跑包单测 + env-gated 集成（bridge/runtime，必要时 fixtures/第三方 bundle）→ 全绿后在 `DSH_COMPAT_TESTED_VERSIONS` 追加新 `verified` 条目并更新 `constants.ts` + 本 README/ADR → 旧条目可改 `deprecated` 并保留说明，不静默删除。
- **弃用策略**：`inspector` 只接受矩阵内 `verified` 版本、DSH 官方 `engines.dsh`/peer 门禁拒绝不兼容插件（fail-closed）；旧版本保留矩阵说明，不再提供兼容承诺；迁移需重跑集成并记录差异。
- **CI**：`.github/workflows/dsh-compat.yml` 跑单测 + 真实运行时集成 smoke；逻辑已在本地 WSL Ubuntu 端到端模拟通过，GitHub 远端 Actions 尚未实际触发。

## Liri 主 agent loop 与嵌入 DSH 运行时边界

- **两条独立执行链**：Liri 主 agent loop 继续使用 Liri 自己的 Session/模型路由/ToolRegistry/审批链/技能系统；嵌入 DSH 是独立子进程（隔离 `DSH_HOME`/profile），DSH Web 面板内是 DSH 自己的 Session/Agent/模型路由，二者不共享会话状态。
- **工具**：DSH 根作用域工具经 bridge `/snapshot` 映射为 `dsh__*` 注册进 Liri ToolManager；调用时先走 Liri 风险和审批链（默认 `write`，实测需审批），再经 `ctx.tools.execute` 在 DSH 内执行（DSH pre-execute/guard 管线生效）。DSH 面板内 agent 会话的工具执行不经过 Liri 审批链，由 DSH 自身管线负责。
- **技能**：DSH 技能经 `/snapshot` + `/skills/get` 加载正文注册进 Liri SkillRegistry（同名跳过），由 Liri 自己的 prompt 注入机制使用；DSH systemPrompt 仅通过 `/prompt` 暴露供上层按需消费，不自动合并进 Liri 主 prompt。
- **命令**：`/snapshot` 暴露命令摘要；`/commands/execute` 每次用临时 DSH Agent 执行；模型侧仅在 `LIRI_DSH_COMPAT_EXPOSE_COMMAND_TOOL=true` 时通过 `dsh__slash_command`（write 风险）可用；不映射进 Liri 斜杠命令系统。
- **行为钩子（C2）**：DSH 插件 guard/pre-execute 只作用于嵌入 DSH 自身工具管线（桥接调用与面板会话），不影响 Liri 原生工具；Liri 侧权限/审批独立。反向（Liri → DSH bundle 导出）本阶段不做。

## 已知边界/未做项

- 决策记录（2026-12-31）：默认基线保持 `0.4.0-rc.2`（`0.4.1-alpha.1` 为 verified 备选）；`dsh__slash_command` 维持可选且默认关闭，不映射 Liri 原生斜杠命令；P4 原生 UI slot 暂不启动，UI 插件走 U1 嵌入 DSH Web 面板。

- 自动预置依赖本机 npm + 网络；离线/无 npm 环境需按上面的布局手动准备托管 Node 与 DSH 包。已在全新隔离目录实跑联网预置（Windows，真实 npm）：`provisionRuntime` 返回 `{provisioned:true, ok:true, nodeVersion:'v24.22.3', dshVersion:'0.4.0-rc.2'}`，耗时约 145s；随后在该新 runtime 上用全新 profile 跑通 env-gated bridge/runtime 集成测试（2 pass）。另实测 app runtime 自动预置路径：空 `LIRI_DATA_DIR` + `LIRI_DSH_COMPAT_AUTO_PROVISION=true` 启动 `ensureDshCompatBridge()` 耗时约 148s，自动安装 Node/DSH、创建 profile、启动 bridge/proxy，代理页面 200 且含 `__DSH_BOOT__`（DSH 0.4.0-rc.2）。
- CI：`.github/workflows/dsh-compat.yml`（`workflow_dispatch` + 相关路径 push/PR）执行包单测 + 真实运行时集成 smoke（Ubuntu + Node 24.22.3 + Bun 1.4.4 + pnpm 9.15，按托管布局准备 runtime；在 `packages/dsh-compat` 工作目录运行测试避免根 bunfig app preload；runtime 集成测试自建 profile）。已在本地 WSL Ubuntu 按工作流步骤模拟通过（Node 24.22.3/Bun 1.4.4/pnpm 9.15/DSH 0.4.0-rc.2：`bun install --frozen-lockfile`；单测 59 pass / 2 skip；真实集成 2 pass）；GitHub 远端 Actions 本身仍未实际触发。
- superpowers gate：其 guard 明确跳过“无可推导 session 的直接工具调用”（避免无状态误拒）；bridge 直调没有 DSH Agent/Session，因此该 gate 不会拦截桥接直调。DSH 面板内 agent 会话仍由 DSH 自身管线执行该 gate：需要插件行启用（bundle 默认 `disabled: true`）且 config `gate: true`（默认 false 为 observe-only）；它只拦截 DSH 的 `write`/`edit` 类工具并依据该会话日志里是否加载过 skill 判定。通用 guard/pre-execute 对桥接生效已由 `policy-deny` fixture 验证；桥接调用的权限仍由 Liri 工具的审批链保证（默认风险 `write`，实测 `TOOL_APPROVAL_REQUIRED`）。

- `commands`：`/snapshot` 枚举 + `/commands/execute` 执行（每次调用创建临时 DSH Agent → `ctx.commands.execute(handle.agent, line, [], signal)`（30s 超时）→ dispose，返回 `{executed, commandId, result}`；未知命令 `executed:false`）；客户端 `DshBridgeClient.executeCommand(line,{cwd?})`。设置 `LIRI_DSH_COMPAT_EXPOSE_COMMAND_TOOL=true` 时额外注册 Liri 工具 `dsh__slash_command`（`riskClass: write`、非只读/破坏性/非并发安全，参数 `{line, cwd?}`，成功/错误/未执行映射为 Liri ToolResult；走 Liri 审批链；若与已桥接 DSH 工具同名会跳过并记 warning）。默认关闭，DSH 斜杠命令不自动映射进 Liri 斜杠命令系统。实测 `/permission` 返回 `current preset workspace-write (...)`；启用该开关后完整 daemon 启动日志 `tools:6`（原 5 + 命令工具）、`/v1/dsh-compat/panel` 200。
- 插件行为钩子（C2 guard/pre-execute）对桥接调用生效，但只作用于嵌入 DSH 自身工具管线，不影响 Liri 主 agent loop。
- P4 原生 Liri UI slot 适配（U2）为可选/按需，未实现；UI 插件走 U1 DSH Web 面板。
- 凭据注入/Provider 路由：Liri 所有 ProviderType 均已覆盖——标准类型（openai/deepseek/anthropic/google/moonshot/grok）与 azure/vertex/bedrock 生成 pi-ai catalog 行（继承目录模型/协议）+ 对应 env 注入；`custom`/`ollama`/`llamacpp` 生成 `liri-custom-*` 手写路由（OpenAI-compatible 默认协议 + 该 Provider 已启用模型）；无 key 时 catalog 行省略 `apiKeyEnv` 依赖 ambient discovery；额外/自定义网关仍可用 `LIRI_DSH_COMPAT_EXTRA_PATCHES` 手工提供 `@deepseek-ai/dsh-llm-pi-ai/provider` 覆盖层。
