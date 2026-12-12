import { useTranslation } from "react-i18next";
import { useSessionStore } from "../../stores/sessionStore";

/**
 * UI 期 UI-3（2026-09-23 修复计划 §十）：临时对话开关（A1）。
 *
 * 迁移自 `ChatArea` 内的独立一行（原实现独占输入框上方一整行，用户反馈"太挤了"）
 * ——逻辑与状态契约**逐字保留**，只是宿主从"独立行"改为 `ChatInput` 工具栏行内
 * （与模式选择器 / 上传 / emoji 同行）。
 *
 * - 状态源：`currentSession.metadata.temporary === true`（**持久化标记**，符合 CS02
 *   —— 禁止用标题字符串判断）；
 * - 切换动作：新建对应模式会话 + URL `?temporary=1` 同步（对齐 Copilot Temporary）；
 * - 全文说明走 `title`，行内只在开启时显示精简徽标（避免与同行工具按钮挤压）。
 *
 * 2026-11-05（前端控制面简化 A′）：从输入区工具栏移到「新建会话」入口旁，
 * 以 `compact` 纯图标形态挂载（它本就是"新建会话"动作，不该占会话级工具栏）。
 */
/** 退出临时模式后回收旧临时会话（失败仅告警：新会话已就位，不影响当前使用） */
async function discardTemporarySession(sessionId: string): Promise<void> {
  try {
    const { sessionService } = await import("../../services/sessionService");
    await sessionService.delete(sessionId);
  } catch (e) {
    const { handleClientError } = await import("@/utils/handleError");
    handleClientError(e, {
      module: "components:ChatArea:TemporarySessionToggle",
      action: "discardTemporarySession",
    });
  }
}

function TemporarySessionToggle({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  const currentSession = useSessionStore((s) => s.currentSession);
  const createSession = useSessionStore((s) => s.createSession);
  const isTemporary = currentSession?.metadata?.temporary === true;

  const handleToggle = (next: boolean) => {
    if (next === isTemporary) return; // 已在目标模式，无需新建
    // 关闭时回到普通会话（标题用"新建会话"），开启时用"临时对话"
    const title = next ? t("chat.temporaryToggle") : t("chat.newSession");
    const previousSessionId = currentSession?.id;
    const previousWasTemporary = isTemporary;
    void createSession(title, { temporary: next })
      .then(() => {
        const url = new URL(window.location.href);
        if (next) url.searchParams.set("temporary", "1");
        else url.searchParams.delete("temporary");
        window.history.replaceState({}, "", url.pathname + url.search);
        // A1 临时对话（2026-12-12）：退出临时模式即回收旧临时会话 —— 临时会话不入历史
        // 列表（后端 lite 列表过滤）⇒ UI 无删除入口，不回收就会永久留在磁盘
        // （含其 Inbox 审批项 / 检查点）。启动期清扫（TemporarySessionSweep）只兜底超 TTL 的。
        if (!next && previousWasTemporary && previousSessionId) {
          void discardTemporarySession(previousSessionId);
        }
      })
      .catch(() => {
        // @ignore-catch — 创建失败已由 createChatSession toast，URL 保持原样避免状态不一致
      });
  };

  if (compact) {
    return (
      <button
        type="button"
        onClick={() => handleToggle(!isTemporary)}
        className={`rounded-lg p-1 transition-colors ${
          isTemporary
            ? "bg-amber-100 text-amber-600 hover:bg-amber-200 dark:bg-amber-900/30 dark:text-amber-400 dark:hover:bg-amber-900/50"
            : "text-gray-400 hover:bg-gray-200 hover:text-gray-600 dark:hover:bg-gray-600 dark:hover:text-gray-200"
        }`}
        aria-pressed={isTemporary}
        aria-label={t("chat.temporaryToggle")}
        title={t("chat.temporaryHint")}
      >
        <svg
          className="h-4 w-4"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
          />
        </svg>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => handleToggle(!isTemporary)}
      className={`ml-auto flex items-center gap-1.5 text-xs font-medium rounded-lg px-2 py-0.5 transition-colors ${
        isTemporary
          ? "text-amber-600 dark:text-amber-400 bg-amber-100 dark:bg-amber-900/30 hover:bg-amber-200 dark:hover:bg-amber-900/50"
          : "text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
      }`}
      aria-pressed={isTemporary}
      title={t("chat.temporaryHint")}
    >
      <span>
        {isTemporary ? t("chat.temporaryBadge") : t("chat.temporaryToggle")}
      </span>
      <span
        className={`relative inline-flex w-7 h-4 rounded-full transition-colors ${
          isTemporary ? "bg-amber-500" : "bg-gray-300 dark:bg-gray-600"
        }`}
      >
        <span
          className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-all ${
            isTemporary ? "left-3.5" : "left-0.5"
          }`}
        />
      </span>
    </button>
  );
}

export default TemporarySessionToggle;
