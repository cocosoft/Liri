/**
 * 阶段 P3（2026-12-22）：迁移/切换只读预检报告。
 *
 * 合并三部分只读信息：
 * 1) 旧会话目录 inventory（是否已迁移/空/坏行）；
 * 2) 已迁移会话影子扫描（旧投影 vs 内核派生是否一致）；
 * 3) canary 门禁决策（策略 + 影子结果）。
 *
 * 全程只读：不迁移、不写入策略、不创建内核目录，仅产出逐会话动作与汇总。
 */
import type { SessionPersistencePort } from '../contracts/sessionPersistenceContract';
import type { SessionCanaryPolicy } from './SessionCanaryPolicy';
import { SessionCanaryPolicyStore } from './SessionCanaryPolicy';
import { inventoryLegacySessions } from './LegacyMigrationBatch';
import { scanSessionShadow } from './SessionShadowScanner';
import {
  CANARY_GATE_REASON,
  evaluateSessionCanaryGate,
  type SessionCanaryGateDecision,
} from './SessionCanaryGate';

export const PREFLIGHT_ACTION = {
  canSwitch: 'can-switch',
  migrateFirst: 'migrate-first',
  mismatch: 'mismatch',
  keepLegacy: 'keep-legacy',
} as const;

export type PreflightAction =
  (typeof PREFLIGHT_ACTION)[keyof typeof PREFLIGHT_ACTION];

export interface PreflightSessionItem {
  sessionId: string;
  inventoryStatus: string;
  legacyMessages: number;
  badLines: number;
  lossy: boolean;
  existingKernelEvents: number | null;
  shadowStatus?: string;
  shadowOk?: boolean;
  gate: SessionCanaryGateDecision;
  action: PreflightAction;
  warnings: string[];
}

export interface SessionMigrationPreflightReport {
  total: number;
  canSwitch: number;
  needsMigration: number;
  mismatched: number;
  keepLegacy: number;
  lossy: number;
  items: PreflightSessionItem[];
}

export interface SessionMigrationPreflightOptions {
  legacySessionsDir: string;
  port: SessionPersistencePort;
  policy: SessionCanaryPolicy;
}

export async function buildSessionMigrationPreflight(
  options: SessionMigrationPreflightOptions
): Promise<SessionMigrationPreflightReport> {
  const { legacySessionsDir, port, policy } = options;
  const inventory = await inventoryLegacySessions({
    legacySessionsDir,
    port,
  });
  const items: PreflightSessionItem[] = [];

  for (const inv of inventory.items) {
    let shadow;
    if (
      inv.status === 'already-migrated' &&
      inv.existingKernelEvents !== null &&
      inv.existingKernelEvents > 0
    ) {
      shadow = await scanSessionShadow({
        sessionId: inv.sessionId,
        legacyFilePath: inv.legacyFilePath,
        port,
      });
    }
    const gate = evaluateSessionCanaryGate(policy, inv.sessionId, {
      isNewSession: false,
      shadow,
    });

    let action: PreflightAction;
    if (inv.status === 'ready') {
      action = PREFLIGHT_ACTION.migrateFirst;
    } else if (
      inv.status === 'already-migrated' &&
      gate.reason === CANARY_GATE_REASON.shadowMismatch
    ) {
      action = PREFLIGHT_ACTION.mismatch;
    } else if (
      inv.status === 'already-migrated' &&
      shadow &&
      shadow.status === 'compared' &&
      shadow.ok &&
      gate.source === 'kernel'
    ) {
      action = PREFLIGHT_ACTION.canSwitch;
    } else {
      action = PREFLIGHT_ACTION.keepLegacy;
    }

    items.push({
      sessionId: inv.sessionId,
      inventoryStatus: inv.status,
      legacyMessages: inv.legacyMessages,
      badLines: inv.badLines,
      lossy: inv.estimatedLossy,
      existingKernelEvents: inv.existingKernelEvents,
      ...(shadow !== undefined
        ? { shadowStatus: shadow.status, shadowOk: shadow.ok }
        : {}),
      gate,
      action,
      warnings: inv.warnings,
    });
  }

  return {
    total: items.length,
    canSwitch: items.filter((i) => i.action === PREFLIGHT_ACTION.canSwitch)
      .length,
    needsMigration: items.filter(
      (i) => i.action === PREFLIGHT_ACTION.migrateFirst
    ).length,
    mismatched: items.filter((i) => i.action === PREFLIGHT_ACTION.mismatch)
      .length,
    keepLegacy: items.filter((i) => i.action === PREFLIGHT_ACTION.keepLegacy)
      .length,
    lossy: items.filter((i) => i.lossy).length,
    items,
  };
}

/** 便利入口：从策略文件加载策略后生成只读预检报告 */
export async function loadPolicyAndBuildPreflight(
  legacySessionsDir: string,
  port: SessionPersistencePort,
  policyFilePath: string
): Promise<SessionMigrationPreflightReport> {
  const store = new SessionCanaryPolicyStore(policyFilePath);
  const policy = await store.load();
  return buildSessionMigrationPreflight({
    legacySessionsDir,
    port,
    policy,
  });
}
