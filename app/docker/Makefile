# =============================================================================
#  Liri — Docker 一键管理
#  用法：
#    进入 app/docker/ 目录后执行：
#      make setup     一键配置 + 构建
#      make build     构建镜像
#      make run       交互模式（等同双击 exe）
#      make mcp       MCP 服务
#      make shell     进入容器 shell
#      make up        后台服务模式
#      make logs      查看日志
#      make down      停止服务
#      make clean     清理镜像和数据
# =============================================================================

COMPOSE_FILE := docker-compose.yml
COMPOSE_CMD := docker compose -f $(COMPOSE_FILE)

# ── 一键配置 + 构建 ──
.PHONY: setup
setup: check-env build
	@echo "✅ 配置完成。运行 make run 进入交互模式"

# ── 构建镜像 ──
.PHONY: build
build:
	$(COMPOSE_CMD) build

# ── 交互模式（等同 Windows 版双击 exe；镜像默认 CMD 是 daemon，这里显式覆盖） ──
.PHONY: run
run:
	$(COMPOSE_CMD) run --rm app bun /app/dist/pyapp.js

# ── MCP 服务 ──
.PHONY: mcp
mcp:
	$(COMPOSE_CMD) run --rm app bun /app/dist/pyapp.js mcp

# ── 进入容器 shell ──
.PHONY: shell
shell:
	$(COMPOSE_CMD) run --rm app /bin/sh

# ── 后台服务模式 ──
.PHONY: up
up:
	$(COMPOSE_CMD) up -d

# ── 查看日志 ──
.PHONY: logs
logs:
	$(COMPOSE_CMD) logs -f

# ── 停止服务 ──
.PHONY: down
down:
	$(COMPOSE_CMD) down

# ── 清理 ──
.PHONY: clean
clean:
	$(COMPOSE_CMD) down -v --remove-orphans
	-docker rmi ghcr.io/cocosoft/liri:prod 2>/dev/null

# ── 检查 .env ──
.PHONY: check-env
check-env:
	@if [ ! -f ../.env ]; then \
		echo "📝 未找到 .env 文件，正在从 .env.example 创建..."; \
		cp ../.env.example ../.env; \
		echo "⚠️  请编辑 ../.env 填入 DEEPSEEK_API_KEY 等配置"; \
	fi
