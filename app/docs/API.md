# API 参考

> 更新：2026-12-25（发版前文档订正 + 文档漂移治理接入；同步会话事件追踪/文档编辑/附件/输入队列/轮次回退端点生成物）

本文件是面向开发者的 API 入口说明。**前后端接口的权威清单**以
`.trae/docs/api-spec.md` 为准；**实现**以以下目录/文件为准：

- 后端 HTTP 路由注册：`app/src/infrastructure/http/handlers/routes/`
- 模型管理 API：`app/src/ai/ModelManagementAPI.ts`
- 客户端接口映射：`client/src/services/endpoints.ts`
- Tauri 命令：`client/src-tauri/src/lib.rs`

> 旧版本文件中的 `import ... from './api/...'`、`src/services/...` 等示例与当前目录
> 结构不一致（相关实现已迁移/重构），已删除过时示例，避免误导。请直接查阅上述路径。

## 基础约定

- HTTP 服务默认监听 `http://127.0.0.1:18990`（端口单一事实来源：
  `packages/kernel/src/core/ports.ts`；可用 `LIRI_HTTP_PORT` 覆盖）。
- API 路径统一以 `/v1/` 开头（健康检查等少量端点除外）。
- 认证：需要鉴权的请求携带 `Authorization: Bearer <token>`；本地默认共享密钥由
  Tauri 侧或本地配置注入。
- 请求/响应体为 JSON（语音上传等场景除外，见 `api-spec.md`）。

## 常用端点速查

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/health/report` | 健康检查/运行状态报告（无需认证） |
| GET | `/v1/app/info` | 应用信息：`version` / `dataDir` / `pyappHome` / `modules.enabled[]` / `modules.disabled[]`（后端模块启停同源） |
| GET | `/v1/sessions` | 会话列表；`?includeArchived=true` 包含已归档会话 |
| GET | `/v1/sessions/{id}/observation` | 会话读取切面 opening 快照 |
| GET | `/v1/sessions/{id}/turn-outline` | 全日志轮次轮廓 |
| GET | `/v1/sessions/{id}/export?format=md\|json&redact=1` | 只读导出会话转录（默认脱敏） |
| GET/POST | `/v1/agents/tasks` | Agent 任务列表/创建 |
| POST | `/v1/agents/tasks/execute` | 执行 Agent 任务 |
| GET | `/v1/agents/tasks/history` | Agent 任务历史 |
| PUT/DELETE | `/v1/agents/tasks/{id}` | 更新/删除 Agent 任务 |
| GET | `/v1/notebooks` | Notebook 列表（支持 `?action=search&query=&limit=`） |

完整端点、请求方法、参数与状态码请查 `.trae/docs/api-spec.md`；全量端点清单（自动生成、
与客户端/后端事实源对拍）见 [endpoint-inventory.md](../../.trae/docs/generated/endpoint-inventory.md)
（`cd app && bun run docs:gen` 生成，`bun run docs:check` / `bun run lint:doc-api` 校验）。
本文档不重复维护大表，避免再次漂移。

## 相关文档

- 配置说明：[配置与安全/configuration.md](配置与安全/configuration.md)
- 安装与启动：[快速入门/installation.md](快速入门/installation.md)
- 工具参考：[工具参考/index.md](工具参考/index.md)
- 渠道接入：[渠道/](渠道/)
- 模块开发：[模块开发规范.md](模块开发规范.md)
