/**
 * 基于只读 preflight 的 canary 会话提升命令（默认 dry-run）。
 *
 * 仅提升影子对比通过（can-switch）的会话；disabled 会话与影子 mismatch 会话
 * 显式跳过，不修改 mode/disableList 语义。execute=true 才写 persisted switched。
 */
import { JsonlSessionPersistence } from "./JsonlSessionPersistence";
import {
  SessionCanaryPolicyStore,
  type SessionCanaryPolicy,
} from "./SessionCanaryPolicy";
import {
  buildSessionMigrationPreflight,
  PREFLIGHT_ACTION,
} from "./SessionMigrationPreflight";
import { CANARY_GATE_REASON } from "./SessionCanaryGate";

export interface SessionCanaryPromotionItem {
  sessionId: string;
  action: "promote" | "skip-disabled" | "skip-mismatch" | "not-ready";
  shadowOk: boolean;
}

export interface SessionCanaryPromotionReport {
  execute: boolean;
  policyFilePath: string;
  candidates: number;
  promoted: number;
  skippedDisabled: number;
  mismatched: number;
  items: SessionCanaryPromotionItem[];
}

export interface PromoteShadowVerifiedOptions {
  policyFilePath: string;
  legacySessionsDir: string;
  kernelSessionsDir: string;
  execute?: boolean;
}

export async function promoteShadowVerifiedSessions(
  options: PromoteShadowVerifiedOptions,
): Promise<SessionCanaryPromotionReport> {
  const port = new JsonlSessionPersistence(options.kernelSessionsDir);
  const store = new SessionCanaryPolicyStore(options.policyFilePath);
  const policy: SessionCanaryPolicy = await store.load();
  const preflight = await buildSessionMigrationPreflight({
    legacySessionsDir: options.legacySessionsDir,
    port,
    policy,
  });
  const items: SessionCanaryPromotionItem[] = preflight.items.map((item) => {
    const shadowOk = item.shadowOk === true;
    if (
      policy.disableList.includes(item.sessionId) ||
      item.gate.reason === CANARY_GATE_REASON.disabled
    ) {
      return { sessionId: item.sessionId, action: "skip-disabled", shadowOk };
    }
    if (policy.switched.includes(item.sessionId)) {
      // 幂等：已 switched 会话不再计入本次候选/提升
      return { sessionId: item.sessionId, action: "not-ready", shadowOk };
    }
    if (
      item.action === PREFLIGHT_ACTION.mismatch ||
      (item.shadowStatus === "compared" && !shadowOk)
    ) {
      return { sessionId: item.sessionId, action: "skip-mismatch", shadowOk };
    }
    if (item.action === PREFLIGHT_ACTION.canSwitch && shadowOk) {
      return { sessionId: item.sessionId, action: "promote", shadowOk };
    }
    return { sessionId: item.sessionId, action: "not-ready", shadowOk };
  });
  const candidates = items.filter((item) => item.action === "promote").length;
  let promoted = 0;
  if (options.execute === true) {
    for (const item of items) {
      if (item.action !== "promote") continue;
      await store.markSwitched(item.sessionId);
      promoted += 1;
    }
  }
  return {
    execute: options.execute === true,
    policyFilePath: options.policyFilePath,
    candidates,
    promoted,
    skippedDisabled: items.filter(
      (item) => item.action === "skip-disabled",
    ).length,
    mismatched: items.filter((item) => item.action === "skip-mismatch").length,
    items,
  };
}
