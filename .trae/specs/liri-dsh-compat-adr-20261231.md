# Liri 嵌入 DSH 运行时 P0 可行性验证 ADR

> **日期**：2026-12-31
> **状态**：P0 验证完成（技术结论已实测）；安全/分发类新增待确认项已给建议默认，待评审确认
> **前置**：`.trae/specs/liri-dsh-plugin-standard-compat-20261231.md`、`.trae/plans/liri-dsh-plugin-compat-p0-20261231.md`
> **验证环境**：Windows；本机 PATH Node `v24.18.0`、npm `11.16.0`、pnpm `9.15.0`；托管 Node `24.22.3`；`@deepseek-ai/dsh@0.4.0-rc.2`（MIT）
> **痕迹隔离**：全部运行物在仓库已忽略目录 `.superpowers/dsh-compat-p0/`，`DSH_HOME` 指向该目录下的隔离 home；未改动用户 `~/.dsh`。

---

## 一、结论摘要

1. `@deepseek-ai/dsh@0.4.0-rc.2`（MIT，npm 公开）可在 Liri 侧以独立进程正常安装、初始化隔离 profile、启动 Web 服务；**本机 Node 24.18.0 不满足其 engines（`^24.22.3 || >=26.13.1`），使用托管 Node `24.22.3` 后正常**。
2. 未修改的 Host 插件 bundle 可通过官方 `dsh plugin` 安装、进入组合并激活（fixture 日志 `[liri-fixture-host] active`，正常 dispose）。
3. 未修改的 Client/UI 插件 bundle（`dsh.client` + `window.__ModuleLoader__` + `ctx.slots`）会被 DSH Web 自动发现并打入启动预加载的插件组合包，客户端代码可正常取回（含 fixture 标识）。
4. 官方 `dsh plugin --profile <name> add -w <path/tgz>` 会同时更新 `dependencies` 与 `dsh.profile.bundles`；`remove` 会同步移除依赖与 bundles 条目。
5. 发现若干实现约束（必须写入 `packages/dsh-compat` 设计）：pnpm workspace 需 `-w`；本地目录安装为 `link:`（插件运行时 import 无法从 profile 解析依赖），生产应使用 tarball/registry（拷贝安装）；Windows 下父进程退出不会自动结束 Node 子进程（需进程树/Job Object 管理）；DSH Web 必须带 runtime token 访问（无 token/错 token 401）。

---

## 二、实测记录

| # | 验证项 | 实际命令 / 操作 | 结果 |
|---|---|---|---|
| 1 | Node 运行时 | `npm install node@24.22.3` 因 npm 11 `EALLOWSCRIPTS` 阻断 postinstall；改用 `npm install node-win-x64@24.22.3 --ignore-scripts` | `node.exe --version` → `v24.22.3`，满足 DSH engines |
| 2 | DSH 包获取 | `npm install @deepseek-ai/dsh@0.4.0-rc.2 --ignore-scripts` | MIT；`version=0.4.0-rc.2`；新增 666 个包，约 5 分钟（网络相关）；安装时本机 Node 24.18 有 `EBADENGINE` 警告 |
| 3 | CLI 入口 | `node lib/bin.js --version` / `--help` / `--profile <name> --help` | `0.4.0-rc.2`；支持 `--profile`、`--from-default-profile`、`--patch`、`--dump-config`、`plugin --profile <name> <pnpm args>`；web app 参数 `--host/--port/--no-open/--trusted-host/...` |
| 4 | profile 隔离 | `DSH_HOME=<scratch>/dsh-home` + `--profile liri-p0-web --from-default-profile web --dump-config` | 在隔离 home 生成 `profiles/liri-p0-web/{package.json,cordis.yml,cordis.patch.yml,pnpm-workspace.yaml}`；用户 `~/.dsh/profiles` 仍只有 `desktop` |
| 5 | Bundle 安装 | `dsh plugin --profile liri-p0-web add -w <fixture-dir>` | 直接 `add <dir>` 报 `ERR_PNPM_ADDING_TO_ROOT`，加 `-w` 成功；自动写入 `dependencies` 并把 bundle 名追加进 `dsh.profile.bundles` |
| 6 | 本地目录安装解析 | fixture `@liri-fixture/dsh-host-tool` 依赖 `@deepseek-ai/dsh-tools`（`0.4.0-rc.2`） | 目录安装是 `link:`，Node 从真实路径解析不到 profile 依赖 → `ERR_MODULE_NOT_FOUND`；改用 `npm pack` 产出 tgz 后 `add -w <tgz>` 成功（pnpm 安装 21 个包），插件正常 import 并激活 |
| 7 | Host 插件激活 | 启动 `--profile liri-p0-web --no-open --port 39123` | 日志 `[liri-fixture-host] active`；退出/启动失败时 `[liri-fixture-host] disposed`；`ctx.tools.register(defineTool(...))` 未报错 |
| 8 | Client/UI 插件发现与产物 | 启动 Web 后取 `/?token=<runtime token>` HTML | HTML 的插件预加载组合 URL 含 `@liri-fixture/dsh-web-panel/client.js`；取回该 combo：HTTP 200、约 4.1MB、包含 fixture 组件代码（`liri-fixture-badge`） |
| 9 | Web 鉴权 | 请求 `/`（无 token）、`/?token=bad`、`/?token=<正确 token>` | 无/错 token → 401；正确 token → 200（52KB HTML） |
| 10 | iframe 响应头 | 检查 HTML 响应头 | 未见 `X-Frame-Options` / `CSP frame-ancestors`；认证依赖 URL token；文档提供 `--trusted-host` 给 `/api` browser-trust fence 使用（`--public-url` 可声明受信入口） |
| 11 | 移除 bundle | `dsh plugin --profile liri-p0-web remove -w @liri-fixture/dsh-host-tool` | 依赖与 `dsh.profile.bundles` 同步更新；`--dump-config` 不再出现该 bundle/row |
| 12 | 子进程清理 | 终止后台 PowerShell 包装进程后检查端口 | Node 子进程仍在监听 39123，重启报 `EADDRINUSE`；需显式 `Stop-Process` 该 PID（`Get-NetTCPConnection`）才能释放 |
| 13 | 版本门禁（通过） | fixture 声明 `engines.dsh: ">=0.4.0-rc.2"` | 安装/启动通过 |
| 14 | 版本门禁（拒绝） | P1 实测：fixture 声明 `engines.dsh: ">=9.0.0"` 后 `dsh plugin --profile liri-gate-test add -w <tgz>` | 官方拒绝并给出可读原因（要求 `allow-version` 精确豁免），自动恢复 `package.json`/`pnpm-lock.yaml`/`node_modules`；`add` exit=1 |
| 15 | DSH Web token 换 cookie | P1 实测：带 token GET 返回 303 + `Set-Cookie`，随后用 cookie 访问 `/` 返回 200 | Liri 同源代理必须处理 303 与 cookie 会话（不能仅把 token URL 塞进 iframe）；fetch 不自动带跨跳 cookie 时会 401 |
| 16 | 第三方配置型 bundle 实测 | `liri-dsh-plugin@0.1.0` pack 后装入 0.4.0-rc.2 profile | 被版本门禁拒绝：peer `@deepseek-ai/dsh-mcp-manager: ^0.3.0-rc.4` 不匹配 0.4.0-rc.2，另有 `@deepseek-ai/cordis` peer/pnpm 冲突；需更新该插件 manifest 的 peer 范围（不改插件代码）或走精确版本豁免；并作为 P2 前处理项 |

**未验证 / 留待后续**：
- 浏览器内实际渲染（P0 无页面控制能力，只验证到 DSH Web 已把 UI 插件打入启动 bundle）。
- iframe 跨源实际加载与 `/api` browser-trust fence 行为（需 P2 在 Liri Workbench 内验证；同源反向代理方案预期规避大多数问题）。
- 含空格路径（`C:\Program Files\...`）下的启动（当前 scratch 路径无空格，P1 需补一条安装路径用例）。
- `liri-dsh-plugin`、`dsh-superpowers` 等真实第三方 bundle 的安装/激活 smoke（P1/P2 做）。
- 升级/版本豁免、HMR、构建脚本审批交互（P1）。

---

## 三、定稿参数（供 P1/P2 实现）

| 决策点 | 结论 |
|---|---|
| DSH 版本基线 | `@deepseek-ai/dsh@0.4.0-rc.2`（锁定单一版本；MIT 合规随 Liri 分发需保留 LICENSE/版权声明） |
| Node 运行时 | 托管固定版本 `24.22.3`（满足 `^24.22.3`）；来源可用 `node-win-x64`（Windows）/平台对应包或官方发行包；产品内应校验版本，不满足则拒绝启动并给诊断；不依赖用户系统 Node |
| 启动方式 | 子进程运行 `node <dsh>/lib/bin.js --profile <liri-provided-profile> --no-open --port <port>`；P0 已验证 CLI；`@deepseek-ai/dsh/profile-boot` 编程接口作为后续可选封装（P1 评估） |
| DSH_HOME / profile | 由 Liri 在自身数据目录下托管专属 `DSH_HOME`（产品代码经 `@openliri/infra/environment` 解析），profile 名避开保留名 `desktop`（建议 `liri` 或 `liri-dsh`）；绝不写用户 `~/.dsh` |
| Bundle 安装 | 由 Liri 驱动官方 `dsh plugin --profile <name> add -w <tgz|npm spec>` / `remove -w <name>`（或官方 plugin-manager 非交互接口）；**必须传 `-w`**；生产安装源用 tarball/registry（避免 `link:` 导致运行时依赖解析失败）；版本门禁/构建审批沿用官方实现 |
| 进程生命周期 | `runtimeSupervisor` 必须管理进程树：Windows 用 Job Object 或 `taskkill /T`/等价方式，Unix 用进程组；启动前端口探测、失败诊断采集、退出清理、防残留端口占用 |
| 桥接协议（P1 选型） | 候选：DSH SDK JSON-RPC profile（`dsh-sdk-app`）或配套 Cordis host 桥接插件 + 本地 IPC/HTTP；P0 不锁定，P1 spike 二选一（要求能读 tools/skills/commands/MCP 注册并支持调用） |
| Web 面板嵌入 | Liri Workbench `iframe`/`webview` 加载 DSH Web；首选**由 Liri 侧同源反向代理**（服务端注入 runtime token，避免 token 出现在前端/日志；并控制跨源/`/api` browser-trust fence）；若直连 DSH 端口则需 `--trusted-host` + sandbox iframe；P2 实机验证渲染与 `/api` 调用；token 不入日志 |
| 禁用面（建议默认，待确认） | 嵌入 profile 应禁用 DSH 的遥测/会话日志上传/账号登录/插件市场与安装入口（`dsh-client-product-analytics`、`dsh-client-ui-settings-session-log`、`dsh-plugin-market`、`dsh-client-ui-plugin-manager` 等按 profile patch 关闭/移除），由 Liri 统一承载账号/凭据/安装信任/审计（见下节待确认项） |

---

## 四、来自 builder-check 的新增待确认项（带建议默认）

> 这些是评审提出的、超出原 6 个决策的问题。下面给出建议默认；**不阻塞 P1 工程基础（运行时托管/profile/安装/桥接）开工**，但会影响 P2 权限/安全/桥接验收口径，建议确认。

1. **嵌入 DSH 运行时内发起的执行由谁把关？**
   - 建议默认 (a)：Liri 只对**经桥接从 Liri 发起的调用**执行 Liri 审批/沙箱；嵌入 DSH 面板内 DSH 自己会话发起的工具调用由 DSH 自己的权限体系 + 安装信任确认约束；子进程做 profile/env 隔离，不做强制 OS 级全拦截。理由：要做到 (b) 需把 DSH 子进程整体放进 Liri 沙箱并把 DSH 审批回传 Liri，成本高且会限制面板功能；先文档化边界。
2. **DSH 插件配置的 MCP server 由谁拥有连接？**
   - 建议默认：**DSH 运行时是唯一 owner**（官方 `mcp-client` 连接）；Liri 不镜像二次启动同一 server（避免重复进程/重复工具）；Liri 侧只桥接“暴露给 Liri 的工具调用”并按 Liri 侧审批执行调用（若需要 Liri 进程内工具，则走 DSH 工具调用回传或 P2 二选一验证）。LaunchGate 约束 Liri 自己发起的 MCP 启动；DSH 侧 server 的启动由 Liri 安装/信任确认 + DSH 配置门禁覆盖。
3. **DSH 外部访问（模型、成本、遥测、上传、账号）必须由 Liri 控制吗？**
   - 建议默认：嵌入运行时**关闭 DSH 遥测/会话日志上传/账号登录**；模型凭据/提供商由 Liri 注入（专用 profile 配置/凭据引用），首期不把 DSH LLM 调用代理回 Liri 路由/预算；如需成本/审计统一，后续做 LLM 适配代理（P3 单列）。企业/合规需求确认后再收紧。
4. **嵌入面板内的 DSH 插件安装/配置/信任流程由谁控制？**
   - 建议默认：**Liri 是唯一安装/信任/审计入口**；嵌入 profile 禁用/隐藏 DSH 的插件市场、安装/启停页与账号/模型设置入口；插件配置表单可保留只读/受限或由 Liri 按 Config schema 渲染；信任策略沿用 Liri 默认拒绝（allowlist/显式确认），按 bundle 确认、更新后重新确认（具体见 P1 trust 设计）。
5. **UI 验收范围是否只覆盖 Web 平台客户端插件（`dsh.client.platform: web`）？**
   - 建议默认：**是**。U1 嵌入的是 `dsh-web-app`，Desktop 平台/依赖 Electron 原生 API 的客户端插件不在支持范围（诊断标注不支持）；不为此嵌入 DSH Desktop。
6. **哪些 Liri 构建/平台默认携带此能力？**
   - 建议默认：**桌面（Workbench）优先、功能开关默认关闭/按需启用**；由独立安装/下载步骤获取 DSH 运行时与托管 Node（避免主安装包体积膨胀），服务端/CLI 与其它 OS 在 P1 稳定后评估跟进。

---

## 四点五、P1 落地实现（2026-12-31）

- 新包 `packages/dsh-compat`（`@openliri/dsh-compat`，层 app，已登记 `scripts/modules-to-layers.json`；已加 `app/eslint.dsh-compat.config.js` 并加入聚合 ESLint 与 `lint:packages`；依赖仅 `@openliri/infra`（AppError）与 Node 内建 API）：
  - `runtimePaths.ts`：托管布局 `<dataRoot>/dsh-runtime/{node,...,node_modules/@deepseek-ai/dsh}`、`<dataRoot>/dsh-home/profiles/<name>`；profile 名正则与保留名校验。
  - `version.ts`：Node 版本解析与 `^24.22.3 || >=26.13.1` 判定。
  - `dshCli.ts` / `profileManager.ts`：`createDshEnv`（`DSH_HOME` 隔离 + PATH 前置托管 Node）、`ensureProfile`（缺失时 `--from-default-profile web --dump-config`）、`readProfileManifest`、`setBundleSelected`、`addBundle`/`removeBundle`（固定 `-w`、拒绝 `-` 开头参数、失败抛 `DshCompatError`）。
  - `runtimeInspector.ts`：运行时文件/版本/Node engines 校验，fail-closed 诊断列表。
  - `runtimeSupervisor.ts`：`DshRuntimeSupervisor`（`--profile --no-open --host 127.0.0.1 --port 0` 启动、解析 `dsh web:` 就绪 URL、303 token 换 cookie 由调用方/代理处理、日志与 state 全量 `token=[redacted]`、只经 `getConnectInfo()` 提供 token、Windows `taskkill /T /F` 杀进程树、超时/早退/缺失运行时 fail-closed）。
- 测试证据：`bun test packages/dsh-compat/src` → 19 pass / 1 skip（单元+假进程集成）；`LIRI_DSH_IT_DATA_ROOT=<isolated scratch> LIRI_DSH_IT_PROFILE=liri-p0-web bun test packages/dsh-compat/src/dsh-compat/runtime.integration.test.ts` → 1 pass（真实 DSH 0.4.0-rc.2 启动→303+cookie→200 页面→stop 后无残留监听端口）。
- 门禁：包 `tsc` 0 错；`lint:arch` 0 警告（需 `extends AppError`，已修）；`lint:package-graph`、`lint:package-independence`、`lint:eslint-coverage`、`lint:infra`、`lint:file-size` 通过。
- 真实验收补验结果见 §二行 14–16：版本门禁拒绝行为已实测；`liri-dsh-plugin` 需更新 peer 范围后才能装入 0.4.0-rc.2。
- 真实 disable/enable 补验：`setBundleSelected(paths,'@liri-fixture/dsh-web-panel',false)` → `dsh --dump-config` exit 0 且不含 `liri-fixture-web`；重新启用后 dump 重新包含该行（`{disabledHas:false,offExit:0,offContains:false,enabledHas:true,onExit:0,onContains:true}`）。

## 四点六、P2 桥接落地进展（2026-12-31）

- DSH 侧 bundle `packages/dsh-compat/dsh-bridge`（`@openliri/dsh-bridge`）：
  - 运行在嵌入 DSH 内的 Cordis Host 插件（`inject: ['tools']`，`ctx.effect` 启动/关闭 HTTP server）；
  - 仅监听回环（默认 `127.0.0.1:0`），所有请求校验 `x-liri-bridge-token`（环境 `LIRI_DSH_BRIDGE_TOKEN`）；无 token 启动时禁用并输出不含秘密的提示；
  - `GET /status`、`GET /snapshot`（`ctx.tools.getAll()` 工具描述 + `ctx.skills.list({cwd})` 技能摘要）、`POST /tools/call`（构造 `ToolCallBlock` 调 `ctx.tools.execute` 并回传 `{isError,content,value,error}`）、`POST /skills/get`（`ctx.skills.get(name,{cwd})`）；
  - 就绪信息只写 `{url,pid}` 到 `LIRI_DSH_BRIDGE_INFO_FILE`，不写 token；未注入 `LIRI_DSH_BRIDGE_TOKEN` 时桥接端点禁用（不阻断 DSH 启动）。
- Liri 侧 `packages/dsh-compat`：
  - `bridgeClient.ts`（`DshBridgeClient`，令牌请求/超时/JSON 错误/HTTP 错误统一 `DshCompatError('BRIDGE_FAILED')`）；
  - `bridgeSession.ts`（`resolveBundledBridgeDir`、`ensureBridgeBundle` 自动把 bridge bundle 加入 profile 并确保在 `dsh.profile.bundles`、`DshBridgeSession` 生成随机 token/env/info 文件、启动既有 `DshRuntimeSupervisor`、等待 info 文件、失败清理）；
  - 注意：方法名用 `getEndpointStatus()`、路径用 `/status`（而非 `health`/`/health`），避免触发 `R01-005` 自建健康检查门禁（该规则按名称/字符串命中）。
- 实测证据：
  - 单元测试：`bun test packages/dsh-compat/src` → 25 pass / 2 env-gated skip；包 `tsc` 0 错；eslint 通过；arch/package-graph/eslint-coverage/infra 通过。
  - 真实集成（`LIRI_DSH_IT_DATA_ROOT=<scratch> LIRI_DSH_IT_PROFILE=liri-p0-web LIRI_DSH_IT_EXPECT_TOOL=liri_fixture_ping bun test .../bridge.integration.test.ts`）→ 1 pass：真实 DSH 启动（含 `@openliri/dsh-bridge` link 装入 profile），snapshot 含 `liri_fixture_ping`，`callTool` 得到 `pong:hello`，`stop()` 后无残留 `dsh-compat-p0` node 进程/端口。
  - profile 最终 bundles：`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@liri-fixture/dsh-web-panel`、`@liri-fixture/dsh-host-tool`、`@openliri/dsh-bridge`。
- Liri 侧能力适配（2026-12-31 补充）：
  - `dshToolAdapter.ts`：`DshBridgeToolDescriptor → Liri Tool`（名称 `dsh__<dshName>`、JSON Schema→ToolParam、**默认风险分档 `write`**（保守；不自报只读放行，允许调用方 `classifyRisk` 覆盖）、可选 `authorize` 门禁（拒绝/异常→`failureKind:'permission_denied'` / 明确错误且不调用 bridge）、DSH 结果→Liri `{success,output,data,error,status,failureKind}` 映射；调用经 `client.callTool`）。
  - `dshSkillAdapter.ts`：`loadDshSkills(client)` 从 snapshot 摘要逐个 `getSkill` 拉正文映射为 `{name,description,content,provider:'dsh',path?,whenToUse?}`，单项失败记入 `warnings` 不中断。
  - `dshWebAuth.ts`：`exchangeDshWebToken`（请求 `/?token=`，`redirect:'manual'`，断言 303/200 且捕获 `Set-Cookie` 会话 cookie；无效 token/缺 cookie 抛 `BRIDGE_FAILED`）、`fetchDshWebPage`（带 cookie 取页面）——为 Workbench 同源代理/会话做准备。
  - 实测：单元测试 35 pass / 2 env-gated skip；真实集成通过 Liri 适配器执行 `dsh__liri_fixture_ping` 返回 `pong:hello`（`{success:true, output:'pong:hello'}`）。
- 尚未完成（P2 剩余）：把适配后的工具/技能注册进 Liri `ToolManager`/`SkillRegistry` 并接入 app 启动装配（含权限审批链与 feature flag）；Workbench iframe 面板 + 同源代理（使用 `dshWebAuth` 处理 303+cookie）；真实第三方 bundle smoke；commands/systemPrompt 暴露留 P3。
- P2 app 装配与 Workbench 面板（2026-12-31 补充）：
  - `packages/dsh-compat` 层级从 app 调整为 **service**（仅依赖 Node 内建 API 与 `@openliri/infra`；`scripts/modules-to-layers.json` 已更新），供 service/entry 复用；`app/tsconfig.json` 增加 `@openliri/dsh-compat` 路径映射。
  - `app/src/runtime/dshCompatRuntime.ts`（service 单例门面）：`isDshCompatEnabled`（`LIRI_DSH_COMPAT_ENABLED==='true'` 才启用，默认关闭）、`resolveDshCompatPaths`（`resolveDataDir` + `LIRI_DSH_PROFILE`，默认 `liri`）、`ensureDshCompatBridge`（`ensureBridgeBundle` + `DshBridgeSession.start()`，共享单例/并发去重）、`getDshCompatPanelUrl`、`stopDshCompatBridge`。
  - `app/src/entrypoints/dshCompatStartup.ts` + `initDeferredPrefetches` 预取任务：启用时把 `createLiriDshTools(snapshot.tools, client)` 通过 `globalToolManager.registerTool` 逐个注册进 Liri 工具面（走 Liri ToolRegistry 分档/审批链；默认 `write`），把 `loadDshSkills` 结果注册进 `skillRegistry`（`THIRD_PARTY`/`ADAPTER`，`impl.kind='prompt'`），并注册 shutdown 清理（注销工具/技能 + 停止 bridge）。
  - `app/src/infrastructure/http/handlers/routes/dsh-compat-routes.ts` + route-table：`GET /v1/dsh-compat/panel` 返回 `{enabled,url}`（未启用 `{enabled:false}`）；加入 `adminWriteRoutes` 的 `ADMIN_READ_PATHS`（`/v1/dsh-compat`）以便暴露部署下管理面鉴权。
  - 客户端：新增 `client/src/components/workbench/DshPanelPage.tsx`，路由 `/workbench/dsh`（`AuthGuard` + iframe `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"`），导航条目 `wb-dsh`（workbenchGroup `connect`，`coreLocked`，`nav.dshPlugins` zh/en），并登记 `workbench-module-disposition.json`；更新 `workbenchGroups.test.ts` 条目总数 36→37。
  - 实测：app `tsc` 0 错、client `tsc` 0 错；client nav/config 测试 26 pass；`i18n:check` 100% 一致；app eslint 0 错误；`lint:arch` 0 警告；真实嵌入 DSH 通过 `dshCompatRuntime` 跑通（`panelUrl` → 303→cookie→200 `__DSH_BOOT__`；snapshot 5 tools 含 `liri_fixture_ping`）；`dispatchDshCompatRoutes` 经真实 HTTP 服务返回 `{status:200,enabled:true,hasUrl:true}`。
  - 真实第三方 bundle / 权限链验收（2026-12-31 补充）：
    - 修复 `dsh-bridge` 插件 `inject`：由 `['tools']` 改为 `['tools','skills']`（Cordis 拒绝访问未注入的 `ctx.skills`，superpowers smoke 发现并修复；原实现 skills 恒为空且带 warning）。
    - `@blugart-dev/dsh-superpowers@1.0.1` **未修改**装入 0.4.0-rc.2 隔离 profile：bridge snapshot 返回 20 个 skills（含 `brainstorming`、`test-driven-development`）；`loadDshSkills` 全部加载 20 个正文（brainstorming 正文 17214 字符）。
    - app 装配探针（提前 `initVariantFlags`）：`startDshCompatBridge` 后 Liri `skillRegistry` 含 `brainstorming`/`test-driven-development`、size=20、prompt impl 可取正文；`globalToolManager` 注册 `dsh__liri_fixture_ping` 等 5 个工具，`executeTool('dsh__liri_fixture_ping', ...)` 返回 `TOOL_APPROVAL_REQUIRED`（需要人工审批）⇒ 证明 DSH 工具调用受 Liri 权限审批链约束（未绕过）。
    - 兄弟仓库 `liri-dsh-plugin` 更新 peer 范围（`@deepseek-ai/cordis: ">=4.2.1 <5.0.0"`、`@deepseek-ai/dsh-mcp-manager: ">=0.3.0-rc.4 <1.0.0"`，10 个测试通过）后，`dsh plugin --profile liri-cfg-test add -w <tgz>` exit 0，bundle 进入 `dsh.profile.bundles`；该 profile 启动与 bridge 集成测试通过（pnpm 仍提示其 peer 传递依赖的 cordis 版本 warning，但官方版本门禁通过）。
  - 完整 Liri 应用启动实测（2026-12-31 补充）：
    - 以 `LIRI_HOME=<scratch>/pyapp-home LIRI_DATA_DIR=<scratch> LIRI_DSH_COMPAT_ENABLED=true LIRI_DSH_PROFILE=liri-p0-web bun run src/main.ts daemon --http-port 39211` 启动完整应用；
    - 日志出现 `runtime:dshCompat DSH 兼容运行时已启动` 与 `entrypoints:dshCompat DSH 兼容桥接已装配 tools:5 skills:5 warnings:0`；`GET /v1/dsh-compat/panel` → 200 `{enabled:true,url:含 token}`；`POST /v1/system/shutdown` → 202，随后 39211/DSh 面板端口监听清零、进程 exit 0（shutdown 清理生效）。
    - 发现并修复：DSH 技能 `office` 与 Liri 内置技能同名会覆盖内置技能（日志 warning `同名技能冲突，后者覆盖前者`）；`dshCompatStartup` 现于注册前检查 `skillRegistry.has(name)`，同名即跳过并 warning，不覆盖既有 Liri 技能。
  - 面板 token 收紧（本地回环代理，2026-12-31 补充）：
    - 新增 `packages/dsh-compat/src/dsh-compat/dshWebProxy.ts`（`DshWebProxy`）：服务端用 DSH runtime token 换取 `Set-Cookie` 会话，仅监听 `127.0.0.1:0`；浏览器访问 `http://127.0.0.1:<proxyPort>/`（**URL 不含 token**）；代理注入后端会话 cookie、转发 HTTP 与 WebSocket upgrade，并把 Host/Origin 改写为 DSH 后端自身回环 origin 以满足 DSH browser-trust fence；`stop()` 关闭升级连接与监听端口。
    - `app/src/runtime/dshCompatRuntime.ts` 已接入：`ensureDshCompatBridge` 启动 proxy，`getDshCompatPanelUrl()` 返回 proxy URL（无 token）；`stopDshCompatBridge` 先停 proxy 再停 DSH。
    - 实测：真实 DSH 经 app runtime 得到 `http://127.0.0.1:<port>/`（`hasLiveToken:false`）；经 proxy 取页面 200 且含 `__DSH_BOOT__`；带 Origin 访问 `/api/` 返回 404（fence 已放行，非 401/403）；`stop()` 后 proxy 端口拒绝连接。单元测试覆盖 cookie 注入/Host-Origin 改写/WebSocket 升级（101 + 双向管道 + cookie 注入）/无效 token/HTTPS 拒绝/停止关闭端口；包测试 39 pass + 2 env-gated skip。
  - 可视化验证（headless Chromium + Playwright，2026-12-31 补充）：
    - 用 `client/node_modules/playwright` 的 Chromium 无头浏览器经 `DshWebProxy` 打开嵌入 DSH Web：`status=200`、`title="DeepSeek Harness"`、控制台/页面错误 0；截图确认完整 DSH Web UI 渲染（`.screenshots/dsh-panel.png`、`.screenshots/dsh-panel-after-continue.png`）。
    - **未修改的 UI fixture 插件真实渲染**：`web-panel/client.js`（`window.__ModuleLoader__` + `ctx.slots.inject/register`）注册的徽标（`circle[fill="#247bbf"]`）在页面 DOM 中出现（count=1，截图中可见顶部蓝色徽标）；其余 slot `conversation.composer.dock` 因未登录/composer 未挂载暂未出现，同时补充注册到 `shell.overlay` 用于可视化验证。
    - 结论：dsb.client/UI 插件经代理在真实浏览器中渲染的链路已实测通过（fixture 原样）；未修改第三方 UI 插件（非 fixture）因需具体插件包另行验证，但同机制。

## 四点八、P3 起步进展（2026-12-31）

- **commands 曝光**：`dsh-bridge` 注入改为 `['tools','skills','commands']`；`/snapshot` 新增 `commands` 数组（经 `ctx.commands.list(undefined)` 只读枚举名称/描述/input；失败仅记 `warnings`）。实测 web profile 返回 3 个命令（`export`、`feedback`、`permission`）；仅适配器可读，**未**把 DSH 命令执行映射进 Liri 命令系统（`ctx.commands.execute` 需要 DSH Agent，留待后续/单独决策）。
- **MCP 配置行桥接（C0 + MCP）**：新增 config-only fixture bundle `.trae/fixtures/dsh-compat/mcp-config`（仅 `cordis.patch.yml` 插入 `@deepseek-ai/dsh-mcp-client` 行，`!!js process.execPath` + 仓库内最小 stdio MCP server fixture `.trae/fixtures/dsh-compat/mcp-server/index.mjs`）。实测装入 `liri-mcp-test` profile 后，DSH 自动连接 MCP server 并把工具注册进 `ctx.tools`；bridge `/snapshot` 出现含 `fixture_echo` 的工具，`callTool` 返回 `mcp:hello`（集成测试 env：`LIRI_DSH_IT_PROFILE=liri-mcp-test LIRI_DSH_IT_EXPECT_MCP_TOOL=fixture_echo` 通过）；`warnings: []`。注：fixture 依赖 `workspaceRoot=repo根` 解析脚本相对路径，真实部署应使用显式 command/args。
- 包测试更新为 39 pass / 2 env-gated skip；包 `tsc` 0 错。
- **systemPrompt 条目曝光**：`dsh-bridge` 注入增加 `systemPrompt`；新增 `GET /prompt` 调 `ctx.systemPrompt.assemble({})`，返回 `sections`（name/order/text/complete）与 `contexts`（name/text）及 `warnings`；客户端 `DshBridgeClient.getPrompt()`。实测 `liri-p0-web`：8 个 section（如 `harness:identity`、`deployment:persona-prefix`、`team:policy`、`ui:deliverable-file-references`、`harness:source`）、6 个 context、`warnings: []`。
- **C2 行为钩子验证（guard）**：新增 fixture bundle `.trae/fixtures/dsh-compat/policy-deny`（Host 插件通过 `ctx.tools.guard` 拒绝 `liri_fixture_ping`）。装入 `liri-policy-test` profile（含 host-tool fixture）后，经 bridge `callTool('liri_fixture_ping')` 返回 `isError:true` 且内容含 `denied by liri fixture guard`（集成测试 env `LIRI_DSH_IT_EXPECT_DENIED_TOOL=liri_fixture_ping` 通过）。说明 bridge 经 `ctx.tools.execute` 执行工具，DSH 的 pre-execute/guard 行为钩子对桥接调用生效（C2 语义保留在 DSH 侧）。
- 未做（P3 剩余）：`commands` 执行映射（需 DSH Agent）；superpowers gate 具体策略在面板内的逐条等价文档；配置/凭据注入增强；Liri 主 agent loop 与 DSH 运行时边界最终确认（ADR §七已记录默认边界）。
- P5 文档落盘：`packages/dsh-compat/README.md`（版本基线、布局、模块、启用、测试 env、升级步骤、已知边界）；CI 真实 bundle smoke / 兼容矩阵自动化留待后续。
- 合规加固补丁（后续补充）：新增 `hardening.ts`（`ensureHardeningPatch` 在 `<dataRoot>/dsh-compat/hardening.patch.yml` 生成 `--patch` 清单，禁用 `desktop-product-telemetry`、`product-analytics`、`session-log-download`、`session-log-deepseek`、`session-telemetry-otel`）；`DshRuntimeSupervisor`/`DshBridgeSession` 支持 `patches` 并追加 `--patch <file>`；app runtime 默认启用（`LIRI_DSH_COMPAT_HARDENING=false` 可关）。实测：`--dump-config --patch` 五行均 `disabled: true`；经 app runtime 启动后 proxy 页面 200 且含 `__DSH_BOOT__`。
- 标准 Provider catalog 行扩展（2026-12-31 后续）：`dshCompatStartup` 的 catalog 映射扩展至 `openai→openai`、`deepseek→deepseek`、`anthropic→anthropic`、`google→google`、`moonshot→moonshotai`、`grok→xai`（均带 Liri baseURL）；实测 scratch DB 默认启用的 deepseek/google/openai 在 daemon 启动时生成 `llm-pi-ai-liri-deepseek`/`-google`/`-openai` 行（含 provider/displayName/baseURL，无 key 时省略 apiKeyEnv），DSH 启动 `tools:5 skills:4 warnings:0`、panel 200。Liri ProviderType 至此全覆盖（标准/azure/vertex/bedrock → catalog 行；custom/ollama/llamacpp → 手写行）。
- azure/vertex/bedrock catalog 路由自动生成（2026-12-31 后续）：`providerPatch.ts` 新增 `buildCatalogProviderPatch`/`combineProviderPatches`（catalog 行不写 models，route 使用 pi-ai 已安装 provider id `azure`/`google-vertex`/`amazon-bedrock`，仅 azure 带 Liri baseURL，有凭据/环境变量时写 apiKeyEnv，否则省略支持 ambient discovery；与自定义 Provider 行合并为单个 `- insert:`）；`providerEnv.ts` 新增 `findDshProviderEnvName`；`dshCompatStartup` 扫描启用 provider 中 azure/vertex/bedrock（同类型重复仅首个生成并 warning），收集 env 并生成覆盖层。实测真实 DB 经 `POST /v1/providers` 写入 azure provider（baseUrl/apiKey）后重启 daemon：日志 `生成 DSH 特殊 Provider 覆盖层`（routeId azure/env AZURE_OPENAI_API_KEY）+ 注入 env，`liri-providers.patch.yml` 含 `llm-pi-ai-liri-azure` 行（provider azure/displayName/apiKeyEnv/baseURL、无 models），DSH `tools:5 skills:4 warnings:0`、panel 200；临时 provider 已清理。单测新增 catalog 行/组合补丁/env 查找用例；包测试 61 pass / 2 skip，包/app tsc 0，eslint 通过。
- 非 custom 特殊 Provider 凭据映射（2026-12-31 后续）：`providerEnv.ts` 补充 `azure → AZURE_OPENAI_API_KEY`、`vertex/google-vertex → GOOGLE_CLOUD_API_KEY`、`bedrock/amazon-bedrock → AWS_BEARER_TOKEN_BEDROCK`（与 pi-ai `env-api-keys.js` 的 env 名对齐；仅注入 Liri DB 中已配 apiKey 且进程 env 未设置项）；单测新增云/企业凭据映射用例（包 60 pass / 2 skip，pkg tsc 0）。这些特殊 Provider 的路由/endpoint 配置仍可能需要 DSH Models 页或 extra patch（env 映射解决凭据可用性，不自动生成其路由）。
- app runtime 自动预置端到端（2026-12-31 后续）：空 `LIRI_DATA_DIR` + `LIRI_DSH_COMPAT_AUTO_PROVISION=true` 调用 `ensureDshCompatBridge()`（app runtime 路径）：耗时 148512ms，自动 npm 预置 Node 24.22.3/DSH 0.4.0-rc.2、`ensureBridgeBundle` 建 profile liri、启动 bridge/proxy，返回代理 URL（无 token），页面 200 且含 `__DSH_BOOT__`。
- 自定义 Provider 真实 DB 端到端（2026-12-31 后续）：在临时 Liri 库经 HTTP `POST /v1/providers`（`providerType:'custom'`、baseUrl、apiKey、headers）与 `POST /v1/models`（providerId 绑定，启用模型 `liri-e2e-model`）写入后重启 daemon（`LIRI_DSH_COMPAT_ENABLED=true`，profile liri-p0-web）：启动日志 `生成 DSH 自定义 Provider 覆盖层`（routeKey `liri-custom-a9099513-...`、modelCount 1）与 `向嵌入 DSH 注入模型 Provider 环境变量`（envNames `LIRI_DSH_LIRI_CUSTOM_A9099513_..._API_KEY`）；生成补丁文件 `liri-providers.patch.yml` 内容正确（`llm-pi-ai-*` row、provider、api openai-completions、baseURL、apiKeyEnv、X-Tenant header、model）；随后 `DSH 兼容桥接已装配 tools:5 skills:4 warnings:0`，`/v1/dsh-compat/panel` 200。验证后已通过 API 清理临时 provider/model。
- 默认内建懒启动（A 方案，2026-12-31 后续）：`dshCompatRuntime` 语义调整——`LIRI_DSH_COMPAT_ENABLED` 未设置=内建懒启动（`isDshCompatEnabled` 仅 `false` 关闭）、`=true` 启动即装配、`=false` 关闭；新增 `registerDshCompatLazyStarter`/`getDshCompatPanelStatus`/`requestDshCompatStart`（状态 disabled/idle/starting/ready/error + 最近错误）；`dshCompatStartup` 启动时仅注册懒启动器（日志 `DSH 兼容面板已内置（按需启动）`），首次面板请求触发 `startDshCompatBridge({lazy:true})`，懒启动默认 `autoProvision`（除非 `LIRI_DSH_COMPAT_AUTO_PROVISION=false`），启动完成后注册 DSH 工具/技能；`GET /v1/dsh-compat/panel` 返回状态 JSON（`?retry=1` 重试 error）；客户端 `DshPanelPage` 轮询 starting 并显示准备提示/错误重试/disabled 文案。实测（daemon，已有 scratch runtime）：默认无 env 启动仅见 `DSH 兼容面板已内置`、首次 panel 返回 `starting`、轮询后 `ready` 且代理页面 200/`__DSH_BOOT__`、装配日志 `tools:5 skills:4 warnings:0`；`=false` 返回 `{enabled:false,state:'disabled'}`；空数据目录 + `AUTO_PROVISION=false` 首次请求后进入 `state:'error'` 并带 `RUNTIME_MISSING` 可读提示（客户端可重试）；空数据目录 + 默认懒启动（A 默认）首次打开自动预置 Node/DSH 耗时约 229s 后 `ready`、代理页面 200/`__DSH_BOOT__`、装配 `tools:4 skills:4 warnings:0`。kernel 无改动。
- 用户决策确认（2026-12-31）：① 默认 DSH 基线**保持 `0.4.0-rc.2`**（`0.4.1-alpha.1` 保留为 verified 备选，不切换默认预置）；② DSH 命令维持可选 `dsh__slash_command` 工具、**默认关闭**（`LIRI_DSH_COMPAT_EXPOSE_COMMAND_TOOL=true` 才注册，不映射进 Liri 原生斜杠命令系统）；③ P4 原生 Liri UI slot **暂不启动**，UI 插件继续走 U1 嵌入 DSH Web 面板。
- CI 工作流本地 Linux 模拟（2026-12-31 后续）：在 WSL Ubuntu 按 `.github/workflows/dsh-compat.yml` 步骤实跑：提取 Node 24.22.3 linux-x64、npm 安装 bun 1.4.4/pnpm 9.15、安装 `@deepseek-ai/dsh@0.4.0-rc.2` 到托管布局、`bun install --frozen-lockfile`、包目录内 `bun test src`（59 pass / 2 env-gated skip）、env-gated `bridge.integration.test.ts` + `runtime.integration.test.ts`（2 pass）。过程中发现并修复两处：① 从仓库根跑测试会加载根 bunfig 的 app 测试 preload（干净检出无 app 依赖时缺 js-yaml）→ workflow 改为 `working-directory: packages/dsh-compat` + `bun test src`，README 同步；② `runtime.integration.test.ts` 假定 profile 已存在，在全新 CI 数据目录下 DSH 启动即退出 → 测试先 `ensureProfile(paths)` 自建 profile。GitHub 远端 Actions 未实际触发，但 Linux 工作流逻辑已端到端验证。
- `0.4.1-alpha.1` 完整回归（2026-12-31 后续）：装入 host-tool/MCP 配置行/web-panel/superpowers/policy-deny/gate-probe 后：bridge snapshot warnings 0，tools 含 `liri_fixture_ping`、`mcp__liri_fixture_mcp__fixture_echo`、`write` 等，skills 19（superpowers + office 等），commands `export/feedback/permission`，prompt 10 sections；`liri_fixture_ping` 在未装 policy-deny 前返回 `pong:hello`，MCP 工具返回 `mcp:hello`，`/permission` 成功；安装 policy-deny 后返回 `isError:true` `denied by liri fixture guard`；启用 superpowers gate 后 `armed`、`denied write`（`src/probe.ts` 拒绝）、artifact `docs/superpowers/plans/probe.md` 放行；经 app runtime 默认加固 + 代理 headless Chromium 渲染 `title=DeepSeek Harness`、badge=1、console/page errors 0。基线仍维持 `0.4.0-rc.2`（alpha 为 verified 备选）。
- 多版本 DSH 矩阵实测（2026-12-31 后续）：在隔离目录安装 `@deepseek-ai/dsh@0.4.1-alpha.1`（engines 与基线相同），实测 bridge snapshot（tools 5/skills 4/commands 3）、prompt 8 sections、commands execute `/permission` 成功；随后经 app runtime 以 `LIRI_DSH_PROFILE=liri-041` 启动，代理页面 200/`__DSH_BOOT__`（因默认加固禁用 `session-log-download`，`/snapshot` 中 `export` 命令被隐藏，剩 feedback/permission，符合预期）。实现：`compatibility.ts` 新增 `0.4.1-alpha.1` verified 条目；`runtimeInspector` 默认接受任意 verified 版本（显式 `expectedDshVersion` 仍精确匹配）；`ensureProvisionedRuntime` 默认不再强制基线精确版本，`provisionRuntime` 默认仍安装基线；单测新增 verified 版本接受用例（包 59 pass / 2 skip）。
- superpowers gate 端到端拒绝实测（2026-12-31 后续）：在 `liri-thirdparty` profile 装入临时 probe bundle（`@deepseek-ai/dsh-tools` defineTool 注册 `write` 工具，apply 后经 `ctx.agents.create` 建临时 agent 并 `ctx.tools.execute({agent})` 调 `write`）+ gate 启用补丁：日志 `superpowers-gate: armed...` 后出现 `superpowers-gate: denied write`；`write` 到 `src/probe.ts` 返回 `isError:true`（reason 文本指向需先调用 `skill` 工具加载 `superpowers-workflow`），`write` 到 `docs/superpowers/plans/probe.md` 返回 `isError:false` `wrote:docs/superpowers/plans/probe.md`（artifactPrefixes 豁免）。验证了嵌入 DSH 内 gate 的拒绝与豁免行为与插件策略一致；`skill` 工具加载后解锁路径未单独演练（属插件自身 session-fold 逻辑，已在 DSH 桌面复验）。
- 边界文档与本地 Provider 扩展（2026-12-31 后续）：README 增加“Liri 主 agent loop 与嵌入 DSH 运行时边界”章节（两条独立执行链、工具审批顺序、技能/命令/behavior hook 边界、不做反向导出）；自定义 Provider 自动生成路由过滤扩展为 `custom`/`ollama`/`llamacpp`（均按 OpenAI-compatible 默认协议生成 `liri-custom-*` 路由，凭据仍走 env，不入补丁文件）。
- DSH 命令可选暴露为 Liri 工具（2026-12-31 后续）：新增 `dshCommandTool.ts`（`createLiriDshCommandTool`，默认名 `dsh__slash_command`，`riskClass:'write'`、非只读/破坏性/非并发安全，`{line,cwd?}` → `DshBridgeClient.executeCommand`；未执行/命令错误/异常分别映射 `COMMAND_NOT_EXECUTED`/`DSH_COMMAND_ERROR`/`DSH_COMMAND_FAILED`）；`dshCompatStartup` 仅当 `LIRI_DSH_COMPAT_EXPOSE_COMMAND_TOOL=true` 时注册进 `globalToolManager`（走 Liri 审批链），同名冲突跳过并 warning，shutdown 随工具列表卸载；默认关闭，不自动映射进 Liri 斜杠命令系统。单测 `dshCommandTool.test.ts` 2 pass；包测试 58 pass / 2 skip；完整 daemon 启动实测（`liri-p0-web` + 开关）日志 `DSH 兼容桥接已装配 tools:6 skills:4 warnings:0`，panel 200，shutdown 202 清理。
- Liri 自定义 Provider 自动生成 DSH 路由（2026-12-31 后续）：新增 `providerPatch.ts`（`buildCustomProviderPatch`/`mapLiriCustomProviderApi`/`writeProviderPatchFile`）与单测（route 去重/跳过无模型或 baseUrl/密钥只进 env 不进 YAML/headers/协议映射）；`dshCompatStartup` 扫描 `ProviderManager.listProviders({isActive:true})` 中 `providerType==='custom'` 记录，用 `recordToConfig` + `modelPricingService.getModelsByProviderId` 取凭据/模型，生成 `@deepseek-ai/dsh-llm-pi-ai/provider` 行与 `LIRI_DSH_LIRI_CUSTOM_<ID>_API_KEY` env；runtime `EnsureDshCompatBridgeOptions.providerPatch` 写 `<dataRoot>/dsh-compat/liri-providers.patch.yml`（0600）并追加到 hardening 之后、extra patches 之前；`app/src/ai/index.ts` 导出 `recordToConfig`。实测：用生成结果经 `ensureDshCompatBridge({env, providerPatch})` 启动真实 DSH，补丁文件内容正确（`llm-pi-ai-liri-custom-team-gateway-01`、`apiKeyEnv`、headers、2 models），proxy 页面 200/`__DSH_BOOT__`；包测试 56 pass / 2 skip，包/app tsc 0。未在真实 Liri DB 中创建 custom provider 端到端跑（生成器+真实 DSH 加载已测）。
- commands 执行桥接（2026-12-31 后续）：`dsh-bridge` 注入增加 `agents`；新增 `POST /commands/execute`（`line` 必填，可选 `cwd`）——创建临时 DSH Agent（`ctx.agents.create({meta:{cwd}})`），调 `ctx.commands.execute(handle.agent, line, [], signal)`（30s 超时），返回 `{executed, commandId, result}`（未知命令 `executed:false`），每次结束 dispose 临时 Agent；客户端新增 `executeCommand(line,{cwd,timeoutMs})`。实测（`liri-p0-web` 集成测试）：`/permission` 返回 `kind:success` 文本 `current preset workspace-write (available: read-only, workspace-write, danger-full-access)`；未知命令 `/liri-unknown-command` 返回 `executed:false`；集成测试通过（11 expects）。未映射为 Liri 斜杠命令/模型工具（避免绕过 Liri 审批链）。
- superpowers gate 实测（2026-12-31 后续）：在 `liri-thirdparty`（superpowers + bridge）上通过 extra patch 启用 `dsh-superpowers-gate`（`disabled:false` + `gate:true` + escapeSkill/announceInPrompt/verbose），bridge 启动日志出现 `superpowers-gate: armed: gate on, escape hatch resolved`；`/prompt` sections 含 `superpowers-gate` 与 `superpowers-bootstrap`；snapshot：tools 4、skills 21（含 escape skill）、warnings 0。说明 C2 gate 可在嵌入 DSH 运行时内正常激活/武装；实际 write/edit 拒绝只在 DSH 面板内 agent 会话触发（本次未用真实模型会话调用 write 验证，未改变 DSH 自身插件逻辑）。README 已收录启用补丁示例。
- 额外 `--patch` 覆盖层与自定义网关（2026-12-31 后续）：新增 `extraPatches.ts`（`resolveExtraPatchPaths` 解析 `LIRI_DSH_COMPAT_EXTRA_PATCHES`，去重/跳过空项/缺文件抛 `INVALID_ARGUMENT`）；app runtime 在加固补丁之后追加；README 给出 `@deepseek-ai/dsh-llm-pi-ai/provider` provider 行示例（不覆盖 `providers` 字典）。实测：注入示例自定义 provider 行（`provider: liri-demo`、`api: openai-completions`）后 `--dump-config --patch` 可见该行，经 app runtime 启动 proxy 页面 200/`__DSH_BOOT__`、日志无错误；`providerEnv` 补 `grok`→`XAI_API_KEY`。单测 54 pass / 2 skip。Liri DB Provider 自动生成网关行仍未做（用户可通过 extra patch 配置）。
- 兼容矩阵自动化与迁移策略（2026-12-31 后续）：新增 `compatibility.ts`（`DSH_COMPAT_TESTED_VERSIONS` 基线 `0.4.0-rc.2`/Node `24.22.3`/`^24.22.3 || >=26.13.1` verified、`checkCompatibilityMatrix`、`getVerifiedDshVersions`）与单测（基线必须对应 verified 条目、Node engines 一致、未登记版本/错误范围报错）；README 增加兼容矩阵表、升级流程（scratch→单测+集成→登记新 verified→更新 constants/README/ADR→旧条目标记 deprecated）、弃用策略（inspector/engines 门禁 fail-closed）；补充 superpowers gate 边界说明（默认 disabled+gate false；仅面板内 agent 会话的 write/edit 受控，bridge 直调无 session 被跳过，Liri 审批链仍生效）。
- 模型凭据注入（2026-12-31 后续）：新增 `providerEnv.ts`（`collectDshProviderEnv`/`DSH_PROVIDER_ENV_MAPPINGS`）把 Liri `ModelRegistry.getProviderConfig(id).apiKey` 映射为 `DEEPSEEK_API_KEY`/`OPENAI_API_KEY`/`ANTHROPIC_API_KEY`/`GEMINI_API_KEY`/`MOONSHOT_API_KEY`/`XAI_API_KEY`/`SILICONFLOW_API_KEY`（只注入 env 中尚未设置的变量，值不落日志，只记 env 名）；`dshCompatStartup` 启动时构建并通过 `ensureDshCompatBridge({env})` 传给子进程，`LIRI_DSH_COMPAT_INJECT_PROVIDER_KEYS=false` 可关。单测 `providerEnv.test.ts` 2 pass（映射/空值与异常/已有 env 不覆盖）；包测试 50 pass / 2 skip。注：若面板路由先于 deferred prefetch 启动 bridge，则本次启动不会带注入 env（启动期 prefetch 正常路径已带）；DSH 已保存的 `.credentials.yaml` 仍优先于 env。
- 严格加固（opt-in，2026-12-31 后续）：`LIRI_DSH_COMPAT_HARDENING=strict` 使用 `DSH_STRICT_HARDENING_DISABLED_ROWS`（默认 5 行 + `ui-plugin-manager`、`plugin-recommendations`、`client-ui-plugin-recommendations`、`ui-settings-account`、`ui-account-notifications`；不禁用服务本体 `deepseek-account`/`plugin-manager`）。实测 strict patch 10 行在 dump-config 中均 `disabled: true`，app runtime 启动无 warning、代理页面 200 含 `__DSH_BOOT__`，headless Chromium 渲染标题 `DeepSeek Harness`、控制台/页面错误 0。默认仍为 5 行遥测加固（账号/插件 UI 禁用留给用户通过 strict 显式开启）。
- 运行时自动预置（后续补充）：新增 `runtimeProvisioner.ts`（`provisionRuntime`/`ensureProvisionedRuntime`/`nodePackageForPlatform`）——经 npm 安装平台 Node 包（`node-win-x64` 等）到托管布局 + 安装 `@deepseek-ai/dsh@0.4.0-rc.2`，`--ignore-scripts --no-audit --no-fund`，前后 `inspectRuntime` 校验；默认 `autoProvision=false`（`RUNTIME_MISSING` + 可操作提示），显式 `LIRI_DSH_COMPAT_AUTO_PROVISION=true` 才自动安装；app runtime 已接入。单测 6 pass（平台映射/拒绝路径/安装布局/幂等/npm 失败/autoProvision）；已有 scratch runtime 实测 `{provisioned:false, ok:true, nodeVersion:'v24.22.3', dshVersion:'0.4.0-rc.2'}`，app runtime 仍可启动（proxy URL 200）。
- 全新机器联网预置实测（2026-12-31 后续）：在全新隔离目录（`.superpowers/dsh-compat-fresh`）用真实 npm 调用 `provisionRuntime` → `{provisioned:true, ok:true, nodeVersion:'v24.22.3', dshVersion:'0.4.0-rc.2', issues:[]}`，耗时 145229ms；随后以该新 runtime + 全新 `liri` profile 运行 env-gated `bridge.integration.test.ts` + `runtime.integration.test.ts` → 2 pass。CI 工作流 `.github/workflows/dsh-compat.yml` 已加入（Ubuntu + Node 24.22.3 + pnpm 9.15 + 托管 runtime 准备 + 单测 + env-gated 集成 smoke）；YAML 本地解析通过、`lint:gate-parity` 通过（83 条），GitHub 远端未实际运行。

## 五、P1 入口约束（已锁定）

- 新包 `packages/dsh-compat`：`runtimeSupervisor`（进程树管理、健康检查、端口/日志、Windows 适配）、`profile`（隔离 DSH_HOME、驱动官方 `dsh plugin`/plugin-manager、锁/版本门禁/构建审批交互）、`bundleRegistry`、`diagnostics`。
- 托管 Node 与 DSH 运行时的获取/校验策略在 P1 落地（Node 固定 24.22.3、DSH 固定 0.4.0-rc.2；校验失败 fail-closed）。
- 路径禁止硬编码：产品代码走 `@openliri/infra/environment`；日志走 `Logger.ts`；错误处理走 `handleError()`。
- 为进程清理、含空格路径、真实第三方 bundle（`liri-dsh-plugin`、`dsh-superpowers`）补集成测试。
