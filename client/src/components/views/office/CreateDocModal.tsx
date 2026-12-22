/**
 * CreateDocModal — 文档创建模态框
 * OFF-22 / OFF-20：后端 degraded（OfficeCLI 未安装）仍可用内置原生生成器创建文档，
 * 因此仅在模块未就绪时阻止创建；模板列表来自 /v1/doc/status 的真实模板名。
 */

import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { officeService } from "../../../services/officeService";
import { useChatStore } from "../../../stores/chat";
import { handleClientError } from "../../../utils/handleError";

/** 已知模板名 → 文案 key（未知模板回退显示原始名称） */
const TEMPLATE_LABEL_KEYS: Record<string, string> = {
  "weekly-report": "office.docTemplateWeekly",
  "meeting-minutes": "office.docTemplateMeeting",
  "tech-design": "office.docTemplateTechDesign",
  prd: "office.docTemplatePrd",
};

interface CreateDocModalProps {
  /** 默认文档类型 */
  defaultType?: "docx" | "xlsx" | "pptx";
  onClose: () => void;
}

export default function CreateDocModal({
  defaultType = "docx",
  onClose,
}: CreateDocModalProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [type, setType] = useState(defaultType);
  const [template, setTemplate] = useState("");
  const [templates, setTemplates] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [statusCheck, setStatusCheck] = useState<
    "loading" | "ready" | "unavailable"
  >("loading");
  const [degradedMode, setDegradedMode] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // 进入时检查文档模块状态（full / degraded 均可创建；degraded 走内置原生生成）
  useEffect(() => {
    officeService
      .getDocStatus()
      .then((res) => {
        const data = res.data?.data;
        const status = data?.status;
        if (status === "full" || status === "degraded") {
          setDegradedMode(status === "degraded");
          setTemplates(data?.templates ?? []);
          setStatusCheck("ready");
        } else {
          setStatusCheck("unavailable");
        }
      })
      .catch((err) => {
        handleClientError(err, {
          module: "views:office:CreateDocModal",
          action: "getDocStatus",
        });
        setStatusCheck("unavailable");
      });
  }, []);

  function templateLabel(name: string): string {
    const key = TEMPLATE_LABEL_KEYS[name];
    return key ? t(key, name) : name;
  }

  /** 通过 AI 聊天创建文档 */
  async function handleCreate() {
    setSending(true);
    setCreateError(null);
    try {
      const prompts: Record<string, string> = {
        docx: t("office.docPromptDocx"),
        xlsx: t("office.docPromptXlsx"),
        pptx: t("office.docPromptPptx"),
      };
      const prompt = template
        ? t("office.docPromptFromTemplate", {
            template: `${templateLabel(template)}（${template}）`,
            type,
          })
        : prompts[type] || prompts.docx;
      await useChatStore.getState().sendMessage(prompt);
      onClose();
      navigate("/chat");
    } catch (err) {
      handleClientError(err, {
        module: "views:office:CreateDocModal",
        action: "createDoc",
      });
      setCreateError(
        t("office.docCreateError", "创建失败，请稍后在聊天界面中重试"),
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-[480px] bg-white dark:bg-gray-950 rounded-xl overflow-hidden shadow-2xl">
        {/* 头部 */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200 dark:border-gray-700">
          <span className="text-sm font-semibold text-gray-900 dark:text-white">
            {t("office.docCreate", "创建文档")}
          </span>
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 text-lg leading-none p-1"
          >
            ✕
          </button>
        </div>

        <div className="p-5">
          {statusCheck === "loading" && (
            <div className="text-center py-8 text-gray-400 animate-pulse">
              {t("common.loading", "加载中...")}
            </div>
          )}

          {statusCheck === "unavailable" && (
            <div className="text-center py-4">
              <p className="text-sm text-amber-800 dark:text-amber-200 font-medium mb-2">
                {t("office.docModuleNotReadyTitle", "文档模块未就绪")}
              </p>
              <p className="text-xs text-amber-700 dark:text-amber-300 mb-4">
                {t("office.docModuleNotReadyHint", "请稍后重试")}
              </p>
              <button
                onClick={onClose}
                className="px-4 py-2 text-xs bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition-colors"
              >
                {t("common.close", "关闭")}
              </button>
            </div>
          )}

          {statusCheck === "ready" && (
            <div className="space-y-4">
              {degradedMode && (
                <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 p-3">
                  <div className="text-xs font-medium text-amber-800 dark:text-amber-200 mb-1">
                    {t("office.docDegradedTitle")}
                  </div>
                  <div className="text-xs text-amber-700 dark:text-amber-300">
                    {t("office.docDegradedHint")}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                  {t("office.docType", "文档类型")}
                </label>
                <div className="flex gap-2">
                  {(["docx", "xlsx", "pptx"] as const).map((t) => (
                    <button
                      key={t}
                      onClick={() => setType(t)}
                      className={`flex-1 px-3 py-2 text-sm border rounded-lg transition-colors ${
                        type === t
                          ? "border-blue-500 bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300"
                          : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400"
                      }`}
                    >
                      .{t}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                  {t("office.docTemplate", "模板（可选）")}
                </label>
                <select
                  value={template}
                  onChange={(e) => setTemplate(e.target.value)}
                  className="w-full border border-gray-300 dark:border-gray-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                >
                  <option value="">
                    {t("office.docTemplateNone", "无模板")}
                  </option>
                  {templates.map((name) => (
                    <option key={name} value={name}>
                      {templateLabel(name)}
                    </option>
                  ))}
                </select>
              </div>

              {createError && (
                <p
                  role="alert"
                  className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-lg px-3 py-2"
                >
                  {createError}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  onClick={onClose}
                  className="px-4 py-2 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200"
                >
                  {t("common.cancel", "取消")}
                </button>
                <button
                  onClick={handleCreate}
                  disabled={sending}
                  className="px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50"
                >
                  {sending
                    ? t("office.docCreating", "跳转中...")
                    : t("office.docCreate", "创建文档")}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
