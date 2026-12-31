// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * sandbox-handlers.ts — 沙箱配置与状态 HTTP handler（S1）
 *
 * 暴露：
 * - GET /v1/sandbox/config    沙箱配置（enabled + permissionLevel）
 * - PUT /v1/sandbox/config    更新沙箱配置（持久化 + 运行时同步）
 * - GET /v1/sandbox/status    沙箱运行时状态（约束/进程/资源/违规）
 *
 * 配置持久化于 config.json（sandbox.enabled / sandbox.permissionLevel）。
 * 权限级别运行时消费点：WorkspaceManager.getDefaultPermissions()（新沙箱工作空间授权）。
 */

import type http from 'http';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { sendError, readRequestBody } from './handler-utils';
import { configManager } from '@openliri/infra/config';
import { resolveProjectRoot } from '@openliri/infra/environment';
// 2026-10-01 D-200（子批 C）：原**静态**导入 `@modules/sandbox`（app 层）4 个值符号
// （`SandboxManager` · `processRegistry` · `resourceLimitManager` · `globalWorkspaceManager`）
// ⇒ `infrastructure -> app` 倒挂。改经 **core SPI 端口** `ISandboxPort.getRuntimeStatus()`
// （服务层 → core 为下行，合法）；端口按 CS01 复用既有端口，不另立。
import { resolveSandbox } from '@openliri/kernel/spi';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';
import { securityIntegrationService } from '@openliri/infra/security';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('http:sandbox-handlers');

/** 沙箱权限级别（与 PERMISSION_SANDBOX_DEFAULT 取值一致） */
export type SandboxPermissionLevel = 'full' | 'standard' | 'readonly';

const VALID_PERMISSION_LEVELS: SandboxPermissionLevel[] = [
  'full',
  'standard',
  'readonly',
];

/**
 * P0（2026-12-07）：Windows 控制面完整性巡检 / 自愈。
 *
 * 实现经 `ISandboxPort` 转发（infrastructure 不直接 import app 工具层）。
 */
export type IntegrityScopeQuery =
  | { cwd?: string; scan: boolean }
  | { error: string };

/** 解析最近存在祖先的 realpath，避免 symlink/junction 把作用域逃出 projectRoot */
function canonicalizeIntegrityPath(input: string): string {
  const abs = resolve(input);
  let probe = abs;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(probe);
      return suffix.length === 0 ? real : resolve(real, ...suffix.reverse());
    } catch {
      const parent = resolve(probe, '..');
      if (parent === probe) return abs;
      const part = relative(parent, probe);
      if (part) suffix.push(part);
      probe = parent;
    }
  }
}

function isWithinCanonicalRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  );
}

/** cwd 相对路径按 projectRoot 解析；规范化后必须仍在 projectRoot 内 */
function resolveScopedIntegrityCwd(
  rawCwd: string,
  projectRoot: string
): { path: string } | { error: string } {
  const root = canonicalizeIntegrityPath(resolve(projectRoot));
  const target = canonicalizeIntegrityPath(resolve(projectRoot, rawCwd));
  if (!isWithinCanonicalRoot(root, target)) {
    return { error: 'cwd 必须位于项目根目录内' };
  }
  return { path: target };
}

export function parseIntegrityScopeQuery(
  rawUrl: string | undefined,
  projectRoot: string
): IntegrityScopeQuery {
  let url: URL;
  try {
    url = new URL(rawUrl ?? '/', `http://${LOCAL_HTTP_HOST}`);
  } catch {
    return { error: '非法请求 URL' };
  }
  const rawCwd = url.searchParams.get('cwd')?.trim();
  const scanParam = url.searchParams.get('scan');
  const explicitScan =
    scanParam === '1' || scanParam === 'true'
      ? true
      : scanParam === null
        ? undefined
        : false;
  if (!rawCwd) return { scan: explicitScan === true };
  const scoped = resolveScopedIntegrityCwd(rawCwd, projectRoot);
  if ('error' in scoped) return scoped;
  // 带 cwd 的巡检默认扫描子孙，避免只检查 worktree 根返回假绿
  return { cwd: scoped.path, scan: explicitScan ?? true };
}

export function parseIntegrityRepairOptions(
  rawBody: string,
  projectRoot: string
): { includeProjectRoot: boolean; cwd?: string } | { error: string } {
  const body = rawBody.trim();
  if (!body) return { includeProjectRoot: false };
  let parsed: { includeProjectRoot?: unknown; cwd?: unknown };
  try {
    parsed = JSON.parse(body) as {
      includeProjectRoot?: unknown;
      cwd?: unknown;
    };
  } catch {
    return {
      error: '请求体必须是合法 JSON（例如 {"includeProjectRoot":true}）',
    };
  }
  // #2117：校验 JSON body 必须为普通对象，null/数组/基础类型返回 400
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: '请求体必须是 JSON 对象' };
  }
  if (
    parsed.includeProjectRoot !== undefined &&
    typeof parsed.includeProjectRoot !== 'boolean'
  ) {
    return { error: 'includeProjectRoot 必须是布尔值' };
  }
  if (parsed.cwd !== undefined && typeof parsed.cwd !== 'string') {
    return { error: 'cwd 必须是字符串' };
  }
  const includeProjectRoot = parsed.includeProjectRoot === true;
  const rawCwd = typeof parsed.cwd === 'string' ? parsed.cwd.trim() : '';
  if (!rawCwd) return { includeProjectRoot };
  const scoped = resolveScopedIntegrityCwd(rawCwd, projectRoot);
  if ('error' in scoped) return scoped;
  return { includeProjectRoot, cwd: scoped.path };
}

export async function handleGetSandboxIntegrity(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsed = parseIntegrityScopeQuery(req.url, resolveProjectRoot());
    if ('error' in parsed) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: parsed.error } }));
      return;
    }
    const report = await resolveSandbox().inspectIntegrity?.({
      ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
      scan: parsed.scan,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        platform: process.platform,
        supported: report !== undefined,
        ...(report ?? { ok: true, low: [], unreadable: [] }),
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleRepairSandboxIntegrity(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const rawBody = await readRequestBody(req);
    const parsed = parseIntegrityRepairOptions(rawBody, resolveProjectRoot());
    if ('error' in parsed) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: parsed.error } }));
      return;
    }
    const result = await resolveSandbox().repairIntegrity?.({
      includeProjectRoot: parsed.includeProjectRoot,
      ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        platform: process.platform,
        supported: result !== undefined,
        ...(result ?? {
          repaired: [],
          skipped: [],
          failures: [],
          posture: { ok: true, low: [], unreadable: [] },
        }),
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 读取当前生效的权限级别：配置优先，环境变量回退，默认 `standard`。
 *
 * ⚠️ 默认值与解析口径的**单一事实源**在 `app/src/sandbox/sandboxExecutionSignal.ts`
 * （`DEFAULT_SANDBOX_PERMISSION_LEVEL` / `resolveSandboxPermissionLevel`）。本层
 * （infrastructure）不 import app 模块，故此处保留同值副本 —— 改默认值必须同步两处。
 */
function readPermissionLevel(): SandboxPermissionLevel {
  const configured = configManager.getValue<string>('sandbox.permissionLevel');
  const policy = (
    configured ?? configManager.env('PERMISSION_SANDBOX_DEFAULT', 'standard')
  )?.toLowerCase();
  return (VALID_PERMISSION_LEVELS as string[]).includes(policy ?? '')
    ? (policy as SandboxPermissionLevel)
    : 'standard';
}

/** 读取当前沙箱启用配置（默认启用，与 SANDBOX feature 默认一致） */
function readEnabled(): boolean {
  const configured = configManager.getValue<boolean>('sandbox.enabled');
  return configured ?? true;
}

/**
 * 当前生效的隔离模式（P1-1，2026-10-27）。
 *
 * `'none'` ⇒ 无隔离证据 ⇒ 权限级别不参与豁免判定，页面须**诚实降级**（禁用级别控件）。
 * 事实源为 SPI 快照，本层不自行探测（D-200：infrastructure 不 import app 模块）。
 */
function readRuntimeIsolation(): string {
  return resolveSandbox().getRuntimeStatus().runtimeIsolation;
}

/** 获取沙箱配置 GET /v1/sandbox/config */
export async function handleGetSandboxConfig(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        enabled: readEnabled(),
        permissionLevel: readPermissionLevel(),
        runtimeIsolation: readRuntimeIsolation(),
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/** 更新沙箱配置 PUT /v1/sandbox/config */
export async function handleUpdateSandboxConfig(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse((await readRequestBody(req)) || '{}') as {
      enabled?: boolean;
      permissionLevel?: string;
    };

    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'enabled 必须是布尔值' } }));
      return;
    }
    if (
      body.permissionLevel !== undefined &&
      !(VALID_PERMISSION_LEVELS as string[]).includes(body.permissionLevel)
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `permissionLevel 必须是 ${VALID_PERMISSION_LEVELS.join('/')}`,
          },
        })
      );
      return;
    }

    if (body.enabled !== undefined) {
      configManager.setValue('sandbox.enabled', body.enabled);
      // 同步运行时状态（SecurityIntegration 单例）
      securityIntegrationService.setSandboxEnabled(body.enabled);
    }
    if (body.permissionLevel !== undefined) {
      configManager.setValue('sandbox.permissionLevel', body.permissionLevel);
      // P1-2（2026-10-27）：权限位是工作区**创建时快照** ⇒ 改级别后必须刷新已有默认
      // 工作区，否则要重启才生效。`false` = 当前身份还没有默认工作区（不建、不报错）。
      const refreshed = resolveSandbox().refreshDefaultWorkspacePermissions();
      logger.info('sandbox: permissionLevel 已保存', {
        permissionLevel: body.permissionLevel,
        workspaceRefreshed: refreshed,
      });
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        enabled: readEnabled(),
        permissionLevel: readPermissionLevel(),
        runtimeIsolation: readRuntimeIsolation(),
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/** 获取沙箱运行时状态 GET /v1/sandbox/status */
export async function handleGetSandboxStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // D-200：原分别直连 SandboxManager / processRegistry / resourceLimitManager /
    // globalWorkspaceManager ⇒ 改经 core SPI 端口的**最小投影**快照（子字段原样进 JSON）。
    const status = resolveSandbox().getRuntimeStatus();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        enabled: readEnabled(),
        permissionLevel: readPermissionLevel(),
        runtimeEnabled: status.runtimeEnabled,
        settings: status.settings,
        constraints: status.constraints,
        violationCount: status.violationCount,
        processStats: status.processStats,
        resourceSummary: status.resourceSummary,
        activeWorkspaceCount: status.activeWorkspaceCount,
        runtimeIsolation: status.runtimeIsolation,
        // A5-①（2026-11-05）：姿态 + fail-open 风险（语言中立编码），供设置页如实展示
        posture: status.posture ?? null,
        // S7-a（2026-11-28）：治理沙箱校验是否生效（`enforceSandbox=false` ⇒ 约束仅展示）
        governance: status.governance ?? null,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}
