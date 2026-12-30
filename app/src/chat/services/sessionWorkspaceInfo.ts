/**
 * 会话工作目录「生效值」解析（2026-12-05，方案 `dev_docs/20261205/会话工作目录显示与修改-方案.md`）。
 *
 * 背景：前端此前只能看到「是否有失效目录」（`workspaceStatus` 只从 metadata 派生），
 * 项目会话（仅 `projectId`）恒为 `unbound`、裸会话没有兜底值 ⇒ 用户看不到工具**实际**在哪运行，
 * 也看不出「会话自定义 / 项目目录 / 默认兜底」的来源。
 *
 * 本模块是**唯一事实源**：
 *   - HTTP 只读接口（`GET /v1/sessions/:id/workspace`）消费它；
 *   - 工具执行侧 `resolveToolCwd` 的兜底口径必须与它逐条一致（同一套：
 *     `resolveSessionWorkspacePath` + 本地/租户分治 + 编译版裸会话目录）。
 *
 * 约束：
 *   1. **纯函数、无副作用**：不建目录、**不回写** `metadata.workspacePath`
 *      （回写会污染 `source` 判定：项目派生值会被误报成「会话自定义」）。
 *   2. 只认**绝对路径**（与 `resolveSessionWorkspacePath` 同口径；存量相对值/项目名一律忽略）。
 */
import { isAbsolute, resolve as resolvePath } from 'path';
import { realpathSync } from 'fs';
import {
  isUsableDirectory,
  mergeWorkspaceRoots,
} from '@openliri/infra/utils/toolContract/workspaceRoots';
import {
  isCompiledRuntime,
  isPathWithin,
  resolveProjectRoot,
  resolveScopedWorkspaceRoot,
  resolveSessionWorkspaceDir,
} from '@openliri/infra/environment';
import { isLocalPrincipal } from '@openliri/kernel/identity/requestScope';
import type { Principal } from '@openliri/kernel/identity/principal';
import { resolveSessionWorkspacePath } from './toolCwdScope';

/** 生效目录的来源：会话自定义 / 项目目录 / 平台兜底 */
export type SessionWorkspaceSource = 'session' | 'project' | 'bare-default';

/** 会话工作目录的**生效快照**（`isStreaming` 由调用方补充，见 CoreAPI 的 DTO） */
export interface ResolvedSessionWorkspaceInfo {
  /** 工具下一次执行实际使用的 cwd */
  effectiveCwd: string;
  source: SessionWorkspaceSource;
  /** `metadata.workspacePath`（仅绝对路径；null = 无会话级覆盖） */
  configuredWorkspace: string | null;
  projectId: string | null;
  /** 主根 + 用户已批准的追加根（与权限/工具面同一合并口径） */
  roots: string[];
  /** 生效目录当前是否可用（存在且为目录） */
  status: 'ok' | 'missing';
  /** 严格边界会话（AlwaysOn 隔离轮）⇒ 前端只读、后端拒绝修改 */
  strict: boolean;
}

export interface ResolveSessionWorkspaceInfoInput {
  sessionId: string;
  metadata: Record<string, unknown> | undefined;
  /** `projectId → sandboxPath`（延迟加载 ProjectStore，由调用方注入） */
  getProjectSandboxPath: (projectId: string) => string | undefined;
  /** 当前请求身份（缺省取 ALS 的实现由调用方传入，保持本函数纯） */
  principal: Principal;
  /** 仅供单测注入运行形态；缺省读 `isCompiledRuntime()` */
  compiled?: boolean;
}

/** 同一路径比较（Windows 大小写不敏感；去尾分隔符；issue #2327 跟随符号链接） */
function samePath(a: string, b: string): boolean {
  const norm = (v: string) => {
    let r = resolvePath(v).replace(/[\\/]+$/, '');
    try {
      r = realpathSync(r).replace(/[\\/]+$/, '');
    } catch {
      // 不存在路径按词法比较
    }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/**
 * 解析会话工作目录的生效值。
 *
 * 优先级与 `resolveToolCwd` 完全一致：
 *   1. `metadata.workspacePath`（绝对）→ `source='session'`
 *      （若该值与项目 sandbox 相同 ⇒ 视为 `project`：兼容 `getSessionWorkspacePath` 的回写）；
 *   2. `metadata.projectId → sandboxPath`（绝对）→ `source='project'`；
 *   3. 兜底 → `source='bare-default'`：
 *      - 本地身份 + 编译版：`<data>/workspace/sessions/<sessionId>`；
 *      - 本地身份 + 开发版：`resolveProjectRoot()`（代码仓根）；
 *      - 已认证身份：`<scoped>/workspace`（会话工作区越界一律忽略并回退身份根）。
 */
export function resolveSessionWorkspaceInfo(
  input: ResolveSessionWorkspaceInfoInput
): ResolvedSessionWorkspaceInfo {
  const metadata = input.metadata;
  const rawWorkspacePath = metadata?.workspacePath;
  const configuredWorkspace =
    typeof rawWorkspacePath === 'string' && isAbsolute(rawWorkspacePath)
      ? rawWorkspacePath
      : null;
  const rawProjectId = metadata?.projectId;
  const projectId =
    typeof rawProjectId === 'string' && rawProjectId ? rawProjectId : null;

  // 与工具面同一解析（会话显式 → 项目 sandbox；无则为 undefined）
  const derived = resolveSessionWorkspacePath({
    metadata,
    getProjectSandboxPath: input.getProjectSandboxPath,
  });

  // 来源判定：`getSessionWorkspacePath` 会把项目派生值**回写** metadata.workspacePath
  // ⇒ 若该值与项目 sandbox 相同，仍应报 `project`（不能把回写误报成"会话自定义"）。
  const rawProjectSandbox = projectId
    ? input.getProjectSandboxPath(projectId)
    : undefined;
  const projectPath =
    typeof rawProjectSandbox === 'string' && isAbsolute(rawProjectSandbox)
      ? rawProjectSandbox
      : undefined;
  const hasDistinctOverride =
    configuredWorkspace !== null &&
    !(projectPath && samePath(configuredWorkspace, projectPath));
  const configuredSource: SessionWorkspaceSource = hasDistinctOverride
    ? 'session'
    : 'project';

  let effectiveCwd: string;
  let source: SessionWorkspaceSource;
  if (isLocalPrincipal(input.principal)) {
    if (derived) {
      effectiveCwd = derived;
      source = configuredSource;
    } else {
      const compiled = input.compiled ?? isCompiledRuntime();
      effectiveCwd = compiled
        ? resolveSessionWorkspaceDir(input.sessionId)
        : resolveProjectRoot();
      source = 'bare-default';
    }
  } else {
    const root = resolveScopedWorkspaceRoot(input.principal);
    if (derived && isPathWithin(root, derived)) {
      effectiveCwd = derived;
      source = configuredSource;
    } else {
      // 越界会话工作区在工具侧会被忽略并回退身份根 ⇒ 此处如实反映
      effectiveCwd = root;
      source = 'bare-default';
    }
  }

  const extraRoots = Array.isArray(metadata?.workspaceRoots)
    ? (metadata.workspaceRoots as unknown[]).filter(
        (r): r is string => typeof r === 'string' && isAbsolute(r)
      )
    : undefined;
  // 首根 = 生效目录（与工具/权限面看到的「主根」一致），其余为审批追加根
  const roots = mergeWorkspaceRoots(effectiveCwd, extraRoots);

  return {
    effectiveCwd,
    source,
    configuredWorkspace,
    projectId,
    roots,
    status: isUsableDirectory(effectiveCwd) ? 'ok' : 'missing',
    strict: metadata?.workspaceStrict === true,
  };
}
