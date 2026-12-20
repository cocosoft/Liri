// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-20（P1 Docker 一键体验）：Docker 辅助脚本/文档守卫。
 *
 * 锁住已修的坑：
 * - `app/docker/Makefile` 与 `docker-run.bat` 此前把 compose 路径写成 `../docker-compose.yml`
 *   （实际文件在 `app/docker/docker-compose.yml`）⇒ 一键命令必报找不到 compose 文件；
 * - 镜像默认 CMD 已改为 daemon ⇒「交互模式」必须显式覆盖命令 `bun /app/dist/pyapp.js`；
 * - build 变体参数 `BUILD_VARIANT` 真正可用；文档不再写已过时的事实（curl /health、bun:latest）。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '../../..');

function read(relative: string): string {
  return readFileSync(join(REPO_ROOT, relative), 'utf-8');
}

describe('Docker 一键体验：compose 路径与交互模式', () => {
  test('Makefile 使用脚本目录下的 docker-compose.yml，交互模式显式覆盖 daemon CMD', () => {
    const makefile = read('app/docker/Makefile');
    expect(makefile).toContain('COMPOSE_FILE := docker-compose.yml');
    expect(makefile).toContain(
      'COMPOSE_CMD := docker compose -f $(COMPOSE_FILE)'
    );
    expect(makefile).not.toContain('../$(COMPOSE_FILE)');
    expect(makefile).toContain(
      '$(COMPOSE_CMD) run --rm app bun /app/dist/pyapp.js'
    );
  });

  test('docker-run.bat 使用当前目录的 docker-compose.yml，交互模式覆盖 daemon CMD', () => {
    const bat = read('app/docker/docker-run.bat');
    expect(bat).toContain('set COMPOSE_FILE=docker-compose.yml');
    expect(bat).not.toContain('..\\docker-compose.yml');
    expect(bat).toContain(
      'docker compose -f %COMPOSE_FILE% run --rm app bun /app/dist/pyapp.js'
    );
    expect(bat).not.toContain('Liri-app:latest');
  });

  test('Makefile 与 docker-run.bat 提供 mcp / shell 快捷入口，文档同步', () => {
    const makefile = read('app/docker/Makefile');
    expect(makefile).toMatch(
      /\.PHONY: mcp\nmcp:\n\t\$\(COMPOSE_CMD\) run --rm app bun \/app\/dist\/pyapp\.js mcp/
    );
    expect(makefile).toMatch(
      /\.PHONY: shell\nshell:\n\t\$\(COMPOSE_CMD\) run --rm app \/bin\/sh/
    );

    const bat = read('app/docker/docker-run.bat');
    expect(bat).toContain('if "%1"=="mcp" goto mcp');
    expect(bat).toContain('if "%1"=="shell" goto shell');
    expect(bat).toContain(
      'docker compose -f %COMPOSE_FILE% run --rm app bun /app/dist/pyapp.js mcp'
    );
    expect(bat).toContain(
      'docker compose -f %COMPOSE_FILE% run --rm app /bin/sh'
    );

    const doc = read('app/docs/安装部署/docker.md');
    expect(doc).toContain('make mcp');
    expect(doc).toContain('make shell');
    expect(doc).toContain('docker-run mcp');
    expect(doc).toContain('docker-run shell');
  });
});

describe('Docker 一键体验：构建变体参数与文档一致性', () => {
  test('Dockerfile / compose 支持 BUILD_VARIANT（默认 coding）', () => {
    const dockerfile = read('app/docker/Dockerfile');
    expect(dockerfile).toContain('ARG BUILD_VARIANT=coding');
    expect(dockerfile).toContain(
      'bun run scripts/build-variant.ts --variant=${BUILD_VARIANT}'
    );
    const compose = read('app/docker/docker-compose.yml');
    expect(compose).toContain('BUILD_VARIANT: ${BUILD_VARIANT:-coding}');
  });

  test('docker.md 不再写已过时的事实（curl /health / bun:latest / 待实施）', () => {
    const doc = read('app/docs/安装部署/docker.md');
    expect(doc).toContain('oven/bun:1.4.2');
    expect(doc).toContain('/v1/health/report');
    expect(doc).toContain('bun /app/dist/pyapp.js');
    expect(doc).not.toContain('curl http://localhost:3000/health');
    expect(doc).not.toContain('oven/bun:latest');
    expect(doc).not.toContain('待 build-variant-optimization P0-2 实施');
  });
});
