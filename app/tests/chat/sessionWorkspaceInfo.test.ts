/**
 * 2026-12-05：会话工作目录「生效值」纯解析（方案 §5.1 / §9 测试计划）。
 *
 * 锁定不变量：
 *   1. 来源判定（session / project / bare-default）与 `resolveToolCwd` 的优先级一致；
 *   2. 只认绝对路径（存量相对值 / 项目名不当作 cwd）；
 *   3. 裸会话兜底按运行形态分流（编译版会话目录 / 开发版项目根）；
 *   4. 已认证身份越界 ⇒ 忽略会话工作区并回退身份根（如实反映工具侧行为）；
 *   5. `status` 用 infra 同一判据 `isUsableDirectory`（存在且为目录）；
 *   6. 纯函数：不回写 metadata、不建目录。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import {
  resolveProjectRoot,
  resolveScopedWorkspaceRoot,
  resolveSessionWorkspaceDir,
} from '@openliri/infra/environment';
import type { Principal } from '@openliri/kernel/identity/principal';
import {
  LOCAL_PRINCIPAL,
  normalizePrincipal,
} from '@openliri/kernel/identity/principal';
import { resolveSessionWorkspaceInfo } from '../../src/chat/services/sessionWorkspaceInfo.js';

const base = join(tmpdir(), `session-workspace-info-${randomUUID()}`);
const live = join(base, 'live');
const missing = join(base, 'missing');
const extra = join(base, 'extra');
const sandbox = join(base, 'sandbox');

beforeAll(() => {
  mkdirSync(live, { recursive: true });
  mkdirSync(extra, { recursive: true });
  mkdirSync(sandbox, { recursive: true });
});

afterAll(() => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

const sandboxMap: Record<string, string | undefined> = {
  proj_1: sandbox,
  proj_relative: 'relative/sandbox',
};

function resolve(
  metadata: Record<string, unknown> | undefined,
  options: {
    principal?: Principal;
    compiled?: boolean;
    sessionId?: string;
  } = {}
) {
  return resolveSessionWorkspaceInfo({
    sessionId: options.sessionId ?? 'sess_test',
    metadata,
    getProjectSandboxPath: (id) => sandboxMap[id],
    principal: options.principal ?? LOCAL_PRINCIPAL,
    compiled: options.compiled,
  });
}

describe('会话工作目录来源判定', () => {
  it('绝对 workspacePath ⇒ session（即使有 projectId 也优先）', () => {
    const info = resolve({ workspacePath: live, projectId: 'proj_1' });
    expect(info.source).toBe('session');
    expect(info.effectiveCwd).toBe(live);
    expect(info.configuredWorkspace).toBe(live);
    expect(info.status).toBe('ok');
  });

  it('仅 projectId ⇒ project（configuredWorkspace 保持 null，不冒充会话自定义）', () => {
    const info = resolve({ projectId: 'proj_1' });
    expect(info.source).toBe('project');
    expect(info.effectiveCwd).toBe(sandbox);
    expect(info.configuredWorkspace).toBeNull();
    expect(info.projectId).toBe('proj_1');
  });

  it('projectId + workspacePath 已被回写成项目 sandbox ⇒ 仍报 project（不被回写污染）', () => {
    // `getSessionWorkspacePath` 会把 projectId 派生值回写 metadata.workspacePath；
    // 若按「有 workspacePath 就是会话自定义」判定，项目会话会被误报成会话覆盖。
    const info = resolve({ projectId: 'proj_1', workspacePath: sandbox });
    expect(info.source).toBe('project');
    expect(info.effectiveCwd).toBe(sandbox);
  });

  it('相对 workspacePath（存量脏值）⇒ 仍按 projectId 解析', () => {
    const info = resolve({ workspacePath: 'proj_17929', projectId: 'proj_1' });
    expect(info.source).toBe('project');
    expect(info.effectiveCwd).toBe(sandbox);
    expect(info.configuredWorkspace).toBeNull();
  });

  it('项目 sandboxPath 非绝对 ⇒ 视为无项目目录（回落裸会话兜底）', () => {
    const info = resolve({ projectId: 'proj_relative' }, { compiled: false });
    expect(info.source).toBe('bare-default');
    expect(info.effectiveCwd).toBe(resolveProjectRoot());
  });

  it('裸会话 + 开发版 ⇒ 项目根；裸会话 + 编译版 ⇒ 会话目录', () => {
    const dev = resolve({}, { compiled: false, sessionId: 'sess_bare' });
    expect(dev.source).toBe('bare-default');
    expect(dev.effectiveCwd).toBe(resolveProjectRoot());

    const compiled = resolve({}, { compiled: true, sessionId: 'sess_bare' });
    expect(compiled.source).toBe('bare-default');
    expect(compiled.effectiveCwd).toBe(resolveSessionWorkspaceDir('sess_bare'));
  });
});

describe('可用性与根列表', () => {
  it('目录不存在 ⇒ status=missing；存在 ⇒ ok', () => {
    expect(resolve({ workspacePath: missing }).status).toBe('missing');
    expect(resolve({ workspacePath: live }).status).toBe('ok');
  });

  it('roots = 生效目录 + 已批准的绝对追加根（去重/脏值过滤）', () => {
    const info = resolve({
      workspacePath: live,
      workspaceRoots: [extra, 'relative', 42, extra],
    });
    expect(info.roots).toEqual([live, extra]);
  });

  it('workspaceStrict === true ⇒ strict（前端只读、后端拒绝修改）', () => {
    expect(resolve({ workspacePath: live, workspaceStrict: true }).strict).toBe(
      true
    );
    expect(resolve({ workspacePath: live }).strict).toBe(false);
  });

  it('纯函数：不回写 metadata', () => {
    const metadata = { projectId: 'proj_1' };
    resolve(metadata);
    expect(metadata).toEqual({ projectId: 'proj_1' });
  });
});

describe('已认证身份：越界会话工作区被忽略并回退身份根', () => {
  const tenant = normalizePrincipal({
    tenantId: 'acme',
    userId: 'u1',
    roles: ['member'],
  });

  it('会话工作区在身份根内 ⇒ 保留原来源', () => {
    const root = resolveScopedWorkspaceRoot(tenant);
    const info = resolve(
      { workspacePath: join(root, 'sub') },
      { principal: tenant }
    );
    expect(info.source).toBe('session');
    expect(info.effectiveCwd).toBe(join(root, 'sub'));
  });

  it('会话工作区越界 ⇒ source=bare-default 且 cwd=身份根（与工具侧回退一致）', () => {
    const info = resolve({ workspacePath: live }, { principal: tenant });
    expect(info.source).toBe('bare-default');
    expect(info.effectiveCwd).toBe(resolveScopedWorkspaceRoot(tenant));
  });

  it('无会话工作区 ⇒ 身份根（不使用进程级项目根）', () => {
    const info = resolve({}, { principal: tenant });
    expect(info.source).toBe('bare-default');
    expect(info.effectiveCwd).toBe(resolveScopedWorkspaceRoot(tenant));
  });
});
