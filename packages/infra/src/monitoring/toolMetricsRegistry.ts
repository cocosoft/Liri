/**
 * 工具调用诊断快照的跨层端口（#2753）。
 *
 * tools 域（app 层）在模块加载时注册快照提供者；infrastructure handler 只依赖本 infra 端口，
 * 避免 infrastructure -> tools 的动态跨层引用（R00-003）。
 */
type ToolMetricsSnapshotProvider = () => unknown;

let provider: ToolMetricsSnapshotProvider | undefined;

export function setToolMetricsSnapshotProvider(
  fn: ToolMetricsSnapshotProvider | undefined
): void {
  provider = fn;
}

export function getToolMetricsSnapshot(): unknown {
  return (
    provider?.() ?? {
      total: 0,
      success: 0,
      toolErrors: 0,
      aborted: 0,
      timeout: 0,
      pendingApproval: 0,
      byTool: {},
      byFailureKind: {},
      byCode: {},
    }
  );
}
