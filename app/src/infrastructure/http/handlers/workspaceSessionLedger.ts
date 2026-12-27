/**
 * 2026-12-27 Issue #1297：项目 workspace session ledger 维护（单点实现，供 create/delete/fork/sidechat 复用）。
 */
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';

/**
 * 把会话挂入/移出所属工作区的有序账本。
 *
 * 账本是显式归属记录（对标 DSH Workspace.sessionIds）；项目记录不存在时静默跳过
 * （自动建项目等路径会在后续补写 projectId，不阻断会话创建/删除主流程）。
 */
export async function updateWorkspaceSessionLedger(
  sessionId: string,
  metadata: Record<string, unknown> | undefined,
  op: 'attach' | 'detach'
): Promise<void> {
  if (!sessionId || !metadata) return;
  const raw = metadata.projectId ?? metadata.workspaceId;
  const projectId = typeof raw === 'string' ? raw.trim() : '';
  if (!projectId) return;
  try {
    const port = await getCoreAPI().getWorkspaceOpsPort();
    const store = await port.getProjectStore();
    if (!store.get(projectId)) return;
    if (op === 'attach') store.attachSession(projectId, sessionId);
    else store.detachSession(projectId, sessionId);
  } catch (e) {
    // @ignore-catch — 账本维护失败不得阻断会话创建/删除主流程，记录后可排查
    void handleError(e, {
      module: 'infrastructure:http:handlers:session-handlers',
      action: `workspaceSessionLedger:${op}`,
      context: { sessionId, projectId },
    });
  }
}
