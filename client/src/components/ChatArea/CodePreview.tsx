/**
 * CodePreview — 代码 / 文本预览（CodeMirror 6 只读编辑器，对标 dsh source-preview）
 *
 * - 只读 CodeMirror 编辑器：行号、语法高亮（语言包按文件路径懒加载）、自动换行开关；
 * - 文件内搜索（Ctrl/Cmd+F 或工具栏按钮），全选匹配带上限防卡死；
 * - 复制全文及成功 / 失败反馈；
 * - 分页加载时增量追加文档内容（保留搜索与滚动），滚动到底触发 onReachBottom。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Compartment,
  EditorSelection,
  EditorState,
  type StateEffect,
} from "@codemirror/state";
import { standardKeymap } from "@codemirror/commands";
import {
  drawSelection,
  EditorView,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  HighlightStyle,
  LanguageDescription,
  syntaxHighlighting,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import {
  getSearchQuery,
  openSearchPanel,
  search,
  searchKeymap,
  searchPanelOpen,
  setSearchQuery,
} from "@codemirror/search";
import { tags } from "@lezer/highlight";
import { handleClientError } from "../../utils/handleError";
import { SCROLL_BOTTOM_THRESHOLD_PX } from "../../hooks/usePreviewPaging";

/** 全选匹配数量上限（超过后仅选择前 N 项，避免选区装饰卡死编辑器） */
export const CODE_SELECTED_MATCH_LIMIT = 100_000;

const LANGUAGE_NAME_HINTS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TSX",
  typescript: "TypeScript",
  js: "JavaScript",
  jsx: "JSX",
  javascript: "JavaScript",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  python: "Python",
  py: "Python",
  rust: "Rust",
  go: "Go",
  java: "Java",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  css: "CSS",
  scss: "SCSS",
  less: "LESS",
  html: "HTML",
  xml: "XML",
  sql: "SQL",
  markdown: "Markdown",
  md: "Markdown",
  bash: "Shell",
  shell: "Shell",
  sh: "Shell",
  powershell: "PowerShell",
  php: "PHP",
  ruby: "Ruby",
  swift: "Swift",
  kotlin: "Kotlin",
  scala: "Scala",
  lua: "Lua",
  perl: "Perl",
  r: "R",
  dockerfile: "Dockerfile",
  graphql: "GraphQL",
  vue: "Vue",
};

const previewHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: "#c084fc" },
  { tag: [tags.string, tags.special(tags.string)], color: "#86efac" },
  { tag: tags.comment, color: "#6b7280", fontStyle: "italic" },
  { tag: [tags.number, tags.bool, tags.null], color: "#fdba74" },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "#93c5fd",
  },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "#fde68a" },
  { tag: [tags.propertyName, tags.attributeName], color: "#7dd3fc" },
  { tag: tags.operator, color: "#f87171" },
  { tag: tags.tagName, color: "#f472b6" },
]);

const previewTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#111827",
      color: "#f3f4f6",
      fontSize: "13px",
      height: "100%",
    },
    ".cm-scroller": {
      fontFamily:
        "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      lineHeight: "1.6",
      overflow: "auto",
    },
    ".cm-content": { padding: "12px 0" },
    ".cm-gutters": {
      backgroundColor: "#111827",
      color: "#6b7280",
      border: "none",
    },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 16px" },
    ".cm-panels": { backgroundColor: "#1f2937", color: "#e5e7eb" },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid #374151" },
    ".cm-textfield": {
      backgroundColor: "#111827",
      color: "#f3f4f6",
      border: "1px solid #4b5563",
    },
    ".cm-button": {
      backgroundColor: "#374151",
      color: "#e5e7eb",
      backgroundImage: "none",
      border: "1px solid #4b5563",
    },
    ".cm-searchMatch": { backgroundColor: "rgba(250, 204, 21, 0.3)" },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "rgba(59, 130, 246, 0.6)",
    },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
      backgroundColor: "rgba(59, 130, 246, 0.35)",
    },
  },
  { dark: true },
);

function findPreviewLanguage(
  filePath: string | undefined,
  language: string | undefined,
): LanguageDescription | null {
  if (filePath) {
    const byFile = LanguageDescription.matchFilename(languages, filePath);
    if (byFile) return byFile;
  }
  if (!language) return null;
  const lower = language.toLowerCase();
  const name = LANGUAGE_NAME_HINTS[lower] ?? language;
  return (
    LanguageDescription.matchLanguageName(languages, name, false) ??
    LanguageDescription.matchLanguageName(languages, name.toLowerCase(), true)
  );
}

interface CodePreviewProps {
  code: string;
  /** 文件路径（用于按扩展名匹配语言包） */
  filePath?: string;
  language?: string;
  /** 内容因分页只加载了部分 */
  partial?: boolean;
  /** CodeMirror 滚动容器 testid（供分页测试/滚动定位） */
  scrollTestId?: string;
  /** 滚动到接近底部时触发（分页加载下一页） */
  onReachBottom?: () => void;
}

export default function CodePreview({
  code,
  filePath,
  language,
  partial = false,
  scrollTestId,
  onReachBottom,
}: CodePreviewProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const textRef = useRef(code);
  const wrapRef = useRef(false);
  const wrapCompartmentRef = useRef(new Compartment());
  const languageCompartmentRef = useRef(new Compartment());
  const onReachBottomRef = useRef(onReachBottom);
  onReachBottomRef.current = onReachBottom;
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [selectionLimited, setSelectionLimited] = useState(false);
  const [highlightFailed, setHighlightFailed] = useState(false);
  const copyFeedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const phrases = useMemo(
    () => ({
      Find: t("office.cmFind", "查找"),
      next: t("office.cmNext", "下一个"),
      previous: t("office.cmPrevious", "上一个"),
      all: t("office.cmAll", "全选匹配"),
      "match case": t("office.cmMatchCase", "区分大小写"),
      regexp: t("office.cmRegexp", "正则表达式"),
      "by word": t("office.cmByWord", "全词匹配"),
      close: t("office.cmClose", "关闭"),
      "current match": t("office.cmCurrentMatch", "当前匹配"),
      "on line": t("office.cmOnLine", "行"),
    }),
    [t],
  );

  useEffect(
    () => () => {
      if (copyFeedbackTimer.current) clearTimeout(copyFeedbackTimer.current);
    },
    [],
  );

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    let destroyed = false;
    const contentLabel = t("office.codeEditorAria", "代码预览");
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: code,
        extensions: [
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorState.allowMultipleSelections.of(true),
          lineNumbers(),
          drawSelection(),
          EditorView.updateListener.of((update) => {
            if (
              update.docChanged ||
              searchPanelOpen(update.startState) !==
                searchPanelOpen(update.state) ||
              update.transactions.some(
                (tr) =>
                  tr.effects.some((effect) => effect.is(setSearchQuery)) ||
                  (tr.selection !== undefined &&
                    !tr.isUserEvent("select.search.matches")),
              )
            ) {
              setSelectionLimited(false);
            }
          }),
          syntaxHighlighting(previewHighlightStyle),
          previewTheme,
          search({ top: true }),
          keymap.of([
            ...searchKeymap.filter((binding) => binding.scope !== undefined),
            ...standardKeymap,
          ]),
          wrapCompartmentRef.current.of(
            wrapRef.current ? EditorView.lineWrapping : [],
          ),
          EditorState.phrases.of(phrases),
          EditorView.contentAttributes.of({
            tabindex: "0",
            role: "textbox",
            "aria-readonly": "true",
            "aria-label": contentLabel,
          }),
          languageCompartmentRef.current.of([]),
        ],
      }),
    });
    viewRef.current = view;
    textRef.current = code;
    if (scrollTestId) view.scrollDOM.setAttribute("data-testid", scrollTestId);

    const handleScroll = () => {
      const el = view.scrollDOM;
      if (el.scrollHeight - el.clientHeight <= 0) return;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - SCROLL_BOTTOM_THRESHOLD_PX) {
        onReachBottomRef.current?.();
      }
    };
    view.scrollDOM.addEventListener("scroll", handleScroll, { passive: true });

    /** 面板默认全选仅 1000 条；预览按更高上限选择全部匹配并提示截断 */
    const selectAllMatches = (event: MouseEvent) => {
      if (
        !(event.target instanceof Element) ||
        event.target.closest('.cm-search button[name="select"]') === null
      ) {
        return;
      }
      event.stopPropagation();
      const query = getSearchQuery(view.state);
      if (!query.valid) {
        setSelectionLimited(false);
        return;
      }
      const ranges: { from: number; to: number }[] = [];
      let limited = false;
      for (
        let cursor = query.getCursor(view.state), next = cursor.next();
        next.done !== true;
        next = cursor.next()
      ) {
        if (next.value.to === next.value.from) continue;
        if (ranges.length === CODE_SELECTED_MATCH_LIMIT) {
          limited = true;
          break;
        }
        ranges.push({ from: next.value.from, to: next.value.to });
      }
      setSelectionLimited(limited);
      if (ranges.length === 0) return;
      view.dispatch({
        selection: EditorSelection.create(
          ranges.map((range) => EditorSelection.range(range.from, range.to)),
        ),
        userEvent: "select.search.matches",
      });
    };
    view.dom.addEventListener("click", selectAllMatches, true);

    const target = findPreviewLanguage(filePath, language);
    if (target) {
      void target.load().then(
        (support) => {
          if (!destroyed) {
            view.dispatch({
              effects: languageCompartmentRef.current.reconfigure(support),
            });
          }
        },
        () => {
          // 语法包加载失败时保持纯文本（编辑与搜索仍可用），并如实提示
          if (!destroyed) setHighlightFailed(true);
        },
      );
    }

    return () => {
      destroyed = true;
      view.scrollDOM.removeEventListener("scroll", handleScroll);
      view.dom.removeEventListener("click", selectAllMatches, true);
      if (viewRef.current === view) viewRef.current = null;
      view.destroy();
    };
    // 仅在挂载时创建编辑器；组件按文件路径 key 重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 增量追加（分页加载）或随 props 更新文档与换行配置 */
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const effects: StateEffect<unknown>[] = [];
    if (wrap !== wrapRef.current) {
      effects.push(
        wrapCompartmentRef.current.reconfigure(
          wrap ? EditorView.lineWrapping : [],
        ),
      );
      wrapRef.current = wrap;
    }
    if (code !== textRef.current) {
      const previous = textRef.current;
      const appended = previous.length > 0 && code.startsWith(previous);
      view.dispatch({
        changes: appended
          ? { from: view.state.doc.length, insert: code.slice(previous.length) }
          : { from: 0, to: view.state.doc.length, insert: code },
        effects,
      });
      textRef.current = code;
    } else if (effects.length > 0) {
      view.dispatch({ effects });
    }
  }, [code, wrap]);

  const showCopyFeedback = (ok: boolean) => {
    setCopied(ok);
    setCopyFailed(!ok);
    if (copyFeedbackTimer.current) clearTimeout(copyFeedbackTimer.current);
    copyFeedbackTimer.current = setTimeout(() => {
      setCopied(false);
      setCopyFailed(false);
      copyFeedbackTimer.current = null;
    }, 2000);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      showCopyFeedback(true);
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:CodePreview",
        action: "copyToClipboard",
      });
      showCopyFeedback(false);
    }
  };

  const openSearch = useCallback(() => {
    const view = viewRef.current;
    if (view) openSearchPanel(view);
  }, []);

  const copyLabel = copyFailed
    ? t("chat.toastCopyFailed", "复制失败")
    : copied
      ? t("chat.copiedCode", "已复制代码")
      : t("chat.copyCode", "复制代码");
  const searchLabel = t("office.codeSearch", "搜索");
  const wrapLabel = t("chat.wrapCode", "自动换行");

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-gray-900"
      onKeyDown={(event) => {
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.code === "KeyF"
        ) {
          event.preventDefault();
          event.stopPropagation();
          openSearch();
        }
      }}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-gray-700 bg-gray-800 px-4 py-1.5 text-xs text-gray-400">
        <span className="truncate">{language || "text"}</span>
        <div className="flex items-center gap-3">
          {partial && (
            <span
              data-testid="code-preview-partial"
              title={t("office.codePreviewPartial", "仅显示已加载内容")}
              className="text-[10px] text-amber-300"
            >
              {t("office.codePreviewPartial", "仅显示已加载内容")}
            </span>
          )}
          <button
            type="button"
            data-testid="code-preview-search"
            onClick={openSearch}
            aria-label={searchLabel}
            aria-keyshortcuts="Control+F Meta+F"
            title={searchLabel}
            className="transition-colors hover:text-gray-200"
          >
            {searchLabel}
          </button>
          <button
            type="button"
            data-testid="code-preview-wrap"
            onClick={() => setWrap((value) => !value)}
            aria-label={wrapLabel}
            aria-pressed={wrap}
            className={`transition-colors hover:text-gray-200 ${
              wrap ? "text-blue-400" : ""
            }`}
          >
            {wrapLabel}
          </button>
          <button
            type="button"
            data-testid="code-preview-copy"
            onClick={() => void handleCopy()}
            aria-label={copyLabel}
            className="transition-colors hover:text-gray-200"
          >
            {copyFailed
              ? t("chat.toastCopyFailed", "复制失败")
              : copied
                ? t("chat.toastCopied", "已复制")
                : t("common.copy", "复制")}
          </button>
        </div>
      </div>
      {highlightFailed && (
        <p
          role="status"
          data-testid="code-preview-highlight-failed"
          className="shrink-0 border-b border-gray-700 bg-gray-800 px-4 py-1 text-[11px] text-amber-300"
        >
          {t(
            "office.codePreviewHighlightFailed",
            "语法高亮加载失败，已退回纯文本",
          )}
        </p>
      )}
      {selectionLimited && (
        <p
          role="status"
          data-testid="code-preview-selection-limited"
          className="shrink-0 border-b border-gray-700 bg-gray-800 px-4 py-1 text-[11px] text-amber-300"
        >
          {t(
            "office.codePreviewSelectionLimited",
            "匹配过多，已仅选择前 {{count}} 项",
            { count: CODE_SELECTED_MATCH_LIMIT },
          )}
        </p>
      )}
      <div ref={containerRef} className="min-h-0 flex-1" />
    </div>
  );
}
