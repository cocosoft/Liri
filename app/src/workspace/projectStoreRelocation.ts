/**
 * ProjectStore 工作区路径规范化与项目重新定位（P2 切片 23 / issue #1709 自 ProjectStore.ts 抽出）
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  resolve as resolvePath,
} from 'path';
import type { Project } from './types';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('workspace:ProjectStore');
/**
 * 工作区路径规范化（Phase 0.A，2026-12-26）：
 * - 已存在目录 ⇒ realpath（解析尾斜杠、`..`、符号链接/目录联接与平台规范写法）；
 * - 尚不存在（delaySandbox/迁移）⇒ 取最近存在祖先的 realpath 后拼回缺失尾段；
 * - 比较键在 Windows 大小写不敏感，其余平台逐字比较。
 */
export function canonicalizeWorkspacePath(input: string): string {
  const absolute = resolvePath(input);
  try {
    return realpathSync.native(absolute);
  } catch {
    // @ignore-catch — 目标尚不存在（ENOENT）时回退向上规范化最近已存在祖先
    const tail: string[] = [];
    let current = absolute;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.unshift(basename(current));
      current = parent;
      try {
        return join(realpathSync.native(current), ...tail);
      } catch {
        // @ignore-catch — 继续向上查找最近已存在祖先（路径可能整段尚未创建）
      }
    }
  }
}

/** 工作区路径唯一性比较键 */
export function workspacePathKey(input: string): string {
  const absolute = resolvePath(input);
  const normalized =
    absolute.length > 1 ? absolute.replace(/[\\/]+$/, '') : absolute;
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
/**
 * 「重新定位」结果（§九口径）：`noop` = 目标与当前相同（幂等，未写盘）。
 */
export interface RelocateProjectResult {
  project: Project;
  previousPath: string;
  noop: boolean;
}

/**
 * P0-1/P0-2: 写入项目上下文文件（供 systemPromptSections.projectContext 读取）
 * 幂等：内容比对，名称/目标/文件夹/创建时间不一致才重写，避免高频 save 无谓 I/O
 * best-effort：失败仅 warn，不影响项目保存/创建/迁移主流程
 */
export function writeProjectContextFile(
  storeDir: string,
  project: Project
): void {
  try {
    const projDir = join(storeDir, project.id);
    const contextPath = join(projDir, 'project-context.md');
    const content = `## 项目上下文\n\n**名称**: ${project.name}\n**目标**: ${project.description}\n**文件夹**: ${project.sandboxPath}\n**创建时间**: ${project.createdAt}\n`;
    if (existsSync(contextPath)) {
      const existing = readFileSync(contextPath, 'utf-8');
      if (existing === content) return;
    }
    mkdirSync(projDir, { recursive: true });
    writeFileSync(contextPath, content, 'utf-8');
  } catch (e) {
    // @ignore-catch best-effort：context 补写失败不影响项目保存/创建/迁移主流程（方案 P0-2 异常隔离）
    logger.warn('写入项目上下文文件失败', {
      projectId: project.id,
      error: String(e),
    });
  }
}

export interface ProjectRelocationHost {
  get(id: string): Project | null;
  list(workspaceId?: string): Project[];
  save(project: Project): void;
}
/**
 * 「重新定位」：**只改项目指向的目录**，不复制、不移动、不删除任何文件。
 *
 * 口径见 `dev_docs/20261103/工具cwd无效根因与修复方案-20261103.md §九`：
 * - 目标必须**已存在且是目录**（不自动建目录 —— 否则是"指针修好了、产物不在"的假修复）；
 * - 与当前路径相同 ⇒ `noop`（幂等，不写盘、不动会话）；
 * - 刻意**不**复用 `update()`：那条链路是字段白名单（BUG-4 防注入），路径必须走独立入口。
 *
 * @throws 目标不合法（非绝对路径 / 不存在 / 不是目录）—— 由调用方转 400
 */
export function relocateProject(
  host: ProjectRelocationHost,
  id: string,
  nextSandboxPath: string
): RelocateProjectResult | null {
  const project = host.get(id);
  if (!project) return null;

  if (!isAbsolute(nextSandboxPath)) {
    throw new Error(
      `项目 sandboxPath 必须是绝对路径，收到: ${JSON.stringify(nextSandboxPath)}`
    );
  }
  const previousPath = project.sandboxPath ?? '';
  if (!existsSync(nextSandboxPath)) {
    throw new Error(
      `目标目录不存在: ${nextSandboxPath}（请先把目录搬好/恢复到该位置；本操作不会创建或复制文件）`
    );
  }
  if (!statSync(nextSandboxPath).isDirectory()) {
    throw new Error(`目标路径不是目录: ${nextSandboxPath}`);
  }

  // Phase 0.A：按规范路径比较 noop 与冲突（尾斜杠/符号链接/Windows 大小写）
  const canonicalNextPath = canonicalizeWorkspacePath(nextSandboxPath);
  const previousKey = previousPath ? workspacePathKey(previousPath) : '';
  const nextKey = workspacePathKey(canonicalNextPath);
  if (previousKey && nextKey === previousKey) {
    return { project, previousPath, noop: true };
  }
  const occupiedBy = host
    .list()
    .find(
      (p) =>
        p.id !== id &&
        p.sandboxPath &&
        workspacePathKey(p.sandboxPath) === nextKey
    );
  if (occupiedBy) {
    throw new Error(
      `目标目录已被其他项目使用: ${canonicalNextPath}（projectId=${occupiedBy.id}）`
    );
  }

  const merged: Project = {
    ...project,
    sandboxPath: canonicalNextPath,
    updatedAt: new Date().toISOString(),
  };
  // save() 会幂等重写 project-context.md（含「**文件夹**: <path>」）
  host.save(merged);
  return { project: merged, previousPath, noop: false };
}
