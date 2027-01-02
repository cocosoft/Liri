# 配置指南

> 更新：2026-12-25（发版前文档订正，替换过时的 `PORT`/`bash_exec` 示例）

## 配置层级

Liri 的配置从高到低生效：

1. **环境变量 / `.env`**：运行时注入，优先级最高（模板见 `app/.env.example`）。
2. **配置文件**：`app/config/startup.yaml`（启动/模块/网关）、
   `app/config/governance.json`（治理开关）、`~/.pyapp/settings.json`（用户级设置）。
3. **代码默认值**：未配置项使用代码内置默认值。

> `.env` 与用户级数据目录不应提交到仓库；请勿把密钥写入文档或配置模板。

## 环境变量

以 `app/.env.example` 为唯一模板，常用项：

| 变量 | 说明 | 必需 |
|---|---|---|
| `PROVIDER_{NAME}_KEY` | 统一格式的供应商 API Key（如 `PROVIDER_DEEPSEEK_KEY`） | AI 功能必需（任选一种格式） |
| `PROVIDER_{NAME}_BASE_URL` / `PROVIDER_{NAME}_MODEL` | 对应供应商地址/模型 | 否 |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` | 旧版专用变量（向后兼容，`PROVIDER_*` 优先） | AI 功能必需（与上二选一） |
| `LIRI_HTTP_PORT` | HTTP 监听端口，默认 `18990` | 否 |
| `LIRI_HTTP_HOST` | HTTP 监听地址，默认 `127.0.0.1` | 否 |
| `LIRI_JWT_SECRET` | 企业版 JWT 验签密钥；未配置时 JWT 认证 fail-closed | 否 |
| `LOG_LEVEL` / `LOG_FILE` | 日志级别与文件路径 | 否 |
| `DATABASE_PATH` | SQLite 数据库路径，默认 `app/data/py_copilot.db` | 否 |
| `PERMISSION_MODE` | 权限模式（默认 `DEFAULT`） | 否 |
| `MAX_CONCURRENT_REQUESTS` / `REQUEST_TIMEOUT` | 并发与请求超时 | 否 |
| `TOOL_EXECUTION_TIMEOUT` | 工具执行超时（毫秒） | 否 |
| `SECURITY_*` | 安全审计/输入校验/路径检查等开关 | 否 |

## 配置文件

### `app/config/startup.yaml`

启动配置（版本 `1`），控制：

- `mode` / `debug` / `verbose`
- `modules.enabled` / `modules.disabled`：模块启停列表
- `plugins.autoLoad` / `allowedSources` / `blacklist`
- `gateway.enabledChannels`：启用的网关通道

### `app/config/governance.json`

治理配置示例：

```json
{
  "enabled": false,
  "enforcePermission": true,
  "enforceSandbox": false,
  "enforceHooks": true,
  "enforceFeatureFlags": true,
  "maxExecutionTimeMs": 300000,
  "allowParallelExecution": true
}
```

权限策略的细粒度规则见 `app/config/permissions.yaml`；会话压缩/裁剪策略见
`app/config/session-compaction.json`、`session-policy.json`、`session-pruning.json`。

### 用户级设置

运行期用户设置在 `~/.pyapp/settings.json`（由设置页与配置 API 读写）；不要把
用户级文件与仓库示例混用。

## 端口与地址

- 默认 HTTP 监听 `127.0.0.1:18990`；端口默认值单一事实来源：
  `packages/kernel/src/core/ports.ts`。
- 修改端口只需设置 `LIRI_HTTP_PORT`（客户端 Vite 代理与 Playwright 会跟随）。
- Docker 部署由镜像内环境变量覆盖为 `3000` / `0.0.0.0`。

## 路径与运行目录

路径解析统一走 `@openliri/infra/environment` 的 resolver；业务代码不要直接读取这些 env。

| 变量 | 解析器 | 优先级 / 默认 | 说明 |
|---|---|---|---|
| `LIRI_HOME` | `resolvePyappHome()` | `setUserDataDirOverride()` > `LIRI_HOME` > `~/.pyapp` | 用户级根目录（`resolveBuiltinPyappHome()` 不含运行时 override） |
| `LIRI_DATA_DIR` | `resolveDataDir()` | `setUserDataDirOverride()`（取 `<override>/data`）> `LIRI_DATA_DIR` > `<用户数据根>/data` | 数据目录（第二层） |
| `LIRI_PROJECT_DIR` | `resolveProjectRoot()` | `LIRI_PROJECT_DIR` > 编译 exe 目录（仅 cwd 为空/根时）> `INIT_CWD` > `process.cwd()` | 项目根；`<root>/app` 归一为 `<root>` |
| `OUTPUT_DIR` | `resolveOutputDir()` | `<resolvePyappHome()>/output`，由 `main.ts` 启动注入 | AI 生成文件目录；源码用 resolver，env 仅供子进程继承 |
| `DOWNLOADS_DIR` | `resolveDownloadsDir()` | `<resolvePyappHome()>/downloads`，由 `main.ts` 启动注入 | AI 下载材料目录；同上 |

## 运行时查看

```bash
# 健康状态/端口/版本
curl http://127.0.0.1:18990/v1/health/report
```

CLI 交互命令（如 `/config`）的帮助以当前命令实现为准；参数校验失败时命令会明确报错。
