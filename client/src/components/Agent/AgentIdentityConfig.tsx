/**
 * Agent 身份配置（SOUL.md）
 *
 * 2026-12-03（Agent 治理 P1）：原组件编辑 `agent.identity`，该配置全仓无运行时消费者。
 * 现改为直接编辑 `SOUL.md`（`/v1/soul`）—— 内容由 `buildSoulSection()` 注入系统提示，
 * 是**真实生效**的身份来源。
 */
import { useTranslation } from "react-i18next";

interface AgentIdentityConfigProps {
  isDark: boolean;
  content: string;
  onChange: (content: string) => void;
  onSave: () => void;
  saving: boolean;
  message: { type: "success" | "error"; text: string } | null;
}

function AgentIdentityConfig({
  isDark,
  content,
  onChange,
  onSave,
  saving,
  message,
}: AgentIdentityConfigProps) {
  const { t } = useTranslation();

  return (
    <div className="space-y-4">
      <div>
        <h2
          className={`text-lg font-medium ${isDark ? "text-gray-100" : "text-gray-900"}`}
        >
          {t("agent.identityConfigTitle")}
        </h2>
        <p
          className={`mt-1 text-sm ${isDark ? "text-gray-400" : "text-gray-500"}`}
        >
          {t("agent.soulHint")}
        </p>
      </div>

      <textarea
        value={content}
        onChange={(e) => onChange(e.target.value)}
        disabled={saving}
        rows={20}
        spellCheck={false}
        className={`w-full px-3 py-2 rounded-lg border font-mono text-sm resize-y ${
          isDark
            ? "bg-gray-800 border-gray-700 text-gray-100"
            : "bg-white border-gray-300 text-gray-900"
        } focus:outline-none focus:ring-2 focus:ring-blue-500`}
      />

      <div className="flex items-center gap-3">
        <button
          onClick={onSave}
          disabled={saving}
          className="px-4 py-1.5 bg-blue-500 text-white text-sm rounded hover:bg-blue-600 disabled:opacity-50 transition-colors"
        >
          {saving ? t("workspace.savingNow") : t("common.save")}
        </button>
        {message && (
          <span
            className={`text-sm ${
              message.type === "success"
                ? "text-green-600 dark:text-green-400"
                : "text-red-600 dark:text-red-400"
            }`}
          >
            {message.text}
          </span>
        )}
      </div>
    </div>
  );
}

export default AgentIdentityConfig;
