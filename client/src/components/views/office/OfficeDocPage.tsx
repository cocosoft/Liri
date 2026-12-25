/**
 * OfficeDocPage — 文档管理子页面
 * 模板卡片、最近文档、一键创建（连通 AI 聊天）、安装引导
 */

import { useState, useEffect } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { DocIcon } from "../../../assets/icons/navigation";
import { officeService } from "../../../services/officeService";
import { officeApi } from "../../../services/officeApi";
import { handleClientError } from "../../../utils/handleError";
import { formatFileSize } from "../../../utils/format";
import { downloadOfficeDoc } from "./officeDownload";
import { OfficeExportMenu } from "./OfficeExportMenu";
import { useOfficeStore } from "../../../stores/officeStore";
import {
  useChatStore,
  inferFileType,
  SUPPORTED_FILE_ACCEPT,
} from "../../../stores/chat";
import FileTypeIcon from "../../ChatArea/FileTypeIcon";
import CreateDocModal from "./CreateDocModal";
import {
  OFFICE_FILE_FILTERS,
  matchesOfficeFileFilter,
  type OfficeFileFilter,
} from "../../../utils/officeFileFilter";
import RemoteTemplatePanel from "./RemoteTemplatePanel";

interface TemplateDef {
  id: string;
  /** 展示名：语言中立专名（如 PRD）直接给字面量 */
  name?: string;
  /** 展示名的 i18n key（与 name 二选一） */
  nameKey?: string;
  icon: string;
  scenarioKey: string;
  prompt: string;
  inputsKey: string;
}

const TEMPLATES: TemplateDef[] = [
  {
    id: "weekly-report",
    nameKey: "office.docTemplateWeekly",
    icon: "📋",
    scenarioKey: "office.docTemplateWeeklyScenario",
    prompt:
      "请用周报模板帮我创建本周工作总结文档，包括：\n1. 本周完成的工作\n2. 遇到的问题及解决方案\n3. 下周工作计划",
    inputsKey: "office.docTemplateWeeklyInputs",
  },
  {
    id: "meeting-minutes",
    nameKey: "office.docTemplateMeeting",
    icon: "📝",
    scenarioKey: "office.docTemplateMeetingScenario",
    prompt:
      "请用会议纪要模板帮我创建会议记录，包括：\n1. 会议主题\n2. 参会人员\n3. 讨论要点\n4. 决议事项\n5. 待办任务",
    inputsKey: "office.docTemplateMeetingInputs",
  },
  {
    id: "tech-design",
    nameKey: "office.docTemplateTechDesign",
    icon: "⚙️",
    scenarioKey: "office.docTemplateTechDesignScenario",
    prompt:
      "请用技术设计模板帮我创建技术方案，包括：\n1. 背景与目标\n2. 技术选型\n3. 架构设计\n4. 接口定义\n5. 风险评估",
    inputsKey: "office.docTemplateTechDesignInputs",
  },
  {
    id: "prd",
    name: "PRD",
    icon: "📄",
    scenarioKey: "office.docTemplatePrdScenario",
    prompt:
      "请用 PRD 模板帮我创建产品需求文档，包括：\n1. 产品背景\n2. 用户场景\n3. 功能需求\n4. 非功能需求\n5. 验收标准",
    inputsKey: "office.docTemplatePrdInputs",
  },
];

export default function OfficeDocPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { docStatus, fileList, docTemplates, setDocStatus } = useOfficeStore();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [docSearch, setDocSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<OfficeFileFilter>("all");
  const [dragOver, setDragOver] = useState(false);
  const [renamingName, setRenamingName] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [undoingName, setUndoingName] = useState<string | null>(null);
  const [creatingTemplate, setCreatingTemplate] = useState<string | null>(null);
  const [sendingToChat, setSendingToChat] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createModalType, setCreateModalType] = useState<
    "docx" | "xlsx" | "pptx"
  >("docx");
  /** 后端文档模块状态：full / degraded 均可创建（degraded 走内置原生生成，OFF-20） */
  const [docModuleStatus, setDocModuleStatus] = useState<string>("");
  const creationReady =
    docModuleStatus === "full" || docModuleStatus === "degraded";

  useEffect(() => {
    fetchDocStatus().finally(() => setLoading(false));
  }, []);

  /** D-11 修复：下载文档走 httpClient（携带鉴权头），替代原生 <a href> 导致 LIRI_API_SECRET 配置后 401 */
  async function handleDownloadDoc(name: string) {
    const result = await downloadOfficeDoc(name);
    if (!result.ok) {
      setError(result.message || t("office.downloadFailed", "下载失败"));
    }
  }

  /** 预览文档：跳转到办公主页中栏预览（支持 Office / PDF / 文本代码 / 图片等全部类型） */
  function handlePreviewDoc(name: string) {
    navigate(`/office?file=${encodeURIComponent(name)}`);
  }

  /** 重命名 output 目录内文件 */
  async function handleRenameDoc(oldName: string) {
    const newName = renameValue.trim();
    if (!newName || newName === oldName) {
      setRenamingName(null);
      setRenameValue("");
      return;
    }
    try {
      const res = await officeApi.renameDoc(oldName, newName);
      if ((res as { ok?: boolean })?.ok === false) {
        throw new Error(
          (res as { error?: { message?: string } })?.error?.message ??
            "rename failed",
        );
      }
      setRenamingName(null);
      setRenameValue("");
      await fetchDocStatus();
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeDocPage",
        action: "rename",
      });
      setError(t("office.renameFailed", "重命名失败"));
    }
  }

  /** 删除 output 目录内文件 */
  async function handleDeleteDoc(name: string) {
    if (!window.confirm(t("office.confirmDelete", "确定要删除此文件吗？")))
      return;
    try {
      const res = await officeApi.deleteDoc(name);
      if ((res as { ok?: boolean })?.ok === false) {
        throw new Error(
          (res as { error?: { message?: string } })?.error?.message ??
            "delete failed",
        );
      }
      await fetchDocStatus();
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeDocPage",
        action: "delete",
      });
      setError(t("office.deleteFailed", "删除失败"));
    }
  }

  /** 撤销文件最近一次 AI 编辑（阶段 2 边界补齐：文件列表入口） */
  async function handleUndoDoc(name: string, filePath?: string) {
    if (undoingName) return;
    setUndoingName(name);
    try {
      const res = (await officeApi.undoDoc(filePath ?? name)) as
        | {
            ok?: boolean;
            success?: boolean;
            error?: { message?: string };
            message?: string;
          }
        | undefined;
      if (res?.ok === false || res?.success === false) {
        throw new Error(res.error?.message ?? res.message ?? "undo failed");
      }
      await fetchDocStatus();
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeDocPage",
        action: "undo",
      });
      setError(t("office.undoFailed", "撤销失败（无可用历史备份）"));
    } finally {
      setUndoingName(null);
    }
  }

  /** 拖入外部文件 → 上传到 output 目录并刷新列表 */
  async function handleDocDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    const dropped = e.dataTransfer.files;
    if (!dropped || dropped.length === 0) return;
    try {
      for (const file of Array.from(dropped)) {
        await useOfficeStore.getState().uploadAndSelectFile(file);
      }
      await fetchDocStatus();
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeDocPage",
        action: "dropUpload",
      });
      setError(t("office.uploadFailed", "上传失败"));
    }
  }

  /** 上传任意可预览文件到 output 目录 */
  function handleUploadDoc() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = SUPPORTED_FILE_ACCEPT;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        await useOfficeStore.getState().uploadAndSelectFile(file);
        await fetchDocStatus();
      } catch (err) {
        handleClientError(err, {
          module: "views:office:OfficeDocPage",
          action: "upload",
        });
        setError(t("office.uploadFailed", "上传失败"));
      }
    };
    input.click();
  }

  async function fetchDocStatus() {
    try {
      const res = await officeService.getDocStatus();
      if (res.ok === false) {
        setError(t("office.docStatusError", "获取文档状态失败"));
        return;
      }
      const data = res.data?.data ?? {};
      setDocModuleStatus(
        typeof data?.status === "string"
          ? data.status
          : data?.officeCliInfo?.installed
            ? "full"
            : "degraded",
      );
      setDocStatus(
        data?.officeCliInfo?.installed ? "active" : "degraded",
        data?.templates ?? [],
        data?.documents ?? [],
      );
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeDocPage",
        action: "fetchDocStatus",
      });
      setError(t("office.docStatusError", "后端不可用，请检查服务是否启动"));
    }
  }

  async function handleCreateViaAI(template?: TemplateDef) {
    if (!creationReady) {
      setCreateModalType("docx");
      setShowCreateModal(true);
      return;
    }
    setCreatingTemplate(template?.id ?? null);
    setSendingToChat(true);
    try {
      const prompt = template ? template.prompt : "请帮我创建一份文档（.docx）";
      await useChatStore.getState().sendMessage(prompt);
      navigate("/chat");
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeDocPage",
        action: "createViaAI",
      });
      setError(t("office.docCreateError", "创建失败，请稍后在聊天界面中重试"));
    } finally {
      setSendingToChat(false);
      setCreatingTemplate(null);
    }
  }

  async function handleCreateExcel() {
    if (!creationReady) {
      setCreateModalType("xlsx");
      setShowCreateModal(true);
      return;
    }
    setSendingToChat(true);
    try {
      await useChatStore
        .getState()
        .sendMessage(
          "请帮我创建一份 Excel 电子表格（.xlsx），包含合适的列标题和示例数据",
        );
      navigate("/chat");
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeDocPage",
        action: "createExcel",
      });
      setError(t("office.docCreateError"));
    } finally {
      setSendingToChat(false);
    }
  }

  async function handleCreatePptx() {
    if (!creationReady) {
      setCreateModalType("pptx");
      setShowCreateModal(true);
      return;
    }
    setSendingToChat(true);
    try {
      await useChatStore
        .getState()
        .sendMessage(
          "请帮我创建一份演示文稿（.pptx），包含标题页、内容页和图表",
        );
      navigate("/chat");
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficeDocPage",
        action: "createPptx",
      });
      setError(t("office.docCreateError"));
    } finally {
      setSendingToChat(false);
    }
  }

  /** 点击创建文档按钮（含状态检测） */
  function handleCreateDoc() {
    if (!creationReady) {
      setCreateModalType("docx");
      setShowCreateModal(true);
      return;
    }
    handleCreateViaAI();
  }

  const isFiltering = docSearch.trim() !== "" || typeFilter !== "all";
  const filteredDocs = fileList.filter((d) => {
    if (!matchesOfficeFileFilter(d.name, typeFilter)) return false;
    const keyword = docSearch.trim().toLowerCase();
    return !keyword || d.name.toLowerCase().includes(keyword);
  });

  function formatDate(mtime: number): string {
    const d = new Date(mtime);
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  }

  return (
    // P2（2026-10-29）：根节点缺 `w-full`，在 `flex-1 flex`（行向）父容器里按内容收缩成 711px，
    // 右侧留下约 489px 空白（真机 1280 宽：父 1200 / 本节点 711）。补 `w-full` 后
    // 内层 `max-w-4xl mx-auto` 才能正常居中。
    <div className="h-full w-full overflow-y-auto bg-white dark:bg-gray-950">
      <div className="max-w-4xl mx-auto p-6">
        <Link
          to="/office"
          className="inline-flex items-center text-sm text-gray-500 dark:text-gray-400 hover:text-blue-600 dark:hover:text-blue-400 mb-4 transition-colors"
        >
          <svg
            className="w-4 h-4 mr-1"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            viewBox="0 0 24 24"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
          {t("office.backToHome", "返回办公")}
        </Link>

        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-lg flex items-center justify-center">
            <DocIcon className="text-blue-600 dark:text-blue-400" size={20} />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-white">
              {t("office.doc", "文档")}
            </h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {loading
                ? "..."
                : docStatus === "active"
                  ? t("office.connected", "OfficeCLI 已连接")
                  : creationReady
                    ? t(
                        "office.docDegradedTitle",
                        "OfficeCLI 未安装（降级模式）",
                      )
                    : t(
                        "office.notInstalled",
                        "OfficeCLI 未安装 — 文档创建不可用",
                      )}
            </p>
          </div>
        </div>

        {error && (
          <div className="mb-4 p-3 bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-700 dark:text-red-300">
            {error}
            <button onClick={() => setError(null)} className="ml-2 underline">
              {t("office.close", "关闭")}
            </button>
          </div>
        )}

        {!loading && docStatus !== "active" && (
          <div className="border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950 rounded-xl p-5 mb-6">
            <div className="flex items-start gap-3">
              <span className="text-xl mt-0.5 shrink-0">⚠️</span>
              <div className="flex-1">
                <h3 className="text-sm font-semibold text-amber-800 dark:text-amber-200 mb-2">
                  {creationReady
                    ? t(
                        "office.docDegradedTitle",
                        "OfficeCLI 未安装（降级模式）",
                      )
                    : t("office.docModuleNotReadyTitle", "文档模块未就绪")}
                </h3>
                <p className="text-xs text-amber-700 dark:text-amber-300 mb-3">
                  {creationReady
                    ? t(
                        "office.docDegradedHint",
                        "仍可使用内置原生生成器创建文档；高级版式、编辑与渲染需安装 OfficeCLI。",
                      )
                    : t("office.docModuleNotReadyHint", "请稍后重试")}
                </p>
                <button
                  onClick={() => {
                    setLoading(true);
                    fetchDocStatus();
                  }}
                  className="px-3 py-1.5 text-xs bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition-colors"
                >
                  {t("office.retryDetect", "重新检测")}
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="mb-6">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-3">
            {t("office.quickActions", "快速创建")}
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <button
              onClick={handleCreateDoc}
              disabled={sendingToChat}
              className="border border-gray-200 dark:border-gray-700 rounded-xl p-4 text-left hover:border-blue-400 dark:hover:border-blue-500 hover:shadow-md hover:scale-[1.02] active:scale-[0.98] transition-all duration-200 ease-in-out disabled:opacity-50"
            >
              <div className="text-lg mb-1">📄 .docx</div>
              <div className="text-sm font-medium text-gray-900 dark:text-white">
                {t("office.createDoc", "创建文档")}
              </div>
              <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {t("office.docCreateDocx", "Word 文档，AI 自动排版")}
              </div>
            </button>
            <button
              onClick={handleCreateExcel}
              disabled={sendingToChat}
              className="border border-gray-200 dark:border-gray-700 rounded-xl p-4 text-left hover:border-blue-400 dark:hover:border-blue-500 hover:shadow-md hover:scale-[1.02] active:scale-[0.98] transition-all duration-200 ease-in-out disabled:opacity-50"
            >
              <div className="text-lg mb-1">📊 .xlsx</div>
              <div className="text-sm font-medium text-gray-900 dark:text-white">
                {t("office.createSheet", "创建表格")}
              </div>
              <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {t("office.docCreateXlsx", "Excel 电子表格，含表头和数据")}
              </div>
            </button>
            <button
              onClick={handleCreatePptx}
              disabled={sendingToChat}
              className="border border-gray-200 dark:border-gray-700 rounded-xl p-4 text-left hover:border-blue-400 dark:hover:border-blue-500 hover:shadow-md hover:scale-[1.02] active:scale-[0.98] transition-all duration-200 ease-in-out disabled:opacity-50"
            >
              <div className="text-lg mb-1">📽️ .pptx</div>
              <div className="text-sm font-medium text-gray-900 dark:text-white">
                {t("office.createSlide", "创建演示")}
              </div>
              <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {t("office.docCreatePptx", "PowerPoint 演示，含标题和图表")}
              </div>
            </button>
          </div>
          {sendingToChat && (
            <div className="mt-2 text-xs text-blue-600 dark:text-blue-400 animate-pulse">
              {t("office.docCreating", "正在跳转到 AI 聊天界面...")}
            </div>
          )}
        </div>

        <div className="mb-6">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-3">
            {t("office.docCreateFromTemplate", "从模板创建")}
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {TEMPLATES.map((tmpl) => (
              <button
                key={tmpl.id}
                onClick={() => handleCreateViaAI(tmpl)}
                disabled={sendingToChat}
                className="border border-gray-200 dark:border-gray-700 rounded-xl p-4 text-left hover:border-blue-400 dark:hover:border-blue-500 hover:bg-blue-50 dark:hover:bg-blue-950 transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <div className="flex items-center gap-2 mb-2">
                  <span className="text-xl">{tmpl.icon}</span>
                  <span className="text-sm font-semibold text-gray-900 dark:text-white">
                    {tmpl.nameKey ? t(tmpl.nameKey) : tmpl.name}
                  </span>
                </div>
                <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
                  {t(tmpl.scenarioKey)}
                </p>
                <p className="text-xs text-gray-400 dark:text-gray-500">
                  {t("office.docTemplateInputs", "输入")}: {t(tmpl.inputsKey)}
                </p>
                {creatingTemplate === tmpl.id && (
                  <div className="mt-2 text-xs text-blue-600 dark:text-blue-400 animate-pulse">
                    {t("office.docCreating", "正在跳转到 AI 聊天界面...")}
                  </div>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* 2026-12-20：远程文档模板市场入口（浏览 / 安装 / 更新 / 卸载） */}
        <RemoteTemplatePanel
          onChanged={() => {
            void fetchDocStatus();
          }}
        />

        <div
          className={`mb-6 rounded-xl transition-colors ${
            dragOver
              ? "bg-blue-50/60 dark:bg-blue-950/30 ring-2 ring-blue-400"
              : ""
          }`}
          onDrop={handleDocDrop}
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragOver) setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragOver(false);
            }
          }}
        >
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">
              {t("office.docList", "最近文档")} ({filteredDocs.length}
              {isFiltering ? ` / ${fileList.length}` : ""})
            </h2>
            <div className="flex items-center gap-3">
              <button
                onClick={handleUploadDoc}
                className="text-xs text-blue-600 dark:text-blue-400 hover:underline"
              >
                {t("office.uploadFile", "上传文件")}
              </button>
              <button
                onClick={() => fetchDocStatus()}
                className="text-xs text-blue-600 dark:text-blue-400 hover:underline"
              >
                {t("office.docRefresh", "刷新")}
              </button>
            </div>
          </div>
          <input
            type="text"
            value={docSearch}
            onChange={(e) => setDocSearch(e.target.value)}
            placeholder={t("office.searchFiles", "搜索文件...")}
            aria-label={t("office.searchFiles", "搜索文件")}
            className="w-full mb-3 px-3 py-1.5 text-sm border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-blue-400"
          />
          <div className="flex gap-1 flex-wrap mb-3">
            {OFFICE_FILE_FILTERS.map((ft) => (
              <button
                key={ft.key}
                onClick={() => setTypeFilter(ft.key)}
                className={`px-2 py-0.5 text-xs rounded-full transition-colors ${
                  typeFilter === ft.key
                    ? "bg-blue-600 text-white"
                    : "bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
                }`}
                aria-pressed={typeFilter === ft.key}
              >
                {t(ft.labelKey, ft.defaultLabel)}
              </button>
            ))}
          </div>
          {fileList.length > 0 ? (
            filteredDocs.length > 0 ? (
              <div className="border border-gray-200 dark:border-gray-700 rounded-xl divide-y divide-gray-100 dark:divide-gray-800">
                {filteredDocs.map(
                  (
                    doc: { name: string; size: number; mtime: number },
                    i: number,
                  ) => (
                    <div
                      key={i}
                      onClick={() => {
                        if (!renamingName) handlePreviewDoc(doc.name);
                      }}
                      className="flex items-center justify-between p-3 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-900 transition-colors"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <FileTypeIcon type={inferFileType(doc.name)} />
                        <div className="min-w-0">
                          {renamingName === doc.name ? (
                            <input
                              autoFocus
                              value={renameValue}
                              onChange={(e) => setRenameValue(e.target.value)}
                              onClick={(e) => e.stopPropagation()}
                              onBlur={() => void handleRenameDoc(doc.name)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter")
                                  void handleRenameDoc(doc.name);
                                if (e.key === "Escape") {
                                  setRenamingName(null);
                                  setRenameValue("");
                                }
                              }}
                              className="w-full text-sm px-1 py-0.5 border border-blue-400 rounded bg-white dark:bg-gray-800 text-gray-900 dark:text-white"
                            />
                          ) : (
                            <div className="text-sm font-medium text-gray-900 dark:text-white truncate">
                              {doc.name}
                            </div>
                          )}
                          <div className="text-xs text-gray-500 dark:text-gray-400">
                            {formatFileSize(doc.size)} · {formatDate(doc.mtime)}
                          </div>
                        </div>
                      </div>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDownloadDoc(doc.name);
                        }}
                        className="text-xs text-blue-600 dark:text-blue-400 hover:underline shrink-0 ml-2"
                      >
                        {t("office.download", "下载")}
                      </button>
                      <OfficeExportMenu
                        fileName={doc.name}
                        variant="link"
                        onError={(msg) => setError(msg)}
                      />
                      {["docx", "xlsx", "pptx"].includes(
                        (doc.name.split(".").pop() ?? "").toLowerCase(),
                      ) && (
                        <button
                          data-testid={`doc-undo-${doc.name}`}
                          disabled={undoingName === doc.name}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleUndoDoc(
                              doc.name,
                              (doc as { path?: string }).path,
                            );
                          }}
                          title={t("office.undoLastEdit", "撤销上次编辑")}
                          className="text-xs text-purple-600 dark:text-purple-400 hover:underline shrink-0 ml-2 disabled:opacity-40"
                        >
                          {t("office.undo", "撤销")}
                        </button>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePreviewDoc(doc.name);
                        }}
                        className="text-xs text-green-600 dark:text-green-400 hover:underline shrink-0 ml-2"
                      >
                        {t("office.preview", "预览")}
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setRenamingName(doc.name);
                          setRenameValue(doc.name);
                        }}
                        className="text-xs text-amber-600 dark:text-amber-400 hover:underline shrink-0 ml-2"
                      >
                        {t("office.rename", "重命名")}
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteDoc(doc.name);
                        }}
                        className="text-xs text-red-600 dark:text-red-400 hover:underline shrink-0 ml-2"
                      >
                        {t("office.delete", "删除")}
                      </button>
                    </div>
                  ),
                )}
              </div>
            ) : (
              <div className="border border-dashed border-gray-300 dark:border-gray-700 rounded-xl p-8 text-center text-sm text-gray-400">
                {t("office.noSearchResults", "无匹配文件")}
              </div>
            )
          ) : (
            <div className="border border-dashed border-gray-300 dark:border-gray-700 rounded-xl p-8 text-center text-sm text-gray-400">
              {creationReady
                ? t("office.docNoDocActive", "暂无已生成文档")
                : t("office.docNoDocInactive", "安装 OfficeCLI 后即可创建文档")}
            </div>
          )}
        </div>

        {docTemplates.length > 0 && (
          <div className="mb-6 p-4 bg-gray-50 dark:bg-gray-900 rounded-xl">
            <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 mb-2">
              {t("office.docTemplatesBackend", "后端注册模板")}:{" "}
              {docTemplates.length} {t("office.templatesUnit", "个")}
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {docTemplates.map((name) => (
                <span
                  key={name}
                  className="px-2 py-0.5 text-xs bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-400 rounded-full border border-gray-200 dark:border-gray-700"
                >
                  {name}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      {showCreateModal && (
        <CreateDocModal
          defaultType={createModalType}
          onClose={() => setShowCreateModal(false)}
        />
      )}
    </div>
  );
}
