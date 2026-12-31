/**
 * 会话运行态/停止流接口（自 sessionService.ts 拆出，保持 <2000 行门禁）。
 */
import type { SessionStatus } from "../types";
import { http as apiHttp, unwrapOrThrow } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

/**
 * N-45（2026-09-20）：取会话**运行态**（流式状态 + yield 状态）。
 *
 * `yieldState` 由后端**读时派生**：`'waiting'` = 本轮已让出、仍在等子任务结算；
 * `'unresolved'` = 已让出但未能自动恢复（进程重启 / 结算丢失）。
 *
 * 走**会话级端点**而非消息字段：真实让出轮次的承载消息会被前端 store 丢弃
 * （`chat-message-set-messages.ts` 只回填有 assistant 配对的 tool 消息，详见台账 N-48），
 * 故会话级状态不受消息管道影响。
 */
/**
 * 会话运行态（`GET /v1/sessions/:id/streaming`）
 *
 * 等待态可见性（2026-09-27 Spec `wait-state-visibility.md` D1）：
 * `pendingWake` = 本会话存在**待触发**的自唤醒等待（`sleep_for` / `sleep_until` /
 * `wake_on_job` / `wake_on_event`）。这类等待**不进** `YieldRegistry` ⇒ 其等待期
 * `yieldState` 为 `undefined`，此前前端因此看不到"仍在等"（界面看起来"答完了"）。
 */
export interface SessionRuntimeStatus {
  streaming: boolean;
  /**
   * 2026-12-02（B4）：本会话是否有**可 attach 的 run**。
   *
   * `streaming` 只说明后端有在跑的流；审批后续跑由服务端内部 `resumeStream()` 启动，
   * 不经 HTTP 流的 `beginRun` ⇒ attach 必 404。UI 仅当本字段为 true 时提供「接入」。
   * 缺省（旧后端）按 `false` 处理（不显示注定失败的动作）。
   */
  attachable?: boolean;
  /**
   * #2748 建议 2：客户端断开后 attach 宽限期的剩余毫秒数（仅处于宽限期时下发；
   * 旧后端/不在宽限期 ⇒ undefined）。前端据此展示「xx 秒后中止本轮」倒计时。
   */
  graceRemainingMs?: number;
  yieldState?: "waiting" | "unresolved";
  /** 待触发唤醒（多条时取 `triggerAt` 最早的一条；`triggerAt` 仅 timer 类才有） */
  pendingWake?: {
    kind: "timer" | "completion" | "event";
    triggerAt?: number;
    createdAt: number;
  };
  /**
   * 2026-12-02：会话**持久化状态**（后端 `GET /v1/sessions/:id/streaming` 同源下发）。
   *
   * 浮动栏「等待审批」改以 `requires_action` 为唯一判据（原为前端消息派生，
   * 与侧栏徽标是两套判据）。未知/脏值原样透传但不参与判定。
   */
  sessionStatus?: SessionStatus;
  /** #2783：attach 运行/终态摘要（供断线续传前探测） */
  runId?: string;
  lastSeq?: number;
  ended?: boolean;
  terminalStatus?: "done" | "aborted" | "error";
  terminalReason?: string;
  runEndReason?: string;
}

export async function getSessionRuntimeStatus(
  sessionId: string,
): Promise<SessionRuntimeStatus> {
  const res = await apiHttp.get<{
    streaming?: boolean;
    attachable?: boolean;
    graceRemainingMs?: number;
    yieldState?: "waiting" | "unresolved";
    sessionStatus?: string;
    runId?: string;
    lastSeq?: number;
    ended?: boolean;
    terminalStatus?: "done" | "aborted" | "error";
    terminalReason?: string;
    runEndReason?: string;
    pendingWake?: {
      kind?: "timer" | "completion" | "event";
      triggerAt?: number;
      createdAt?: number;
    };
  }>(ENDPOINTS.session.streaming(sessionId));
  const pw = res.data?.pendingWake;
  return {
    streaming: res.data?.streaming === true,
    attachable: res.data?.attachable === true,
    // #2748 建议 2：断连宽限剩余时间（缺省/非正数 ⇒ 不提供，不造默认值）
    ...(typeof res.data?.graceRemainingMs === "number" &&
    res.data.graceRemainingMs > 0
      ? { graceRemainingMs: res.data.graceRemainingMs }
      : {}),
    yieldState: res.data?.yieldState,
    // 2026-12-02：持久化会话状态（缺省 ⇒ 不提供，调用方按未知处理；不造默认值）
    ...(typeof res.data?.sessionStatus === "string"
      ? { sessionStatus: res.data.sessionStatus as SessionStatus }
      : {}),
    ...(typeof res.data?.runId === "string"
      ? { runId: res.data.runId }
      : {}),
    ...(typeof res.data?.lastSeq === "number"
      ? { lastSeq: res.data.lastSeq }
      : {}),
    ...(typeof res.data?.ended === "boolean"
      ? { ended: res.data.ended }
      : {}),
    ...(res.data?.terminalStatus === "done" ||
    res.data?.terminalStatus === "aborted" ||
    res.data?.terminalStatus === "error"
      ? { terminalStatus: res.data.terminalStatus }
      : {}),
    ...(typeof res.data?.terminalReason === "string"
      ? { terminalReason: res.data.terminalReason }
      : {}),
    ...(typeof res.data?.runEndReason === "string"
      ? { runEndReason: res.data.runEndReason }
      : {}),
    // 缺字段即"无待触发"（不造默认值）；createdAt 缺失视为非法条目、整条丢弃
    ...(pw && pw.kind && typeof pw.createdAt === "number"
      ? {
          pendingWake: {
            kind: pw.kind,
            ...(typeof pw.triggerAt === "number"
              ? { triggerAt: pw.triggerAt }
              : {}),
            createdAt: pw.createdAt,
          },
        }
      : {}),
  };
}

/**
 * 停止后端该会话正在进行的回复（2026-12-02，B4）。
 *
 * 与本地 `stopMessage()` 的分工：后者只 abort 当前页面的读端（attach 观察者断开
 * **不会**中止后端，见 Spec `stream-attach.md`）；本方法才是「让后端停下来」的
 * 显式信号，覆盖审批后续跑（服务端内部 `resumeStream()`，本页无本地 controller）。
 *
 * 后端幂等：无在跑的流 ⇒ `stopped:false`（不报错）。
 */
export async function stopSessionStream(
  sessionId: string,
): Promise<{ sessionId: string; stopped: boolean }> {
  const res = await apiHttp.post<{ sessionId?: string; stopped?: boolean }>(
    ENDPOINTS.session.stop(sessionId),
  );
  const data = unwrapOrThrow(res);
  return {
    sessionId: data?.sessionId ?? sessionId,
    stopped: data?.stopped === true,
  };
}
