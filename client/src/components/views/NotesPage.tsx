/**
 * NotesPage — 笔记页面（连接 Notebook）
 *
 * 笔记直接读写 NotebookManager 管理的 .ipynb 文件（/v1/notebooks）。
 * 不含代码单元的 notebook 可在此编辑 Markdown 内容；含代码单元的 notebook
 * 以只读方式展示，避免笔记编辑器误删代码单元。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  notebookService,
  type NotebookDetail,
  type NotebookSummary,
} from "../../services/notebookService";
import { handleClientError } from "@/utils/handleError";
import { toastInfo } from "../../stores/toastStore";

export default function NotesPage() {
  const { t } = useTranslation();
  const [notes, setNotes] = useState<NotebookSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingNew, setEditingNew] = useState(false);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [editable, setEditable] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const startNewNote = useCallback(() => {
    requestSeq.current += 1;
    setSelectedId(null);
    setEditingNew(true);
    setTitle("");
    setContent("");
    setEditable(true);
    setError(null);
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++requestSeq.current;
    setError(null);
    try {
      const detail: NotebookDetail = await notebookService.getNote(id);
      if (seq !== requestSeq.current) return;
      setSelectedId(detail.id);
      setEditingNew(false);
      setTitle(detail.title);
      setContent(detail.content);
      setEditable(detail.editable);
    } catch (e) {
      if (seq !== requestSeq.current) return;
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "loadDetail",
      });
    }
  }, []);

  const refreshList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await notebookService.listNotes();
      setNotes(list);
      return list;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "list",
      });
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const list = await refreshList();
      if (cancelled) return;
      if (list.length > 0) {
        void loadDetail(list[0].id);
      } else {
        startNewNote();
      }
    })();
    return () => {
      cancelled = true;
      requestSeq.current += 1;
    };
  }, [refreshList, loadDetail, startNewNote]);

  const handleSave = async () => {
    if (saving || !editable) return;
    const trimmedTitle = title.trim();
    const trimmedContent = content;
    if (!trimmedTitle && trimmedContent.trim().length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const saved =
        editingNew || !selectedId
          ? await notebookService.createNote({
              title: trimmedTitle,
              content: trimmedContent,
            })
          : await notebookService.updateNote(selectedId, {
              title: trimmedTitle,
              content: trimmedContent,
            });
      setSelectedId(saved.id);
      setEditingNew(false);
      setTitle(saved.title);
      setContent(saved.content);
      setEditable(saved.editable);
      toastInfo(t("notebookNotes.saved"));
      await refreshList();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "save",
      });
    } finally {
      setSaving(false);
    }
  };

  const activeNote = notes.find((n) => n.id === selectedId);

  return (
    <div
      className="flex h-full flex-col overflow-hidden bg-gray-50 dark:bg-gray-900"
      data-testid="notes-page"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 bg-white px-6 py-4 dark:border-gray-700 dark:bg-gray-800">
        <div>
          <h1 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            {t("notebookNotes.title")}
          </h1>
          <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">
            {t("notebookNotes.subtitle")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="hidden text-[11px] text-gray-400 dark:text-gray-500 sm:inline">
            {t("notebookNotes.connected")}
          </span>
          <button
            onClick={() => void refreshList()}
            disabled={loading}
            className="rounded-md px-2.5 py-1.5 text-xs text-gray-500 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-700"
          >
            {t("notebookNotes.refresh")}
          </button>
          <button
            onClick={startNewNote}
            className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700"
            data-testid="notebook-notes-new"
          >
            + {t("notebookNotes.newNote")}
          </button>
        </div>
      </div>

      <div className="flex flex-1 flex-col gap-4 overflow-hidden p-4 md:flex-row">
        <aside className="flex max-h-[38vh] w-full shrink-0 flex-col overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 md:max-h-none md:w-72">
          <div className="border-b border-gray-200 px-3 py-2 text-xs font-medium text-gray-500 dark:border-gray-700 dark:text-gray-400">
            {t("notebookNotes.listTitle")}
          </div>
          <div className="flex-1 space-y-1 overflow-y-auto p-2">
            {loading && notes.length === 0 ? (
              <div className="px-2 py-3 text-xs text-gray-400">
                {t("notebookNotes.loading")}
              </div>
            ) : notes.length === 0 ? (
              <div className="px-2 py-3 text-xs text-gray-400">
                {t("notebookNotes.empty")}
              </div>
            ) : (
              notes.map((note) => (
                <button
                  key={note.id}
                  onClick={() => void loadDetail(note.id)}
                  className={`w-full rounded-md px-2.5 py-2 text-left transition-colors ${
                    selectedId === note.id
                      ? "bg-blue-50 text-blue-900 dark:bg-blue-900/30 dark:text-blue-100"
                      : "hover:bg-gray-100 dark:hover:bg-gray-700"
                  }`}
                  data-testid={`notebook-note-${note.id}`}
                >
                  <div className="flex items-center gap-2">
                    <span className="truncate text-xs font-medium text-gray-800 dark:text-gray-100">
                      {note.title}
                    </span>
                    <span className="shrink-0 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-600 dark:bg-indigo-900/40 dark:text-indigo-300">
                      {note.isNote
                        ? t("notebookNotes.noteBadge")
                        : t("notebookNotes.notebookBadge")}
                    </span>
                    {!note.editable && (
                      <span className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400">
                        {t("notebookNotes.readOnlyShort")}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-gray-400 dark:text-gray-500">
                    {note.preview || t("notebookNotes.previewEmpty")}
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>

        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
          <div className="flex items-center gap-2 border-b border-gray-200 px-4 py-2 dark:border-gray-700">
            <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
              {t("notebookNotes.editorTitle")}
            </span>
            <span className="ml-auto truncate text-[11px] text-gray-400 dark:text-gray-500">
              {activeNote?.path ?? t("notebookNotes.localNotebook")}
            </span>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
            {error && (
              <div className="rounded bg-red-50 px-2 py-1.5 text-xs text-red-600 dark:bg-red-900/30 dark:text-red-300">
                {error}
              </div>
            )}
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={!editable || saving}
              placeholder={t("notebookNotes.titlePlaceholder")}
              className="rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-blue-400 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
            />
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              disabled={!editable || saving}
              placeholder={t("notebookNotes.contentPlaceholder")}
              data-testid="notebook-notes-content"
              className="min-h-[220px] flex-1 resize-none rounded-md border border-gray-200 bg-white px-3 py-2 text-sm leading-6 text-gray-800 outline-none focus:border-blue-400 disabled:cursor-not-allowed disabled:opacity-70 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
            />
            {!editable && (
              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                {t("notebookNotes.readOnly")}
              </p>
            )}
          </div>
          <div className="flex items-center justify-end border-t border-gray-200 px-4 py-3 dark:border-gray-700">
            <button
              onClick={() => void handleSave()}
              disabled={
                saving ||
                !editable ||
                (!title.trim() && content.trim().length === 0)
              }
              data-testid="notebook-notes-save"
              className="rounded-lg bg-blue-600 px-4 py-1.5 text-sm text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? t("notebookNotes.saving") : t("notebookNotes.save")}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
