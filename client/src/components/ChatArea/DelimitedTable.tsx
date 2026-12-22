/**
 * CSV / TSV 表格预览（对标 dsh 表格查看器基础能力）
 * - 首行同样作为数据展示（不假定表头）
 * - 列标（A/B/...）+ 行号 + 吸顶吸左
 * - 表格内搜索：命中计数、高亮、上/下一个与 Esc 清空
 * - 超过 500 行截断并提示
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  parseDelimitedTextWithIssues,
  type DelimitedDelimiter,
} from "../../utils/csvPreview";
import { handleClientError } from "../../utils/handleError";
import { usePreviewFindShortcut } from "../../hooks/usePreviewFindShortcut";
import { findMatchRanges, hasValidSearchPattern } from "./pdfSearch";
import SearchOptionToggles, {
  DEFAULT_SEARCH_MATCH_OPTIONS,
  type SearchMatchOptionsState,
} from "./SearchOptionToggles";

const MAX_PREVIEW_ROWS = 500;

/** 0-based 列号 → 表格列标（0=A, 25=Z, 26=AA） */
function delimitedColumnLabel(index: number): string {
  let n = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

export interface DelimitedTableProps {
  content: string;
  delimiter: DelimitedDelimiter;
}

export default function DelimitedTable({
  content,
  delimiter,
}: DelimitedTableProps) {
  const { t } = useTranslation();
  const parseResult = useMemo(
    () => parseDelimitedTextWithIssues(content, delimiter),
    [content, delimiter],
  );
  const rows = parseResult.rows;
  const parseIssue = parseResult.issue;
  const displayed = useMemo(() => rows.slice(0, MAX_PREVIEW_ROWS), [rows]);
  const columnCount = useMemo(
    () => displayed.reduce((max, row) => Math.max(max, row.length), 0),
    [displayed],
  );
  const columns = useMemo(
    () => Array.from({ length: columnCount }, (_, index) => index),
    [columnCount],
  );

  const [query, setQuery] = useState("");
  const [searchOptions, setSearchOptions] = useState<SearchMatchOptionsState>(
    DEFAULT_SEARCH_MATCH_OPTIONS,
  );
  const [activeMatch, setActiveMatch] = useState(0);
  const [selected, setSelected] = useState<{ r: number; c: number } | null>(
    null,
  );
  const [copyMessage, setCopyMessage] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => undefined, []);
  usePreviewFindShortcut(true, searchInputRef, openSearch);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const matches = useMemo(() => {
    const rawQuery = query.trim();
    if (!rawQuery) return [];
    const hits: Array<{ r: number; c: number }> = [];
    for (let r = 0; r < displayed.length; r += 1) {
      const row = displayed[r]!;
      for (let c = 0; c < columnCount; c += 1) {
        const cellValue = row[c] ?? "";
        if (findMatchRanges(cellValue, rawQuery, searchOptions).length > 0) {
          hits.push({ r, c });
        }
      }
    }
    return hits;
  }, [displayed, columnCount, query, searchOptions]);

  const searchRegexInvalid =
    query.trim() !== "" &&
    searchOptions.regex &&
    !hasValidSearchPattern(query, searchOptions);

  const activeIndex =
    matches.length === 0
      ? -1
      : ((activeMatch % matches.length) + matches.length) % matches.length;
  const activeKey =
    activeIndex >= 0 ? `${matches[activeIndex]!.r}:${matches[activeIndex]!.c}` : null;
  const matchKeys = useMemo(
    () => new Set(matches.map((hit) => `${hit.r}:${hit.c}`)),
    [matches],
  );

  useEffect(() => {
    if (activeIndex < 0) return;
    const hit = matches[activeIndex];
    if (!hit) return;
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-csv-cell="${hit.r}:${hit.c}"]`)
      ?.scrollIntoView?.({ block: "center", inline: "center" });
  }, [activeIndex, matches]);

  const copySelected = useCallback(async () => {
    if (!selected) return;
    const value = displayed[selected.r]?.[selected.c] ?? "";
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error(t("office.xlsxCopyFailed", "复制失败"));
      }
      await navigator.clipboard.writeText(value);
      setCopyMessage(t("office.xlsxCopied", "已复制"));
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:DelimitedTable",
        action: "copyCell",
      });
      setCopyMessage(t("office.xlsxCopyFailed", "复制失败"));
    }
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopyMessage(null), 1500);
  }, [selected, displayed, t]);

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "c"
      ) {
        event.preventDefault();
        void copySelected();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      let dr = 0;
      let dc = 0;
      if (event.key === "ArrowUp") dr = -1;
      else if (event.key === "ArrowDown") dr = 1;
      else if (event.key === "ArrowLeft") dc = -1;
      else if (event.key === "ArrowRight") dc = 1;
      else return;
      event.preventDefault();
      setSelected((prev) => {
        if (!prev) return prev;
        return {
          r: Math.max(0, Math.min(displayed.length - 1, prev.r + dr)),
          c: Math.max(0, Math.min(columnCount - 1, prev.c + dc)),
        };
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected, copySelected, displayed.length, columnCount]);

  useEffect(() => {
    if (!selected) return;
    scrollRef.current
      ?.querySelector<HTMLElement>(
        `[data-csv-cell="${selected.r}:${selected.c}"]`,
      )
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);

  if (parseIssue) {
    return (
      <div
        data-testid="csv-parse-error"
        role="alert"
        className="rounded border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300"
      >
        {t(
          "chat.delimitedParseFailed",
          "CSV 引号格式有误（第 {{line}} 行第 {{column}} 列），无法以表格预览",
          { line: parseIssue.line, column: parseIssue.column },
        )}
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <p className="text-sm text-gray-400">
        {t("office.docPreviewEmptyWorkbook", "空表格")}
      </p>
    );
  }

  const stepMatch = (delta: number) => {
    if (matches.length === 0) return;
    const base = activeIndex < 0 ? (delta > 0 ? -1 : 0) : activeIndex;
    setActiveMatch(base + delta);
  };

  const navButtonClass =
    "flex h-6 w-6 items-center justify-center rounded border border-gray-300 text-gray-600 hover:bg-gray-100 disabled:opacity-40 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700";

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
        <input
          ref={searchInputRef}
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveMatch(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              stepMatch(event.shiftKey ? -1 : 1);
            } else if (event.key === "Escape") {
              setQuery("");
              setActiveMatch(0);
            }
          }}
          placeholder={t("office.delimitedSearchPlaceholder", "在表格中搜索")}
          aria-label={t("office.delimitedSearchPlaceholder", "在表格中搜索")}
          data-testid="csv-search-input"
          className="h-6 w-44 rounded border border-gray-300 bg-white px-2 text-xs text-gray-700 outline-none focus:border-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
        />
        <SearchOptionToggles
          value={searchOptions}
          onChange={(next) => {
            setSearchOptions(next);
            setActiveMatch(0);
          }}
          testIdPrefix="csv-search"
        />
        {query.trim() && (
          <span
            data-testid="csv-search-count"
            className="min-w-[44px] text-center text-[11px] text-gray-500 dark:text-gray-400"
          >
            {searchRegexInvalid
              ? t("office.codeSearchInvalidRegex", "正则表达式无效")
              : matches.length > 0
                ? t("office.xlsxSearchPosition", "{{current}} / {{total}}", {
                    current: activeIndex + 1,
                    total: matches.length,
                  })
                : t("office.xlsxSearchNoResult", "无结果")}
          </span>
        )}
        <button
          type="button"
          onClick={() => stepMatch(-1)}
          disabled={matches.length === 0}
          aria-label={t("office.xlsxSearchPrev", "上一个匹配")}
          className={navButtonClass}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="h-3 w-3"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 15l7-7 7 7" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => stepMatch(1)}
          disabled={matches.length === 0}
          aria-label={t("office.xlsxSearchNext", "下一个匹配")}
          className={navButtonClass}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="h-3 w-3"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
          </svg>
        </button>
      </div>

      {selected && (
        <div className="mb-1.5 flex items-center gap-2 text-xs">
          <span
            data-testid="csv-selected-address"
            className="w-12 shrink-0 rounded bg-gray-100 px-1 text-center font-mono text-gray-600 dark:bg-gray-800 dark:text-gray-300"
          >
            {delimitedColumnLabel(selected.c)}
            {selected.r + 1}
          </span>
          <span
            data-testid="csv-selected-value"
            title={displayed[selected.r]?.[selected.c] ?? ""}
            className="min-w-0 flex-1 truncate rounded border border-gray-200 bg-white px-2 py-0.5 font-mono text-gray-700 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200"
          >
            {displayed[selected.r]?.[selected.c] || "—"}
          </span>
          <button
            type="button"
            onClick={() => void copySelected()}
            aria-label={t("office.xlsxCopy", "复制单元格")}
            title={t("office.xlsxCopy", "复制单元格")}
            className="shrink-0 rounded border border-gray-200 px-2 py-0.5 text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            {copyMessage ?? t("office.xlsxCopy", "复制单元格")}
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        className="max-h-[70vh] overflow-auto rounded border border-gray-200 office-preview-scroll dark:border-gray-700"
      >
        <table className="min-w-full border-collapse text-xs">
          <thead>
            <tr>
              <th className="sticky top-0 left-0 z-30 w-10 border border-gray-200 bg-gray-100 px-2 py-1.5 text-center font-normal text-gray-400 dark:border-gray-700 dark:bg-gray-800">
                #
              </th>
              {columns.map((c) => (
                <th
                  key={c}
                  className="sticky top-0 z-20 border border-gray-200 bg-gray-100 px-2 py-1.5 text-center font-medium text-gray-500 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400"
                >
                  {delimitedColumnLabel(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {displayed.map((row, r) => (
              <tr key={r}>
                <th className="sticky left-0 z-10 border border-gray-200 bg-gray-50 px-2 py-1.5 text-center font-normal text-gray-400 dark:border-gray-700 dark:bg-gray-900">
                  {r + 1}
                </th>
                {columns.map((c) => {
                  const key = `${r}:${c}`;
                  const isActive = key === activeKey;
                  const isMatch = matchKeys.has(key);
                  const isSelected =
                    selected?.r === r && selected?.c === c;
                  return (
                    <td
                      key={c}
                      data-csv-cell={key}
                      onClick={() => setSelected({ r, c })}
                      className={`cursor-cell border border-gray-200 px-2 py-1.5 align-top text-gray-700 dark:border-gray-700 dark:text-gray-300 whitespace-pre-wrap break-words ${
                        isActive
                          ? "bg-amber-300 text-gray-900"
                          : isMatch
                            ? "bg-amber-100 text-gray-900"
                            : "odd:bg-white even:bg-gray-50 dark:odd:bg-gray-900 dark:even:bg-gray-800/50"
                      } ${isSelected ? "ring-2 ring-inset ring-blue-500" : ""}`}
                    >
                      {row[c] ?? ""}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > MAX_PREVIEW_ROWS && (
        <p className="mt-2 text-xs text-gray-400 dark:text-gray-500">
          {t("chat.previewRowsLimited", "仅显示前 {{count}} 行", {
            count: MAX_PREVIEW_ROWS,
          })}
        </p>
      )}
    </div>
  );
}
