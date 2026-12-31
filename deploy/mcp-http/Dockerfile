# Liri Office / Media MCP Streamable HTTP 镜像示例
# 构建（仓库根目录）：docker build -f deploy/mcp-http/Dockerfile -t liri-mcp-http .
FROM oven/bun:1.4.4

WORKDIR /workspace

# 仅复制根 workspace 清单与 packages，安装独立 MCP 依赖
COPY package.json bun.lock ./
COPY packages ./packages
RUN bun install --frozen-lockfile --production

ENV MCP_HTTP_HOST=0.0.0.0 \
    OFFICE_MCP_HTTP_PORT=3333 \
    MEDIA_MCP_HTTP_PORT=3334 \
    OFFICE_MCP_WORKSPACE_ROOT=/workspace/artifacts \
    MEDIA_MCP_WORKSPACE_ROOT=/workspace/artifacts

RUN mkdir -p /workspace/artifacts && chown -R bun:bun /workspace
USER bun

EXPOSE 3333 3334

CMD ["bun", "run", "packages/office-mcp/src/httpServer.ts"]
