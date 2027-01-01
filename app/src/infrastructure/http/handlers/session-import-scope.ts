/**
 * 外部会话导入路径边界（2027-01-01 issue #2862）。
 *
 * 复用环境层 realpath + containment 工具：sourcePath / 扫描根必须落在当前
 * principal 的允许目录内，且 realpath 后仍位于根内（防符号链接/junction 逃逸）。
 */
import {
  canonicalizeWorkspacePath,
  containsNullByte,
  containsPathTraversal,
  isFullyQualifiedWorkspacePath,
  isPathWithin,
  resolveDownloadsDir,
  resolveOutputDir,
  resolveScopedDataDir,
  resolveScopedWorkspaceRoot,
  resolveTempDir,
} from '@openliri/infra/environment';
import {
  getRequestPrincipal,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope';

export function resolveExternalImportAllowedRoots(): string[] {
  const principal = getRequestPrincipal();
  const roots = [
    resolveScopedDataDir(principal),
    resolveScopedWorkspaceRoot(principal),
  ];
  if (isLocalPrincipal(principal)) {
    roots.push(resolveTempDir(), resolveDownloadsDir(), resolveOutputDir());
  }
  return [
    ...new Set(roots.map((root) => canonicalizeWorkspacePath(root))),
  ];
}

export type ExternalImportPathResult =
  | { ok: true; path: string }
  | {
      ok: false;
      status: 400 | 403;
      code: 'invalid_path' | 'path_out_of_scope';
      message: string;
    };

export function resolveExternalImportPath(
  rawPath: string
): ExternalImportPathResult {
  const candidate = rawPath.trim();
  if (!candidate) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_path',
      message: '外部会话路径不能为空',
    };
  }
  if (containsNullByte(candidate) || containsPathTraversal(candidate)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_path',
      message: '外部会话路径包含非法字符或父级遍历片段',
    };
  }
  if (!isFullyQualifiedWorkspacePath(candidate)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_path',
      message: '外部会话路径必须是绝对路径',
    };
  }
  const realPath = canonicalizeWorkspacePath(candidate);
  const allowedRoots = resolveExternalImportAllowedRoots();
  if (!allowedRoots.some((root) => isPathWithin(root, realPath))) {
    return {
      ok: false,
      status: 403,
      code: 'path_out_of_scope',
      message: '外部会话路径不在允许的目录范围内',
    };
  }
  return { ok: true, path: realPath };
}
