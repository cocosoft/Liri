/**
 * 诊断相关运行态快照（T1/1.5 + T3 桥）
 *
 * 启动期由 `bootstrap/preflight.ts` 探测一次配置备份并写入此处，
 * 诊断包（`runtime/diagnostics.ts`）读取时**优先用启动期快照**。
 *
 * 独立成极小模块的原因：preflight 引了大量启动期依赖，诊断模块不能反向 import 它
 * （否则 CLI 导出诊断会把整条启动链拉进进程）。
 */

/** 配置备份的最小可发现信息 */
export interface DiscoveredConfigBackup {
  /** 备份文件绝对路径 */
  path: string;
  /** 创建时间（mtime 毫秒） */
  createdAt: number;
}

let discoveredConfigBackup: DiscoveredConfigBackup | null = null;

/** 写入启动期探测结果（仅 preflight 调用） */
export function setDiscoveredConfigBackup(
  info: DiscoveredConfigBackup | null
): void {
  discoveredConfigBackup = info;
}

/** 读取启动期探测结果（无探测/无备份 ⇒ null） */
export function getDiscoveredConfigBackup(): DiscoveredConfigBackup | null {
  return discoveredConfigBackup;
}
