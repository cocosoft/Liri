# Office / Media MCP 远程部署指南（Streamable HTTP）

> 版本：`0.1.0`（协议 schema 1）  
> 目标：把 `office-mcp` / `media-mcp` 从本地 stdio 扩展为可部署的远程 MCP 服务。

## 1. 传输模式对照

| 模式 | 入口 | 适用场景 |
|---|---|---|
| stdio | `packages/office-mcp/src/server.ts`、`packages/media-mcp/src/server.ts` | Liri/DSH 本地客户端直接拉起进程；默认最安全 |
| Streamable HTTP | `packages/office-mcp/src/httpServer.ts`、`packages/media-mcp/src/httpServer.ts` | GitHub 仓库发布后部署到 VPS / Render / Fly.io / Cloud Run 等，供远程 MCP Client 连接 |

## 2. 本地启动 HTTP MCP

```bash
# office-mcp（默认 127.0.0.1:3333/mcp）
MCP_HTTP_AUTH_TOKEN=dev-token \
  bun run packages/office-mcp/src/httpServer.ts

# media-mcp（默认 127.0.0.1:3334/mcp；按子域启动）
MCP_HTTP_AUTH_TOKEN=dev-token \
MEDIA_MCP_DOMAIN=image \
  bun run packages/media-mcp/src/httpServer.ts
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `MCP_HTTP_HOST` | `127.0.0.1` | 监听地址；非 loopback 主机必须配置 `MCP_HTTP_AUTH_TOKEN` |
| `MCP_HTTP_AUTH_TOKEN` | 无 | Bearer token；所有 `/mcp` 请求需 `Authorization: Bearer <token>` |
| `MCP_HTTP_ALLOW_INSECURE` | 未开启 | 仅开发/隔离环境显式允许无 token 的非 loopback 监听 |
| `MCP_HTTP_PATH` / `OFFICE_MCP_HTTP_PATH` / `MEDIA_MCP_HTTP_PATH` | `/mcp` | MCP 路径 |
| `OFFICE_MCP_HTTP_PORT` / `MEDIA_MCP_HTTP_PORT` | `3333` / `3334` | 服务端口 |
| `MCP_HTTP_PORT` | — | 通用端口回退（两个服务同时运行时不建议使用） |
| `OFFICE_MCP_WORKSPACE_ROOT` / `MEDIA_MCP_WORKSPACE_ROOT` | `process.cwd()` | 产物读写工作区根，越界返回 `workspace_escape` |
| `MEDIA_MCP_DOMAIN` | `image` | media 子域：`image` / `video` / `audio` |

> 健康检查：`GET /healthz`（无需 token，返回 `{ ok, service, sessions }`）。

## 3. MCP Client 配置

通用 HTTP 客户端配置：

```json
{
  "mcpServers": {
    "office": {
      "type": "http",
      "url": "https://office-mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_HTTP_AUTH_TOKEN}"
      }
    },
    "media": {
      "type": "http",
      "url": "https://media-mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_HTTP_AUTH_TOKEN}"
      }
    }
  }
}
```

Liri 侧通过 `MCPServerManager` 配置同结构的 `url` + `headers` 即可复用现有 Streamable HTTP client；`officeMcpBridge`/`mediaMcpBridge` 仍会优先使用宿主配置的 MCP server，失败时回退内置能力包。

## 4. 独立冒烟

```bash
MCP_HTTP_AUTH_TOKEN=dev-token \
  bun run app/scripts/smoke-mcp-http.ts http://127.0.0.1:3333/mcp
```

脚本执行 `initialize → tools/list → resources/list → prompts/list` 并输出工具清单。

## 5. Docker 部署

示例镜像文件：[deploy/mcp-http/Dockerfile](../../deploy/mcp-http/Dockerfile)。

```bash
docker build -f deploy/mcp-http/Dockerfile -t liri-mcp-http .
docker run --rm -p 3333:3333 \
  -e MCP_HTTP_HOST=0.0.0.0 \
  -e MCP_HTTP_AUTH_TOKEN=change-me \
  -e OFFICE_MCP_WORKSPACE_ROOT=/workspace/artifacts \
  -v "$PWD/artifacts:/workspace/artifacts" \
  liri-mcp-http
```

启动 media 服务时覆盖命令：

```bash
docker run --rm -p 3334:3334 \
  -e MCP_HTTP_HOST=0.0.0.0 \
  -e MCP_HTTP_AUTH_TOKEN=change-me \
  -e MEDIA_MCP_DOMAIN=image \
  -e MEDIA_MCP_HTTP_PORT=3334 \
  -e MEDIA_MCP_WORKSPACE_ROOT=/workspace/artifacts \
  liri-mcp-http bun run packages/media-mcp/src/httpServer.ts
```

## 6. GitHub Actions 自动化

仓库提供 [.github/workflows/mcp-http.yml](../../.github/workflows/mcp-http.yml)：

- 每次相关改动运行 `mcpHttpTransport.test.ts`；
- 启动 office/media HTTP server，校验 `/healthz`，用独立 MCP Client 冒烟；
- 不保存任何密钥，CI token 为一次性测试值。

## 7. 云平台建议

- **VPS / Fly.io / Render / Railway**：直接运行 Docker 镜像，前置 Caddy/Nginx 终止 TLS；
- **Google Cloud Run**：使用容器镜像，设置 `MCP_HTTP_AUTH_TOKEN` 为 Secret，监听 `0.0.0.0` 与平台 `PORT`（用 `MCP_HTTP_PORT`）；注意会话表在进程内存中，多实例需会话粘性或单实例；
- **Cloudflare Workers**：当前 HTTP 入口基于 Node `node:http`，Workers 需改用 SDK `WebStandardStreamableHTTPServerTransport` 的独立 Worker 入口（本仓库示例未包含）。

## 8. 安全与限制

- 默认只监听 loopback；非 loopback 无 token 或未显式 `MCP_HTTP_ALLOW_INSECURE=true` 会拒绝启动；
- 会话存于进程内存（stateful），重启后会话失效，需重新连接；暂不支持跨实例共享会话；
- HTTP MCP 工具仍保留工作区路径校验、不内联 base64、不返回凭据；但宿主层权限/审批不跨进程传递，远程部署应配合鉴权网关与独立工作区；
- 不要把真实 API Key / 邮箱密码写入仓库、镜像层或日志；使用平台 Secret / 环境变量注入。
