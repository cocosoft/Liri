/**
 * 项目沙箱路径的租户边界校验（2026-12-30 issue #2326；2027-01-01 #2831 收敛复用）。
 *
 * 历史项目可能已带越界 `sandboxPath` 落盘，因此所有基于项目 sandbox 的文件/工作项
 * HTTP 入口都必须在落盘/读取前校验边界，不能仅依赖创建期拦截。
 */
import {
  isPathWithin,
  resolveScopedWorkspaceRoot,
} from '@openliri/infra/environment';
import {
  getRequestPrincipal,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope';

export function isProjectSandboxInScope(sandboxPath: string): boolean {
  const principal = getRequestPrincipal();
  if (isLocalPrincipal(principal)) return true;
  return isPathWithin(resolveScopedWorkspaceRoot(principal), sandboxPath);
}
