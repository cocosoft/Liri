import i18n from "../i18n";
import { sessionService } from "../services/sessionService";
import { useSessionStore } from "../stores/sessionStore";
import { toastError, toastWarning } from "../stores/toastStore";
import { handleClientError } from "./handleError";

export interface SideChatCommandSource {
  id: string;
  sideChat?: boolean;
}

export type SideChatCommandPlan =
  | { ok: true; sourceId: string }
  | { ok: false; reason: "no-session" | "nested-sidechat" };

export type SideChatCommandResult =
  | { ok: true; sessionId: string }
  | { ok: false; reason: "no-session" | "nested-sidechat" | "create-failed" };

/** 2026-12-27 Issue #459：/side 命令前置判定（无会话 / 不可嵌套 sidechat） */
export function planSideChatCommand(
  source: SideChatCommandSource | null | undefined
): SideChatCommandPlan {
  if (!source?.id) return { ok: false, reason: "no-session" };
  if (source.sideChat === true) {
    return { ok: false, reason: "nested-sidechat" };
  }
  return { ok: true, sourceId: source.id };
}

/** 执行 /side：复用 sidechat 生命周期策略创建并切换到子会话；逻辑外移避免 ChatInput 膨胀 */
export async function executeSideChatSlashCommand(
  source: SideChatCommandSource | null | undefined
): Promise<SideChatCommandResult> {
  const plan = planSideChatCommand(source);
  if (!plan.ok) {
    toastWarning(
      i18n.t(
        plan.reason === "no-session"
          ? "chat.sidechatCommandNoSession"
          : "chat.sidechatCommandNested"
      )
    );
    return plan;
  }
  try {
    const result = await sessionService.createSideChatSession(
      plan.sourceId,
      undefined,
      i18n.t("chat.sidechatDefaultTitle")
    );
    await useSessionStore.getState().loadSessions();
    await useSessionStore.getState().switchSession(result.sessionId);
    return { ok: true, sessionId: result.sessionId };
  } catch (err) {
    handleClientError(
      err,
      { module: "components:chatInput", action: "sideCommand" },
      "warn"
    );
    toastError(new Error(i18n.t("chat.createSideChatFailed")));
    return { ok: false, reason: "create-failed" };
  }
}
