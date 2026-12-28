// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 租户清除契约（service 层，2026-12-27 P1-2 切片 13）
 *
 * 仅保留纯类型与纯校验函数，供 infrastructure handler / 测试 / 入口层编排复用；
 * 不引用 app 层类型或值。实现已迁至 `entrypoints/tenantPurge.ts`。
 */

import { LOCAL_TENANT_ID } from '@openliri/kernel/identity/principal.js';

export interface TenantPurgeReport {
  tenantId: string;
  /** 归属键前缀（`<tenantId>:`） */
  ownerPrefix: string;
  removed: {
    /** 租户分区目录是否已删除 */
    tenantDataDir: boolean;
    /** `channel_configs` 删除的行数 */
    channelConfigs: number;
    /** `cron_jobs` 删除的行数 */
    cronJobs: number;
    /** `cron_run_logs` 删除的行数 */
    cronRunLogs: number;
    /** `delivery_queue` 删除的行数 */
    cronDeliveryQueue: number;
    /** `task_flow` 删除的行数 */
    taskFlows: number;
    /** `usage_records` 删除的行数 */
    usageRecords: number;
    /** `model_usage_logs` 删除的行数 */
    modelUsageLogs: number;
    /** `skill_usage_records` 删除的行数 */
    skillUsageRecords: number;
    /** `data/projects/<id>` 删除的目录数 */
    projects: number;
    /** 关闭的 SSE 连接数 */
    sseConnections: number;
    /** 断开的租户通道实例数 */
    tenantChannels: number;
    /**
     * 关闭的**按身份缓存的数据库连接**数（审批库 / 成本 / 执行 / 查询日志 / 供应商 /
     * LLM 跟踪 / 检查点 …；由 `core/identity/scopedResources` 登记器统一关闭）
     */
    scopedConnections: number;
    /** 丢弃的日预算账本数 */
    dailyBudgets: number;
    /**
     * 丢弃的**非 DB** 按身份内存缓存数（凭据实例 / 会话存储实例 / 成本累计桶 /
     * 自主运行配额 / 分析工具调用桶 / trace 统计桶）
     */
    scopedCaches: number;
    /** 清除的危险命令放行记录数 */
    approvedCommands: number;
  };
  /** 删除失败（通常是被文件句柄占用），重启后重跑即可 */
  blocked: Array<{ path: string; error: string }>;
  /**
   * **无法按租户定位**的数据面（如实登记，不做"看起来删了"的假动作）
   */
  notPurged: string[];
}

export type PurgeTenantIdCheck =
  | { ok: true; tenantId: string }
  | { ok: false; message: string };

export function validatePurgeableTenantId(
  tenantId: string
): PurgeTenantIdCheck {
  const normalized = tenantId.trim();
  if (!normalized) {
    return { ok: false, message: '删除租户失败：tenantId 不能为空' };
  }
  if (normalized === LOCAL_TENANT_ID) {
    return { ok: false, message: '删除租户失败：local 是宿主身份，不允许清除' };
  }
  return { ok: true, tenantId: normalized };
}
