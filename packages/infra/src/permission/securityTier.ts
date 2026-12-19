// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 默认安全三档 preset 的**唯一映射**（2026-12-19，P0 默认安全清单）。
 *
 * 对外只暴露三档（`workspace` 仅工作区 / `ask` 需确认 / `full` 全开），
 * 由本模块换算到现有权限与沙箱字段；HTTP / CLI / UI 不得各自拼装取值。
 *
 * 口径（与 `PermissionChecker` / `decisionPipeline` / 沙箱权限位同源）：
 * - `workspace`：`auto-local` + `default` + 沙箱 `standard`（读自动、工作区内写自动、
 *   命令/外部/越界仍人工）；
 * - `ask`：`ask` + `plan` + 沙箱 `standard`（每次工具调用都询问；沙箱保留写权限，
 *   避免"批准后仍写不了"）；
 * - `full`：`ask` + `bypass` + 沙箱 `full`（不弹审批，但不得越过硬 deny / 受保护路径；
 *   沙箱总开关仍保持启用，关沙箱只能单独走 `sandbox.enabled=false`）。
 *
 * `dontAsk`（不询问=直接拒绝）语义不属于三档之一，保留为高级模式。
 */
import type { SandboxPermissionLevel } from '@openliri/infra/utils/toolContract/Tool';
import type { PermissionMode } from './PermissionMode';
import type { SessionApprovalMode } from './sessionApprovalMode';

export type SecurityTier = 'workspace' | 'ask' | 'full';

/** 三档取值域（用于白名单校验与遍历） */
export const SECURITY_TIERS: readonly SecurityTier[] = [
  'workspace',
  'ask',
  'full',
];

export interface ResolvedSecurityTier {
  tier: SecurityTier;
  approvalMode: SessionApprovalMode;
  permissionMode: PermissionMode;
  /** 三档都不关闭沙箱总开关；关沙箱是独立开关，不与档位绑死 */
  sandboxEnabled: true;
  permissionLevel: SandboxPermissionLevel;
}

const TIER_PRESETS: Record<SecurityTier, Omit<ResolvedSecurityTier, 'tier'>> = {
  workspace: {
    approvalMode: 'auto-local',
    permissionMode: 'default',
    sandboxEnabled: true,
    permissionLevel: 'standard',
  },
  ask: {
    approvalMode: 'ask',
    permissionMode: 'plan',
    sandboxEnabled: true,
    permissionLevel: 'standard',
  },
  full: {
    approvalMode: 'ask',
    permissionMode: 'bypass',
    sandboxEnabled: true,
    permissionLevel: 'full',
  },
};

/** 是否合法档位（HTTP 入参白名单用；非法值调用方应 400，不静默回退） */
export function isSecurityTier(value: unknown): value is SecurityTier {
  return (
    typeof value === 'string' &&
    (SECURITY_TIERS as readonly string[]).includes(value)
  );
}

/** 解析档位对应的底层权限/沙箱字段（唯一映射点） */
export function resolveSecurityTier(tier: SecurityTier): ResolvedSecurityTier {
  return { tier, ...TIER_PRESETS[tier] };
}
