/**
 * Phase 4.2：归档撤销时恢复被停用的 schedule。
 *
 * 内存级映射（页面生命周期内有效）：归档确认时停用项目归属的 running 定时任务并登记，
 * 用户点击「撤销归档」时取出并重新启用；刷新页面后丢失（不假装持久）。
 */
const disabledByProject = new Map<string, string[]>();

export function rememberDisabledSchedules(
  projectId: string,
  scheduleIds: string[],
): void {
  if (scheduleIds.length > 0) {
    disabledByProject.set(projectId, [...scheduleIds]);
  }
}

export function takeDisabledSchedules(projectId: string): string[] {
  const ids = disabledByProject.get(projectId) ?? [];
  disabledByProject.delete(projectId);
  return ids;
}

export function clearDisabledSchedules(projectId: string): void {
  disabledByProject.delete(projectId);
}
