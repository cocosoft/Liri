import i18n from "../i18n";
import { sessionService } from "../services/sessionService";
import { useSessionStore } from "../stores/sessionStore";
import { toastError, toastWarning } from "../stores/toastStore";
import { insertComposerText } from "../lib/composerBridge";
import { formatSessionSelectionQuote } from "./sessionQuote";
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
  | {
      ok: false;
      reason: "no-session" | "nested-sidechat" | "create-failed" | "empty-quote";
    };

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

function warnPlanFailure(reason: "no-session" | "nested-sidechat"): void {
  toastWarning(
    i18n.t(
      reason === "no-session"
        ? "chat.sidechatCommandNoSession"
        : "chat.sidechatCommandNested"
    )
  );
}

async function createSideChatAndSwitch(input: {
  sourceId: string;
  action: string;
  initialQuote?: string;
}): Promise<SideChatCommandResult> {
  try {
    const result = await sessionService.createSideChatSession(
      input.sourceId,
      undefined,
      i18n.t("chat.sidechatDefaultTitle")
    );
    await useSessionStore.getState().loadSessions();
    await useSessionStore.getState().switchSession(result.sessionId);
    if (input.initialQuote) {
      insertComposerText(input.initialQuote, result.sessionId);
    }
    return { ok: true, sessionId: result.sessionId };
  } catch (err) {
    handleClientError(
      err,
      { module: "components:chatInput", action: input.action },
      "warn"
    );
    const message =
      err instanceof Error && err.message.trim()
        ? err.message
        : i18n.t("chat.createSideChatFailed");
    toastError(new Error(message));
    return { ok: false, reason: "create-failed" };
  }
}

/** 执行 /side：复用 sidechat 生命周期策略创建并切换到子会话；逻辑外移避免 ChatInput 膨胀 */
export async function executeSideChatSlashCommand(
  source: SideChatCommandSource | null | undefined
): Promise<SideChatCommandResult> {
  const plan = planSideChatCommand(source);
  if (!plan.ok) {
    warnPlanFailure(plan.reason);
    return plan;
  }
  return createSideChatAndSwitch({
    sourceId: plan.sourceId,
    action: "sideCommand",
  });
}

/** 2026-12-27 Issue #488：选区直接创建 sidechat，并把选区引用块预填到子会话草稿 */
export async function executeSideChatSelectionCommand(
  source: SideChatCommandSource | null | undefined,
  selectedText: string
): Promise<SideChatCommandResult> {
  const quote = formatSessionSelectionQuote(selectedText);
  if (!quote) return { ok: false, reason: "empty-quote" };
  const plan = planSideChatCommand(source);
  if (!plan.ok) {
    warnPlanFailure(plan.reason);
    return plan;
  }
  return createSideChatAndSwitch({
    sourceId: plan.sourceId,
    action: "selectionSideChat",
    initialQuote: quote,
  });
}
