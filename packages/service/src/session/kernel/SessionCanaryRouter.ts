/**
 * 阶段 P3（2026-12-22）：canary 路由编排服务。
 *
 * 将“策略存储 + 影子扫描 + 切换门禁 + 自动回退”串成单入口：
 * - 策略期望旧事实源 ⇒ 不扫描，直接返回旧事实源；
 * - 期望新内核的新会话 ⇒ 免影子，直接返回内核；
 * - 期望新内核的存量会话 ⇒ 只读影子扫描后再过门禁（mismatch 可自动写入 disableList）。
 */
import {
  SESSION_FACT_SOURCE,
  SessionCanaryPolicyStore,
  resolveSessionFactSource,
} from "./SessionCanaryPolicy";
import {
  enforceSessionCanaryGate,
  type SessionCanaryGateDecision,
} from "./SessionCanaryGate";
import { scanSessionShadow } from "./SessionShadowScanner";
import type { SessionPersistencePort } from "../contracts/sessionPersistenceContract";

export interface SessionCanaryRouterOptions {
  store: SessionCanaryPolicyStore;
  port: SessionPersistencePort;
  /** 给定会话的旧 messages.jsonl 投影路径 */
  legacyFilePathForSession: (sessionId: string) => string;
  autoRollbackOnMismatch?: boolean;
  requireShadowForExisting?: boolean;
  /** 2026-12-26：missing-kernel/missing-legacy 负缓存 TTL（默认 60s），避免每次读取重扫旧投影 */
  negativeShadowCacheTtlMs?: number;
}

export interface RouteSessionOptions {
  isNewSession?: boolean;
  /** 调用方已确认会话由内核承载（如投影事件追加），跳过影子重扫直接路由内核 */
  forceKernel?: boolean;
}

export class SessionCanaryRouter {
  private readonly negativeShadowCache = new Map<
    string,
    { at: number; shadow: Awaited<ReturnType<typeof scanSessionShadow>> }
  >();
  private readonly negativeShadowCacheTtlMs: number;

  constructor(private readonly options: SessionCanaryRouterOptions) {
    this.negativeShadowCacheTtlMs =
      typeof options.negativeShadowCacheTtlMs === 'number' &&
      options.negativeShadowCacheTtlMs >= 0
        ? options.negativeShadowCacheTtlMs
        : 60_000;
  }

  /** 测试/策略变更时清空负缓存 */
  invalidateShadowCache(sessionId?: string): void {
    if (sessionId) this.negativeShadowCache.delete(sessionId);
    else this.negativeShadowCache.clear();
  }

  async decide(
    sessionId: string,
    routeOptions: RouteSessionOptions = {},
  ): Promise<SessionCanaryGateDecision> {
    if (routeOptions.forceKernel === true) {
      return {
        sessionId,
        source: SESSION_FACT_SOURCE.kernel,
        allowedKernel: true,
        reason: "forced-kernel",
      };
    }
    const isNewSession = routeOptions.isNewSession === true;
    const policy = await this.options.store.load();
    const desired = resolveSessionFactSource(policy, sessionId, {
      isNewSession,
    });

    let shadow;
    // 已切换会话由 gate 直接返回 already-switched；旧投影在内核写入后已冻结，
    // 每次读取都重扫全量 legacy/kernel 事件只会造成数百毫秒读延迟，必须跳过。
    const alreadySwitched = policy.switched.includes(sessionId);
    if (
      desired === SESSION_FACT_SOURCE.kernel &&
      !isNewSession &&
      !alreadySwitched
    ) {
      const cached = this.negativeShadowCache.get(sessionId);
      if (
        cached &&
        Date.now() - cached.at < this.negativeShadowCacheTtlMs
      ) {
        shadow = cached.shadow;
      } else {
        shadow = await scanSessionShadow({
          sessionId,
          legacyFilePath: this.options.legacyFilePathForSession(sessionId),
          port: this.options.port,
        });
        if (
          shadow.status === 'missing-kernel' ||
          shadow.status === 'missing-legacy'
        ) {
          this.negativeShadowCache.set(sessionId, {
            at: Date.now(),
            shadow,
          });
          if (this.negativeShadowCache.size > 500) {
            const oldestKey = this.negativeShadowCache.keys().next().value;
            if (oldestKey) this.negativeShadowCache.delete(oldestKey);
          }
        }
      }
    }

    return enforceSessionCanaryGate(policy, sessionId, {
      isNewSession,
      shadow,
      requireShadowForExisting: this.options.requireShadowForExisting,
      store: this.options.store,
      autoRollbackOnMismatch: this.options.autoRollbackOnMismatch,
    });
  }
}
