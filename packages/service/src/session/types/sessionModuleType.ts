/**
 * 会话模块类型统一推导（后端单一实现）。
 *
 * 与前端 `resolveSessionModuleType` / HTTP 列表 `legacyProjectModuleType` 同口径：
 *  - metadata.moduleType 存在 ⇒ 以它为准；
 *  - 否则 workspaceId 为 project-* 或 proj_<ms>_<rand> ⇒ project（legacy 项目会话）；
 *  - 其余（含无 metadata 的存量会话）⇒ chat。
 */
const PROJECT_WS_ENTITY_ID_RE = /^proj_\d+_[a-z0-9]+$/i;

export function resolveSessionModuleType(
  metadata?: Record<string, unknown> | null
): string {
  const declared = metadata?.moduleType;
  if (typeof declared === 'string' && declared.length > 0) return declared;
  const ws = metadata?.workspaceId;
  if (
    typeof ws === 'string' &&
    (/^project-/.test(ws) || PROJECT_WS_ENTITY_ID_RE.test(ws))
  ) {
    return 'project';
  }
  return 'chat';
}
