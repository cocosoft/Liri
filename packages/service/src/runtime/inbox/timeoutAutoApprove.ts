/**
 * 审批卡超时策略（2026-12-21）：默认**超时即拒绝**（fail-closed，沿用既有 Inbox TTL 过期）。
 *
 * 可选开启（配置 `permission.approvalTimeoutAutoApprove = true`）：
 * 仅对**可逆的本地工作区内写**（`risk: 'write'` + `workspaceMarker: 'inside'`，
 * 且非 shell/命令/删除/改名/外部/Pdca/阶段审批）在超时时自动批准一次（`approve`），
 * 审计记录 `by: 'timeout_ai'`。其余一切卡（含未知风险、工作区外、缺标记）仍按超时拒绝。
 *
 * 该模块是纯判定 + 单条执行入口：判定可单测，执行复用 `resolveInboxApproval`
 * （放行缓存、审计、续跑与用户手动批准同一条链路）。
 */

import { configManager } from '@openliri/infra/config';
import { getLogger } from '@openliri/infra/monitoring';
import { INBOX_STATUS_PENDING } from '@shared/types/inbox';

const logger = getLogger('runtime:inbox:timeoutAutoApprove');

/** 配置键（默认 false；只认严格 true / 'true'） */
export const APPROVAL_TIMEOUT_AUTO_APPROVE_KEY =
  'permission.approvalTimeoutAutoApprove';

export interface AutoApproveCandidate {
  id: string;
  type?: string;
  source?: string;
  status?: string;
  metadata?: Record<string, unknown>;
}

/** 纯解析配置值：仅严格 true / 'true' 开启，其余 fail-closed 关闭 */
export function parseTimeoutAutoApproveEnabled(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw === 'string') return raw.trim().toLowerCase() === 'true';
  return false;
}

export function resolveTimeoutAutoApproveEnabled(): boolean {
  try {
    // getConfigValue：兼容 config.json 顶层点号键与嵌套 `permission.approvalTimeoutAutoApprove`
    return parseTimeoutAutoApproveEnabled(
      configManager.getConfigValue<unknown>(APPROVAL_TIMEOUT_AUTO_APPROVE_KEY)
    );
  } catch {
    // @ignore-catch — 读配置失败按默认（关闭）处理
    return false;
  }
}

/** 排除不可逆/命令/删除类工具名（风险字段为 write 也不放行） */
const EXCLUDED_TOOL_NAME_PATTERN =
  /(delete|remove|destroy|purge|drop|truncate|format|clean|reset|move|rename|shell|bash|powershell|exec|command|run)/i;

/**
 * 是否符合「超时低风险自动放行」资格（纯函数）。
 *
 * 全部条件同时满足才放行，任一不满足即拒绝（默认超时拒绝）。
 */
export function isTimeoutAutoApprovable(
  item: AutoApproveCandidate,
  opts: { enabled: boolean }
): boolean {
  if (!opts.enabled) return false;
  if (item.type !== 'approval' || item.source !== 'permission') return false;
  if (item.status && item.status !== INBOX_STATUS_PENDING) return false;
  const meta = (item.metadata ?? {}) as Record<string, unknown>;
  if (meta.kind === 'workspace-scope') return false;
  if (typeof meta.pdcaTaskId === 'string' || meta.approvalKind === 'stage') {
    return false;
  }
  if (meta.destructive === true) return false;
  // 仅可逆的本地写（WRITE_LOCAL）；shell / external / read / undeclared 一律不自动批
  if (meta.risk !== 'write') return false;
  // 必须明确在工作区内（未声明/工作区外均不自动批）
  if (meta.workspaceMarker !== 'inside') return false;
  // 带命令文本的卡不自动批（命令类风险由 shell 判定，此处双保险）
  if (typeof meta.command === 'string' && meta.command.trim() !== '') {
    return false;
  }
  const toolName = typeof meta.toolName === 'string' ? meta.toolName : '';
  if (!toolName) return false;
  if (EXCLUDED_TOOL_NAME_PATTERN.test(toolName)) return false;
  return true;
}

/**
 * 过期扫描命中一张卡时的策略入口：策略关闭 / 不符合资格 ⇒ false（照常过期拒绝）；
 * 符合资格且 `resolveInboxApproval` 落地成功 ⇒ true（该卡已 replied，不再过期）。
 */
export async function tryAutoApproveExpiringItem(
  item: AutoApproveCandidate
): Promise<boolean> {
  const enabled = resolveTimeoutAutoApproveEnabled();
  if (!isTimeoutAutoApprovable(item, { enabled })) return false;
  try {
    const { resolveInboxApproval } = await import('../inboxApproval.js');
    const outcome = await resolveInboxApproval(item.id, 'approve', undefined, {
      autoBy: 'timeout_ai',
    });
    if (outcome.kind === 'ok') {
      logger.info('审批卡超时：低风险本地写自动放行', {
        inboxId: item.id,
        toolName: item.metadata?.toolName,
      });
      return true;
    }
    logger.debug('审批卡超时自动放行未生效（交由过期清理）', {
      inboxId: item.id,
      outcome: outcome.kind,
    });
    return false;
  } catch (e) {
    logger.warn('审批卡超时自动放行失败（交由过期清理）', {
      inboxId: item.id,
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}
