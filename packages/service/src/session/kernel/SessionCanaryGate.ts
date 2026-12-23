/**
 * 阶段 P3（2026-12-22）：canary 切换门禁。
 *
 * 规则：
 * - 路由策略先决定期望事实源（新内核 / 旧事实源）；
 * - 新会话允许直接切内核（无旧历史可对比）；
 * - 存量会话必须影子扫描 `compared && ok` 才允许切内核，否则 fail-closed 留在旧事实源；
 * - 可选自动回退：影子 mismatch 时把会话写入 disableList（后续始终旧事实源）。
 */
import {
  SESSION_FACT_SOURCE,
  resolveSessionFactSource,
  type SessionCanaryPolicy,
  type SessionCanaryPolicyStore,
  type SessionFactSource,
} from "./SessionCanaryPolicy";
import type { ShadowScanResult } from "./SessionShadowScanner";

export const CANARY_GATE_REASON = {
  disabled: "disabled-session",
  policyLegacy: "policy-legacy",
  newSession: "new-session",
  shadowOk: "shadow-ok",
  shadowMismatch: "shadow-mismatch",
  shadowMissing: "shadow-missing",
  shadowRequired: "shadow-required",
  shadowSkipped: "shadow-skipped",
  alreadySwitched: "already-switched",
  forcedKernel: "forced-kernel",
} as const;

export type CanaryGateReason =
  (typeof CANARY_GATE_REASON)[keyof typeof CANARY_GATE_REASON];

export interface SessionCanaryGateDecision {
  sessionId: string;
  source: SessionFactSource;
  allowedKernel: boolean;
  reason: CanaryGateReason;
  /** 影子扫描结果摘要（存在扫描时） */
  shadowStatus?: ShadowScanResult["status"];
  shadowOk?: boolean;
}

export interface EvaluateCanaryGateOptions {
  isNewSession?: boolean;
  shadow?: ShadowScanResult;
  /** 存量会话默认必须影子通过（true）；显式 false 仅用于测试/受控切换 */
  requireShadowForExisting?: boolean;
}

export function evaluateSessionCanaryGate(
  policy: SessionCanaryPolicy,
  sessionId: string,
  options: EvaluateCanaryGateOptions = {},
): SessionCanaryGateDecision {
  const desired = resolveSessionFactSource(policy, sessionId, {
    isNewSession: options.isNewSession,
  });
  const base = { sessionId, shadowStatus: options.shadow?.status };

  if (desired === SESSION_FACT_SOURCE.legacy) {
    return {
      ...base,
      source: SESSION_FACT_SOURCE.legacy,
      allowedKernel: false,
      reason: policy.disableList.includes(sessionId)
        ? CANARY_GATE_REASON.disabled
        : CANARY_GATE_REASON.policyLegacy,
    };
  }

  if (options.isNewSession) {
    return {
      ...base,
      source: SESSION_FACT_SOURCE.kernel,
      allowedKernel: true,
      reason: CANARY_GATE_REASON.newSession,
    };
  }

  // 已切换会话：内核写入后旧投影不再更新，影子必然失配，不再作为每次写入的门禁
  if (policy.switched.includes(sessionId)) {
    return {
      ...base,
      source: SESSION_FACT_SOURCE.kernel,
      allowedKernel: true,
      reason: CANARY_GATE_REASON.alreadySwitched,
    };
  }

  const requireShadow = options.requireShadowForExisting !== false;
  if (!options.shadow) {
    return requireShadow
      ? {
          ...base,
          source: SESSION_FACT_SOURCE.legacy,
          allowedKernel: false,
          reason: CANARY_GATE_REASON.shadowRequired,
        }
      : {
          ...base,
          source: SESSION_FACT_SOURCE.kernel,
          allowedKernel: true,
          reason: CANARY_GATE_REASON.shadowSkipped,
        };
  }

  const shadowOk =
    options.shadow.status === "compared" && options.shadow.ok === true;
  if (shadowOk) {
    return {
      ...base,
      source: SESSION_FACT_SOURCE.kernel,
      allowedKernel: true,
      reason: CANARY_GATE_REASON.shadowOk,
      shadowOk: true,
    };
  }
  return {
    ...base,
    source: SESSION_FACT_SOURCE.legacy,
    allowedKernel: false,
    reason:
      options.shadow.status === "compared"
        ? CANARY_GATE_REASON.shadowMismatch
        : CANARY_GATE_REASON.shadowMissing,
    shadowOk: false,
  };
}

export interface EnforceCanaryGateOptions extends EvaluateCanaryGateOptions {
  store?: SessionCanaryPolicyStore;
  /** 影子 mismatch 时自动把会话写入 disableList（需 store） */
  autoRollbackOnMismatch?: boolean;
}

export async function enforceSessionCanaryGate(
  policy: SessionCanaryPolicy,
  sessionId: string,
  options: EnforceCanaryGateOptions = {},
): Promise<SessionCanaryGateDecision> {
  const decision = evaluateSessionCanaryGate(policy, sessionId, options);
  if (
    options.autoRollbackOnMismatch &&
    options.store &&
    decision.reason === CANARY_GATE_REASON.shadowMismatch
  ) {
    await options.store.disableSession(sessionId);
  }
  return decision;
}
