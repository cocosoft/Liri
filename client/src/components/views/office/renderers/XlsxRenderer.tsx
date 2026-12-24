/**
 * XlsxRenderer — .xlsx 表格预览渲染器（对标 dsh 表格预览能力）
 * - 工作表 tab 切换，只渲染当前 sheet
 * - 列标 / 行号 / 首行首列吸附、合并单元格、列宽行高、数值右对齐
 * - 单元格选中 + 方向键移动 + 只读公式栏 + 复制
 * - 大表截断提示；暗色以浅色表格 + 深色外框呈现（不再使用 invert 滤镜）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import type { OfficeViewAnchor } from "../../../../types/office";
import {
  buildXlsxSelectionExcerpt,
  contextRefFromFile,
  formatAnchorLabel,
  OFFICE_CONTEXT_MAX_REFS,
} from "../officeContext";
import { fillOfficeChatInput } from "../officeChatInput";
import { markStart } from "../../../../hooks/usePerformanceMarks";
import { handleClientError } from "../../../../utils/handleError";
import {
  buildXlsxRangeHtml,
  buildXlsxOutlineGroups,
  columnLabel,
  XLSX_FALLBACK_ROW_HEIGHT,
  computeSelectionStats,
  findXlsxMatches,
  findXlsxMatchesInOtherSheets,
  stepVisibleIndex,
  type XlsxCellData,
  type XlsxOutlineGroup,
  type XlsxSheetModel,
  type XlsxUnsupportedFeatures,
} from "./xlsxWorkbook";
import {
  parseXlsxForPreview,
  XLSX_MAX_BYTES,
  XLSX_MAX_CELLS,
  XLSX_PARSE_TIMEOUT_MS,
  XlsxParseError,
} from "./xlsxParseClient";
import {
  buildXlsxChartSvg,
  type XlsxFloatingAnchor,
  type XlsxSheetChart,
  type XlsxSheetImage,
  type XlsxSheetShape,
} from "./xlsxMedia";
import type {
  XlsxAutoFilterColumn,
  XlsxAutoFilterCondition,
} from "./xlsxAnnotations";
import {
  loadOfficeFileBytes,
  type OfficeRendererSource,
} from "./officeRendererSource";
import { usePreviewFindShortcut } from "../../../../hooks/usePreviewFindShortcut";
import { hasValidSearchPattern } from "../../../ChatArea/pdfSearch";
import SearchOptionToggles, {
  DEFAULT_SEARCH_MATCH_OPTIONS,
  type SearchMatchOptionsState,
} from "../../../ChatArea/SearchOptionToggles";

interface XlsxRendererProps {
  file: FileInfo;
  /** 自定义二进制来源（聊天文件面板按绝对路径读取）；提供后不读写办公预览缓存 */
  source?: OfficeRendererSource;
  /** 缩放百分比（100 = 原始表格大小；办公模块工具栏传入） */
  zoom?: number;
}

interface CellSelection {
  r: number;
  c: number;
}

interface CellRange {
  anchor: CellSelection;
  focus: CellSelection;
}

interface CellBounds {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

type ResolvedOverlay =
  | {
      kind: "image";
      key: string;
      left: number;
      top: number;
      width: number;
      height: number;
      image: XlsxSheetImage;
    }
  | {
      kind: "chart";
      key: string;
      left: number;
      top: number;
      width: number;
      height: number;
      chart: XlsxSheetChart;
    }
  | {
      kind: "shape";
      key: string;
      left: number;
      top: number;
      width: number;
      height: number;
      shape: XlsxSheetShape;
    };

function connectorArrowPoints(
  tipX: number,
  tipY: number,
  angle: number,
  size: number,
): string {
  const backX = tipX - Math.cos(angle) * size;
  const backY = tipY - Math.sin(angle) * size;
  const perpX = -Math.sin(angle) * size * 0.45;
  const perpY = Math.cos(angle) * size * 0.45;
  const round = (value: number) => Math.round(value * 100) / 100;
  return `${round(tipX)},${round(tipY)} ${round(backX + perpX)},${round(backY + perpY)} ${round(backX - perpX)},${round(backY - perpY)}`;
}

const SHAPE_CLIP_PATHS: Record<string, string> = {
  triangle: "polygon(50% 0, 100% 100%, 0 100%)",
  rtTriangle: "polygon(0 0, 100% 100%, 0 100%)",
  diamond: "polygon(50% 0, 100% 50%, 50% 100%, 0 50%)",
  parallelogram: "polygon(20% 0, 100% 0, 80% 100%, 0 100%)",
  trapezoid: "polygon(20% 0, 80% 0, 100% 100%, 0 100%)",
  hexagon: "polygon(20% 0, 80% 0, 100% 50%, 80% 100%, 20% 100%, 0 50%)",
  pentagon: "polygon(50% 0, 100% 38%, 82% 100%, 18% 100%, 0 38%)",
  octagon:
    "polygon(29% 0, 71% 0, 100% 29%, 100% 71%, 71% 100%, 29% 100%, 0 71%, 0 29%)",
  plus: "polygon(35% 0, 65% 0, 65% 35%, 100% 35%, 100% 65%, 65% 65%, 65% 100%, 35% 100%, 35% 65%, 0 65%, 0 35%, 35% 35%)",
};

function formatStatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 100) / 100);
}

/** 解析 A1 / A1:C3 / $A$1 等区域引用（0-based，无效返回 null） */
function parseXlsxRangeRef(
  ref: string,
): { r1: number; c1: number; r2: number; c2: number } | null {
  const match =
    /^\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?$/.exec(
      ref.trim(),
    );
  if (!match) return null;
  const decodeCol = (letters: string): number => {
    let col = 0;
    for (const ch of letters.toUpperCase()) {
      col = col * 26 + (ch.charCodeAt(0) - 64);
    }
    return col - 1;
  };
  const c1 = decodeCol(match[1]!);
  const r1 = Number(match[2]) - 1;
  const c2 = match[3] ? decodeCol(match[3]) : c1;
  const r2 = match[4] ? Number(match[4]) - 1 : r1;
  if (
    !Number.isInteger(r1) ||
    !Number.isInteger(r2) ||
    !Number.isInteger(c1) ||
    !Number.isInteger(c2) ||
    r1 < 0 ||
    r2 < 0 ||
    c1 < 0 ||
    c2 < 0
  ) {
    return null;
  }
  return {
    r1: Math.min(r1, r2),
    c1: Math.min(c1, c2),
    r2: Math.max(r1, r2),
    c2: Math.max(c1, c2),
  };
}

const AUTO_FILTER_OPERATORS: Record<string, string> = {
  equal: "=",
  notEqual: "≠",
  greaterThan: ">",
  greaterThanOrEqual: "≥",
  lessThan: "<",
  lessThanOrEqual: "≤",
};

function filterColumnHasCriteria(
  column: XlsxAutoFilterColumn | null | undefined,
): boolean {
  return Boolean(
    column &&
      ((column.values?.length ?? 0) > 0 || (column.conditions?.length ?? 0) > 0),
  );
}

function filterConditionLabel(condition: XlsxAutoFilterCondition): string {
  const operator = condition.operator
    ? (AUTO_FILTER_OPERATORS[condition.operator] ?? condition.operator)
    : "=";
  return `${operator} ${condition.value}`;
}

const PRINT_PAPER_LABELS: Record<number, string> = {
  1: "Letter",
  5: "Legal",
  8: "A3",
  9: "A4",
  11: "A5",
  12: "B4",
  13: "B5",
};

function paperSizeLabel(size: number): string {
  return PRINT_PAPER_LABELS[size] ?? `#${size}`;
}

function offsetForIndex(
  index: number,
  total: number,
  hidden: readonly boolean[] | undefined,
  sizes: readonly number[],
  fallback: number,
): number {
  let acc = 0;
  const end = Math.min(Math.max(0, index), total);
  for (let i = 0; i < end; i += 1) {
    if (!hidden?.[i]) acc += sizes[i] ?? fallback;
  }
  return acc;
}

/** 目标单元格不在当前虚拟窗口 DOM 中时，把滚动容器滚到对应行列位置 */
function scrollCellIntoView(
  container: HTMLElement | null,
  sheet: XlsxSheetModel,
  r: number,
  c: number,
): void {
  const node = container?.querySelector<HTMLElement>(
    `[data-cell="${r}:${c}"]`,
  );
  if (node) {
    node.scrollIntoView({ block: "nearest", inline: "nearest" });
    return;
  }
  if (!container) return;
  const headerHeight = 28;
  const rowHeaderWidth = 44;
  const defaultRowHeight = sheet.defaultRowHeight ?? XLSX_FALLBACK_ROW_HEIGHT;
  const x =
    rowHeaderWidth +
    offsetForIndex(c, sheet.colCount, sheet.hiddenCols, sheet.colWidths, 96);
  const y =
    headerHeight +
    offsetForIndex(
      r,
      sheet.rowCount,
      sheet.hiddenRows,
      sheet.rowHeights,
      defaultRowHeight,
    );
  const width = sheet.colWidths[c] ?? 96;
  const height = sheet.rowHeights[r] ?? defaultRowHeight;
  if (y - headerHeight < container.scrollTop) {
    container.scrollTop = Math.max(0, y - headerHeight);
  } else if (
    container.clientHeight > 0 &&
    y + height > container.scrollTop + container.clientHeight
  ) {
    container.scrollTop = Math.max(0, y + height - container.clientHeight);
  }
  if (x - rowHeaderWidth < container.scrollLeft) {
    container.scrollLeft = Math.max(0, x - rowHeaderWidth);
  } else if (
    container.clientWidth > 0 &&
    x + width > container.scrollLeft + container.clientWidth
  ) {
    container.scrollLeft = Math.max(0, x + width - container.clientWidth);
  }
}

type RowRenderEntry =
  | { type: "row"; r: number }
  | { type: "spacer"; key: string; height: number };

type ColRenderEntry =
  | { type: "col"; c: number }
  | { type: "gap"; key: string; span: number };

interface OutlineToggleState {
  key: string;
  collapsed: boolean;
}

/** 预览缓存载荷版本（新增样式/隐藏表字段后旧缓存需重解析） */
const XLSX_PREVIEW_CACHE_VERSION = 25;

/** 合并单元格填充与字体/边框/对齐样式为内联 style（选区/搜索以半透明叠加层覆盖） */
function buildCellInlineStyle(
  cell: XlsxCellData | undefined,
  fillOverlay: string | null,
): React.CSSProperties | undefined {
  if (!cell) return undefined;
  const style: React.CSSProperties = {};
  const backgroundLayers: string[] = [];
  if (fillOverlay) {
    backgroundLayers.push(`linear-gradient(${fillOverlay}, ${fillOverlay})`);
  }
  if (cell.dataBar) {
    const startPct = Math.max(
      0,
      Math.min(100, Math.round((cell.dataBar.startRatio ?? 0) * 1000) / 10),
    );
    const endPct = Math.max(
      startPct,
      Math.min(
        100,
        Math.round(
          ((cell.dataBar.startRatio ?? 0) + cell.dataBar.ratio) * 1000,
        ) / 10,
      ),
    );
    backgroundLayers.push(
      startPct > 0
        ? `linear-gradient(to right, transparent 0, transparent ${startPct}%, ${cell.dataBar.color} ${startPct}%, ${cell.dataBar.color} ${endPct}%, transparent ${endPct}%, transparent 100%)`
        : `linear-gradient(to right, ${cell.dataBar.color} 0, ${cell.dataBar.color} ${endPct}%, transparent ${endPct}%, transparent 100%)`,
    );
  }
  if (cell.fill) {
    style.backgroundColor = cell.fill;
  }
  if (backgroundLayers.length > 0) {
    style.backgroundImage = backgroundLayers.join(", ");
  }
  if (cell.bold) style.fontWeight = 700;
  if (cell.italic) style.fontStyle = "italic";
  if (cell.underline || cell.strike) {
    style.textDecoration = [
      cell.underline ? "underline" : null,
      cell.strike ? "line-through" : null,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (cell.fontFamily) {
    style.fontFamily = `${cell.fontFamily}, "Microsoft YaHei", "PingFang SC", sans-serif`;
  }
  if (cell.fontSize) {
    const fontPx = cell.fontSize * (96 / 72);
    style.fontSize = `${Math.round(fontPx * 100) / 100}px`;
    // 覆盖表格默认固定行高（text-xs 的 1rem），按 Excel 行高节奏（约 1.23 倍字号）设置行距，
    // 避免大字号多行文本行间重叠，同时不在固定行高下多裁掉最后一行
    style.lineHeight = `${Math.round(fontPx * 1.23 * 100) / 100}px`;
  }
  if (cell.color) style.color = cell.color;
  if (cell.align) style.textAlign = cell.align;
  if (cell.verticalAlign) style.verticalAlign = cell.verticalAlign;
  if (cell.indent) {
    style.paddingLeft = `${Math.min(80, 8 + cell.indent * 8)}px`;
  }
  if (cell.textRotation !== undefined && cell.textRotation > 0) {
    style.writingMode = "vertical-rl";
    if (cell.textRotation === 255) {
      style.textOrientation = "upright";
    } else if (cell.textRotation <= 90) {
      style.transform = "rotate(180deg)";
    }
  }
  if (cell.wrap) {
    style.whiteSpace = "pre-wrap";
    style.wordBreak = "break-word";
    // 换行单元格去掉上下内边距：Excel 行高按行数精确计算，内边距会额外挤掉最后一行
    style.paddingTop = 0;
    style.paddingBottom = 0;
  }
  if (cell.border) {
    if (cell.border.top) style.borderTop = cell.border.top;
    if (cell.border.right) style.borderRight = cell.border.right;
    if (cell.border.bottom) style.borderBottom = cell.border.bottom;
    if (cell.border.left) style.borderLeft = cell.border.left;
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

/**
 * 未换行长文本可向右溢出到空白相邻单元格（Excel 行为），遇到非空/有填充/隐藏列停止。
 * 返回可溢出宽度（px），0 表示不溢出。
 */
function resolveXlsxTextSpillWidth(
  sheet: XlsxSheetModel,
  r: number,
  c: number,
  isColHidden: (col: number) => boolean,
  allowed: boolean,
): number {
  if (!allowed) return 0;
  let width = 0;
  for (let nc = c + 1; nc < sheet.colCount; nc += 1) {
    if (isColHidden(nc)) break;
    const neighbor = sheet.cells[`${r}:${nc}`];
    if (
      neighbor &&
      ((neighbor.text ?? "").length > 0 ||
        neighbor.icon ||
        neighbor.fill ||
        neighbor.richText?.length)
    ) {
      break;
    }
    width += sheet.colWidths[nc] ?? 0;
    if (width >= 600) break;
  }
  return width;
}

export function XlsxRenderer({ file, source, zoom = 100 }: XlsxRendererProps) {
  const { t } = useTranslation();
  const {
    previewCache,
    addToCache,
    setPreviewState,
    setPreviewAnchor,
    selectedFile,
    composerRefs,
    addComposerContextRef,
    pendingFocusAnchor,
    clearPendingFocusAnchor,
  } = useOfficeStore();
  const [sheets, setSheets] = useState<XlsxSheetModel[] | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState<XlsxUnsupportedFeatures | null>(
    null,
  );
  const useOfficeCache = !source;
  const [activeSheet, setActiveSheet] = useState(0);
  const [showHidden, setShowHidden] = useState(false);
  const [selection, setSelection] = useState<CellRange | null>(null);
  const [copyResult, setCopyResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOptions, setSearchOptions] = useState<SearchMatchOptionsState>(
    DEFAULT_SEARCH_MATCH_OPTIONS,
  );
  const [formulaWarningOpen, setFormulaWarningOpen] = useState(false);
  const [filterPopup, setFilterPopup] = useState<{ r: number; c: number } | null>(
    null,
  );
  const [nameBoxEditing, setNameBoxEditing] = useState(false);
  const [nameBoxValue, setNameBoxValue] = useState("");
  const [collapsedRowGroups, setCollapsedRowGroups] = useState<Set<string>>(
    new Set(),
  );
  const [collapsedColGroups, setCollapsedColGroups] = useState<Set<string>>(
    new Set(),
  );
  const [scrollViewport, setScrollViewport] = useState({
    scrollTop: 0,
    scrollLeft: 0,
    width: 900,
    height: 600,
  });
  const [loading, setLoading] = useState(true);
  const tableWrapRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draggingRef = useRef(false);
  const dragMovedRef = useRef(false);
  const jumpToNameBoxRef = useRef<((raw: string) => void) | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  usePreviewFindShortcut(true, searchInputRef, openSearch);

  const hiddenSheetCount = useMemo(
    () => (sheets ?? []).filter((item) => item.hidden).length,
    [sheets],
  );
  /** 当前可见标签对应的 sheets 下标（默认隐藏 hidden 工作表；全隐藏时兜底全显示） */
  const visibleSheetIndexes = useMemo(() => {
    if (!sheets) return [];
    const all = sheets.map((_, index) => index);
    if (showHidden || hiddenSheetCount === 0) return all;
    const visible = all.filter((index) => !sheets[index]!.hidden);
    return visible.length > 0 ? visible : all;
  }, [sheets, showHidden, hiddenSheetCount]);
  const effectiveSheetIndex = visibleSheetIndexes.includes(activeSheet)
    ? activeSheet
    : (visibleSheetIndexes[0] ?? 0);

  useEffect(() => {
    if (!sheets || visibleSheetIndexes.length === 0) return;
    if (visibleSheetIndexes.includes(activeSheet)) return;
    setActiveSheet(visibleSheetIndexes[0]!);
    setSelection(null);
  }, [sheets, visibleSheetIndexes, activeSheet]);

  /** 切换工作表后把激活标签滚动到标签栏可见区域 */
  useEffect(() => {
    tabListRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [effectiveSheetIndex, visibleSheetIndexes]);

  useEffect(() => {
    const stopDrag = () => {
      draggingRef.current = false;
    };
    window.addEventListener("mouseup", stopDrag);
    return () => {
      window.removeEventListener("mouseup", stopDrag);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  /** 载入/切换工作表后测量滚动视口（虚拟滚动窗口依据） */
  useEffect(() => {
    if (loading) return;
    const el = tableWrapRef.current;
    if (!el) return;
    setScrollViewport({
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
      width: el.clientWidth || 900,
      height: el.clientHeight || 600,
    });
  }, [loading, effectiveSheetIndex, sheets]);

  useEffect(() => {
    let cancelled = false;
    setSheets(null);
    setRenderError(null);
    setUnsupported(null);
    setActiveSheet(0);
    setShowHidden(false);
    setSelection(null);
    setCopyResult(null);
    setSearchOpen(false);
    setSearchQuery("");
    setFormulaWarningOpen(false);
    setFilterPopup(null);
    setNameBoxEditing(false);
    setCollapsedRowGroups(new Set());
    setCollapsedColGroups(new Set());
    setScrollViewport({ scrollTop: 0, scrollLeft: 0, width: 900, height: 600 });
    setLoading(true);
    if (useOfficeCache) setPreviewState("loading");
    const controller = new AbortController();

    async function load() {
      const cached = useOfficeCache ? previewCache[file.id] : undefined;
      if (cached && cached.mtime === file.mtime && cached.data) {
        try {
          const parsed: unknown = JSON.parse(cached.data);
          const payload =
            parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? (parsed as {
                  sheets?: unknown;
                  unsupported?: unknown;
                  version?: unknown;
                })
              : null;
          const cachedSheets =
            payload?.version === XLSX_PREVIEW_CACHE_VERSION &&
            Array.isArray(payload.sheets)
              ? payload.sheets
              : null;
          if (cachedSheets) {
            if (cancelled) return;
            setSheets(cachedSheets as XlsxSheetModel[]);
            setUnsupported(
              payload?.unsupported && typeof payload.unsupported === "object"
                ? (payload.unsupported as XlsxUnsupportedFeatures)
                : null,
            );
            setLoading(false);
            setPreviewState("success");
            return;
          }
        } catch {
          // @ignore-catch — 缓存载荷损坏时忽略缓存并重新解析文件
        }
      }

      try {
        const doneDownload = markStart("doc-download");
        const buffer = await loadOfficeFileBytes(
          file,
          source,
          t("office.xlsxLoadFailed", "表格加载失败"),
        );
        doneDownload();
        if (cancelled) return;

        const doneParse = markStart("doc-purify");
        const { sheets: models, unsupported: detected } = await parseXlsxForPreview(
          buffer,
          controller.signal,
        );
        doneParse();
        if (cancelled) return;

        setSheets(models);
        setUnsupported(detected);
        if (useOfficeCache) {
          addToCache(
            file.id,
            "",
            file.mtime,
            JSON.stringify({
              version: XLSX_PREVIEW_CACHE_VERSION,
              sheets: models,
              unsupported: detected,
            }),
          );
          setPreviewState("success");
        }
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "views:office:XlsxRenderer",
          action: "render",
        });
        let message: string;
        if (err instanceof XlsxParseError) {
          if (err.kind === "too-large") {
            message = t(
              "office.xlsxFileTooLarge",
              "文件超过 {{mb}} MB，暂不支持预览，请下载后查看",
              { mb: Math.round(XLSX_MAX_BYTES / (1024 * 1024)) },
            );
          } else if (err.kind === "too-many-cells") {
            message = t(
              "office.xlsxTooManyCells",
              "工作簿单元格总数超过 {{limit}} 个，暂不支持预览",
              { limit: XLSX_MAX_CELLS },
            );
          } else {
            message = t(
              "office.xlsxParseTimeout",
              "表格解析超时（{{seconds}} 秒），请重试或下载查看",
              { seconds: Math.round(XLSX_PARSE_TIMEOUT_MS / 1000) },
            );
          }
        } else {
          message =
            err instanceof Error
              ? err.message
              : t("office.xlsxLoadFailed", "表格加载失败");
        }
        setRenderError(message);
        if (useOfficeCache) setPreviewState("error", message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.name, file.mtime, source]);

  const sheet = sheets?.[effectiveSheetIndex] ?? null;

  const selected = selection?.anchor ?? null;
  const rangeBounds = useMemo<CellBounds | null>(() => {
    if (!selection) return null;
    return {
      r1: Math.min(selection.anchor.r, selection.focus.r),
      c1: Math.min(selection.anchor.c, selection.focus.c),
      r2: Math.max(selection.anchor.r, selection.focus.r),
      c2: Math.max(selection.anchor.c, selection.focus.c),
    };
  }, [selection]);
  const isMultiCell =
    rangeBounds !== null &&
    (rangeBounds.r1 !== rangeBounds.r2 || rangeBounds.c1 !== rangeBounds.c2);

  const selectedCell = useMemo(() => {
    if (!sheet || !selected) return null;
    return sheet.cells[`${selected.r}:${selected.c}`] ?? null;
  }, [sheet, selected]);

  const selectionStats = useMemo(
    () => (sheet && rangeBounds ? computeSelectionStats(sheet, rangeBounds) : null),
    [sheet, rangeBounds],
  );

  /** 当前工作表/选区锚点（供右侧 AI 助手附带文件上下文） */
  const selectionAnchor = useMemo<OfficeViewAnchor | null>(() => {
    if (!sheet) return null;
    const base = {
      kind: "xlsx" as const,
      sheetIndex: effectiveSheetIndex,
      sheetName: sheet.name,
    };
    if (!selection || !rangeBounds) return base;
    const startCol = columnLabel(sheet.startCol + rangeBounds.c1);
    const endCol = columnLabel(sheet.startCol + rangeBounds.c2);
    const startRow = sheet.startRow + rangeBounds.r1 + 1;
    const endRow = sheet.startRow + rangeBounds.r2 + 1;
    const selectionText = buildXlsxSelectionExcerpt(sheet, rangeBounds);
    return {
      ...base,
      range: isMultiCell
        ? `${startCol}${startRow}:${endCol}${endRow}`
        : `${startCol}${startRow}`,
      activeCell: `${columnLabel(sheet.startCol + selection.anchor.c)}${sheet.startRow + selection.anchor.r + 1}`,
      ...(selectionText ? { selectionText } : {}),
    };
  }, [sheet, effectiveSheetIndex, selection, rangeBounds, isMultiCell]);

  useEffect(() => {
    if (!selectionAnchor) return;
    if (useOfficeStore.getState().selectedFile?.id !== file.id) return;
    setPreviewAnchor(selectionAnchor);
  }, [selectionAnchor, file.id, setPreviewAnchor]);

  /** 消费 AI 回答定位 chip 写入的待跳转工作表/选区（仅执行一次） */
  useEffect(() => {
    const pending = pendingFocusAnchor;
    if (
      !pending ||
      pending.fileId !== file.id ||
      pending.target.kind !== "xlsx"
    ) {
      return;
    }
    if (loading || !sheets || sheets.length === 0) return;
    const target = pending.target;
    if (target.range) {
      jumpToNameBoxRef.current?.(`${target.sheetName}!${target.range}`);
    } else {
      const found = sheets.findIndex(
        (item) => item.name.toLowerCase() === target.sheetName.toLowerCase(),
      );
      if (found >= 0) {
        if (sheets[found]?.hidden) setShowHidden(true);
        setFilterPopup(null);
        setCollapsedRowGroups(new Set());
        setCollapsedColGroups(new Set());
        setActiveSheet(found);
        setSelection(null);
      }
    }
    clearPendingFocusAnchor();
  }, [
    pendingFocusAnchor,
    file.id,
    loading,
    sheets,
    clearPendingFocusAnchor,
  ]);

  /** 工作簿内无缓存结果的公式总数（预览不重算，仅提示） */
  const formulaWithoutResultCount = useMemo(
    () =>
      (sheets ?? []).reduce(
        (sum, item) => sum + (item.formulaWithoutResultCount ?? 0),
        0,
      ),
    [sheets],
  );

  /** 预览不显示或可能降级的对象提示（图表/图片/形状/复杂条件格式） */
  const unsupportedNotice = useMemo(() => {
    if (!unsupported) return "";
    const labels: string[] = [];
    if (unsupported.charts) {
      labels.push(t("office.xlsxUnsupportedCharts", "部分复杂图表"));
    }
    if (unsupported.images) {
      labels.push(t("office.xlsxUnsupportedImages", "部分格式不支持的图片"));
    }
    if (unsupported.shapes) {
      labels.push(t("office.xlsxUnsupportedShapes", "形状"));
    }
    if (unsupported.conditionalFormatting) {
      labels.push(
        t("office.xlsxUnsupportedConditionalFormatting", "部分复杂条件格式"),
      );
    }
    if (labels.length === 0) return "";
    return t(
      "office.xlsxUnsupportedHint",
      "当前预览部分内容降级或未显示：{{features}}",
      { features: labels.join(t("office.xlsxUnsupportedSeparator", "、")) },
    );
  }, [unsupported, t]);

  const coveredSet = useMemo(
    () => new Set(sheet?.covered ?? []),
    [sheet],
  );

  const searchMatches = useMemo(
    () =>
      sheet && searchQuery.trim()
        ? findXlsxMatches(sheet, searchQuery, searchOptions)
        : [],
    [sheet, searchQuery, searchOptions],
  );
  /** 当前表无命中时，列出其他工作表命中数供一键切换 */
  const otherSheetMatches = useMemo(
    () =>
      sheets &&
      searchOpen &&
      searchQuery.trim() &&
      searchMatches.length === 0
        ? findXlsxMatchesInOtherSheets(
            sheets,
            effectiveSheetIndex,
            searchQuery,
            searchOptions,
          )
        : [],
    [
      sheets,
      searchOpen,
      searchQuery,
      searchOptions,
      searchMatches.length,
      effectiveSheetIndex,
    ],
  );
  const matchKeys = useMemo(
    () => new Set(searchMatches.map((hit) => `${hit.r}:${hit.c}`)),
    [searchMatches],
  );
  const currentMatchIndex = useMemo(() => {
    if (!selected) return -1;
    return searchMatches.findIndex(
      (hit) => hit.r === selected.r && hit.c === selected.c,
    );
  }, [searchMatches, selected]);

  // 搜索命中变化时自动选中首个命中并滚动到可见区域
  useEffect(() => {
    if (searchMatches.length === 0) return;
    const first = searchMatches[0]!;
    setSelection({
      anchor: { r: first.r, c: first.c },
      focus: { r: first.r, c: first.c },
    });
    if (sheet) {
      scrollCellIntoView(tableWrapRef.current, sheet, first.r, first.c);
    }
  }, [searchMatches, sheet]);

  const stepMatch = useCallback(
    (delta: number) => {
      if (searchMatches.length === 0) return;
      const currentKey = selected ? `${selected.r}:${selected.c}` : "";
      const currentIdx = searchMatches.findIndex(
        (hit) => `${hit.r}:${hit.c}` === currentKey,
      );
      const base = currentIdx >= 0 ? currentIdx : delta > 0 ? -1 : 0;
      const next =
        (((base + delta) % searchMatches.length) + searchMatches.length) %
        searchMatches.length;
      const hit = searchMatches[next]!;
      setSelection({
        anchor: { r: hit.r, c: hit.c },
        focus: { r: hit.r, c: hit.c },
      });
      if (sheet) {
        scrollCellIntoView(tableWrapRef.current, sheet, hit.r, hit.c);
      }
    },
    [searchMatches, selected, sheet],
  );

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
  }, []);

  /** 选区文本（多单元格按 TSV 行列拼接） */
  const buildRangeText = useCallback(() => {
    if (!sheet || !rangeBounds) return "";
    const lines: string[] = [];
    for (let r = rangeBounds.r1; r <= rangeBounds.r2; r++) {
      const cols: string[] = [];
      for (let c = rangeBounds.c1; c <= rangeBounds.c2; c++) {
        cols.push(sheet.cells[`${r}:${c}`]?.text ?? "");
      }
      lines.push(cols.join("\t"));
    }
    return lines.join("\n");
  }, [sheet, rangeBounds]);

  const handleCopy = useCallback(async () => {
    if (!selection || !sheet || !rangeBounds) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error(t("office.xlsxCopyFailed", "复制失败"));
      }
      const text = buildRangeText();
      const html = buildXlsxRangeHtml(sheet, rangeBounds);
      if (
        typeof ClipboardItem !== "undefined" &&
        typeof navigator.clipboard.write === "function"
      ) {
        try {
          await navigator.clipboard.write([
            new ClipboardItem({
              "text/plain": new Blob([text], { type: "text/plain" }),
              "text/html": new Blob([html], { type: "text/html" }),
            }),
          ]);
        } catch {
          // @ignore-catch — 富文本剪贴板写入失败时降级为纯文本复制
          await navigator.clipboard.writeText(text);
        }
      } else {
        await navigator.clipboard.writeText(text);
      }
      setCopyResult({ ok: true, message: t("office.xlsxCopied", "已复制") });
    } catch (err) {
      handleClientError(err, {
        module: "views:office:XlsxRenderer",
        action: "copyCell",
      });
      setCopyResult({
        ok: false,
        message: t("office.xlsxCopyFailed", "复制失败"),
      });
    }
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopyResult(null), 1500);
  }, [selection, sheet, rangeBounds, buildRangeText, t]);

  const moveSelection = useCallback(
    (dr: number, dc: number, extend = false) => {
      if (!sheet || sheet.rowCount === 0 || sheet.colCount === 0) return;
      const base =
        extend && selection ? selection.focus : selected ?? { r: 0, c: 0 };
      const next = {
        r:
          dr !== 0
            ? stepVisibleIndex(base.r, dr, sheet.rowCount, sheet.hiddenRows)
            : base.r,
        c:
          dc !== 0
            ? stepVisibleIndex(base.c, dc, sheet.colCount, sheet.hiddenCols)
            : base.c,
      };
      if (extend && selection) {
        setSelection({ anchor: selection.anchor, focus: next });
      } else {
        setSelection({ anchor: next, focus: next });
      }
      scrollCellIntoView(tableWrapRef.current, sheet, next.r, next.c);
    },
    [selected, selection, sheet],
  );

  const selectRange = useCallback(
    (anchor: CellSelection, focus: CellSelection) => {
      tableWrapRef.current?.focus();
      setSelection({ anchor, focus });
    },
    [],
  );

  const selectColumn = useCallback(
    (c: number) => {
      if (!sheet || sheet.rowCount === 0) return;
      selectRange({ r: 0, c }, { r: sheet.rowCount - 1, c });
    },
    [sheet, selectRange],
  );

  const selectRow = useCallback(
    (r: number) => {
      if (!sheet || sheet.colCount === 0) return;
      selectRange({ r, c: 0 }, { r, c: sheet.colCount - 1 });
    },
    [sheet, selectRange],
  );

  const selectAll = useCallback(() => {
    if (!sheet || sheet.rowCount === 0 || sheet.colCount === 0) return;
    selectRange(
      { r: 0, c: 0 },
      { r: sheet.rowCount - 1, c: sheet.colCount - 1 },
    );
  }, [sheet, selectRange]);

  function handleKeyDown(e: React.KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      if (sheet) {
        e.preventDefault();
        selectAll();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
      if (selection) {
        e.preventDefault();
        void handleCopy();
      }
      return;
    }
    /** Ctrl+PageUp/PageDown 切换工作表（与 Excel 一致） */
    if (
      (e.ctrlKey || e.metaKey) &&
      (e.key === "PageDown" || e.key === "PageUp")
    ) {
      if (!sheets || visibleSheetIndexes.length <= 1) return;
      e.preventDefault();
      const delta = e.key === "PageDown" ? 1 : -1;
      const total = visibleSheetIndexes.length;
      const pos = Math.max(0, visibleSheetIndexes.indexOf(effectiveSheetIndex));
      switchSheet(visibleSheetIndexes[(pos + delta + total) % total]!);
      return;
    }
    /** Enter / Tab 按表格习惯移动选中单元格（Shift 反向） */
    if (e.key === "Enter") {
      e.preventDefault();
      moveSelection(e.shiftKey ? -1 : 1, 0);
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      moveSelection(0, e.shiftKey ? -1 : 1);
      return;
    }
    const extend = e.shiftKey;
    if (e.key === "ArrowUp") {
      e.preventDefault();
      moveSelection(-1, 0, extend);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      moveSelection(1, 0, extend);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      moveSelection(0, -1, extend);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      moveSelection(0, 1, extend);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full text-gray-400">
        {t("common.loading", "加载中...")}
      </div>
    );
  }

  if (!sheets || sheets.length === 0 || !sheet) {
    return (
      <div className="flex items-center justify-center h-full px-4 text-center text-gray-400">
        {renderError ?? t("office.xlsxRenderFailed", "无法渲染表格内容")}
      </div>
    );
  }

  const address = selected
    ? isMultiCell && rangeBounds
      ? `${columnLabel(sheet.startCol + rangeBounds.c1)}${sheet.startRow + rangeBounds.r1 + 1}:${columnLabel(sheet.startCol + rangeBounds.c2)}${sheet.startRow + rangeBounds.r2 + 1}`
      : `${columnLabel(sheet.startCol + selected.c)}${sheet.startRow + selected.r + 1}`
    : "—";
  const isOfficePreview = selectedFile?.id === file.id;
  const handleAskAiSelection = () => {
    if (!selection || !selectionAnchor || !isOfficePreview) return;
    const ref = contextRefFromFile(file, selectionAnchor, {
      source: "selection",
    });
    if (!addComposerContextRef(ref)) return;
    fillOfficeChatInput(
      t("office.xlsxAskAiSelectionPrompt", "请帮我分析选区「{{range}}」：", {
        range: formatAnchorLabel(selectionAnchor),
      }),
    );
  };
  const formulaText =
    selectedCell?.formula ?? selectedCell?.text ?? "";
  const formulaWarningHint = formulaWithoutResultCount > 0
    ? t(
        "office.xlsxFormulaWarningHint",
        "此工作簿有 {{count}} 个公式在文件中没有缓存计算结果，且无法在预览中自动求值；相关单元格可能为空。请在本地表格应用中重新计算后查看。",
        { count: formulaWithoutResultCount },
      )
    : "";
  const switchSheet = (index: number) => {
    if (sheets[index]?.hidden) setShowHidden(true);
    setFilterPopup(null);
    setCollapsedRowGroups(new Set());
    setCollapsedColGroups(new Set());
    setActiveSheet(index);
    setSelection(null);
  };
  const stepSheet = (delta: number) => {
    const total = visibleSheetIndexes.length;
    if (total <= 1) return;
    const pos = Math.max(0, visibleSheetIndexes.indexOf(effectiveSheetIndex));
    switchSheet(visibleSheetIndexes[(pos + delta + total) % total]!);
  };
  /** 名称框跳转：支持单元格/区域地址与「工作表名!地址」，隐藏目标行/列时吸附到最近可见位置 */
  const jumpToNameBox = (raw: string) => {
    if (!sheets) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    let sheetIndex = effectiveSheetIndex;
    let refPart = trimmed;
    const bang = trimmed.lastIndexOf("!");
    if (bang >= 0) {
      let sheetName = trimmed.slice(0, bang).trim();
      if (
        sheetName.length >= 2 &&
        ((sheetName.startsWith("'") && sheetName.endsWith("'")) ||
          (sheetName.startsWith('"') && sheetName.endsWith('"')))
      ) {
        sheetName = sheetName.slice(1, -1).replace(/''/g, "'");
      }
      const found = sheets.findIndex(
        (item) => item.name.toLowerCase() === sheetName.toLowerCase(),
      );
      if (found < 0) return;
      sheetIndex = found;
      refPart = trimmed.slice(bang + 1).trim();
    }
    const parsed = parseXlsxRangeRef(refPart);
    const target = sheets[sheetIndex];
    if (!parsed || !target || target.rowCount <= 0 || target.colCount <= 0) {
      return;
    }
    const resolveVisible = (
      index: number,
      total: number,
      hidden: readonly boolean[] | undefined,
    ): number => {
      const clamped = Math.max(0, Math.min(total - 1, index));
      if (!hidden?.[clamped]) return clamped;
      const forward = stepVisibleIndex(clamped, 1, total, hidden);
      if (forward !== clamped) return forward;
      return stepVisibleIndex(clamped, -1, total, hidden);
    };
    const r1 = resolveVisible(
      parsed.r1 - target.startRow,
      target.rowCount,
      target.hiddenRows,
    );
    const c1 = resolveVisible(
      parsed.c1 - target.startCol,
      target.colCount,
      target.hiddenCols,
    );
    const r2 = resolveVisible(
      parsed.r2 - target.startRow,
      target.rowCount,
      target.hiddenRows,
    );
    const c2 = resolveVisible(
      parsed.c2 - target.startCol,
      target.colCount,
      target.hiddenCols,
    );
    if (sheetIndex !== effectiveSheetIndex) switchSheet(sheetIndex);
    setSelection({ anchor: { r: r1, c: c1 }, focus: { r: r2, c: c2 } });
    window.setTimeout(() => {
      scrollCellIntoView(tableWrapRef.current, target, r1, c1);
    }, 0);
  };
  jumpToNameBoxRef.current = jumpToNameBox;

  const rowHeaderWidth = 44;
  const hiddenCols = sheet.hiddenCols ?? [];
  const hiddenRows = sheet.hiddenRows ?? [];
  const rowOutlineGroups = sheet.rowOutlineLevels
    ? buildXlsxOutlineGroups(sheet.rowOutlineLevels)
    : [];
  const colOutlineGroups = sheet.colOutlineLevels
    ? buildXlsxOutlineGroups(sheet.colOutlineLevels)
    : [];
  const outlineGroupKey = (axis: "row" | "col", group: XlsxOutlineGroup) =>
    `${axis}:${group.level}:${group.start}:${group.end}`;
  const collapsedRowMask = new Array<boolean>(sheet.rowCount).fill(false);
  for (const group of rowOutlineGroups) {
    const key = outlineGroupKey("row", group);
    if (!collapsedRowGroups.has(key)) continue;
    for (let r = group.start; r <= group.end && r < sheet.rowCount; r += 1) {
      if ((sheet.rowOutlineLevels?.[r] ?? 0) >= group.level) {
        collapsedRowMask[r] = true;
      }
    }
  }
  const collapsedColMask = new Array<boolean>(sheet.colCount).fill(false);
  for (const group of colOutlineGroups) {
    const key = outlineGroupKey("col", group);
    if (!collapsedColGroups.has(key)) continue;
    for (let c = group.start; c <= group.end && c < sheet.colCount; c += 1) {
      if ((sheet.colOutlineLevels?.[c] ?? 0) >= group.level) {
        collapsedColMask[c] = true;
      }
    }
  }
  const isColHidden = (c: number) =>
    hiddenCols[c] === true || collapsedColMask[c] === true;
  const isRowHidden = (r: number) =>
    hiddenRows[r] === true || collapsedRowMask[r] === true;
  /** 分组折叠按钮挂在分组外侧相邻行列的表头；该行列被隐藏时顺延到最近可见行列 */
  const pickOutlineAnchor = (
    primaryStart: number,
    primaryStep: 1 | -1,
    fallbackStart: number,
    total: number,
    isHiddenAt: (index: number) => boolean,
  ): number => {
    for (let i = primaryStart; i >= 0 && i < total; i += primaryStep) {
      if (!isHiddenAt(i)) return i;
    }
    for (let i = fallbackStart; i >= 0 && i < total; i -= primaryStep) {
      if (!isHiddenAt(i)) return i;
    }
    return -1;
  };
  const rowOutlineAnchors = new Map<number, OutlineToggleState[]>();
  for (const group of rowOutlineGroups) {
    const key = outlineGroupKey("row", group);
    const below = group.end + 1 < sheet.rowCount;
    const anchor = pickOutlineAnchor(
      below ? group.end + 1 : group.start - 1,
      below ? 1 : -1,
      below ? group.start - 1 : group.start,
      sheet.rowCount,
      isRowHidden,
    );
    if (anchor < 0) continue;
    const list = rowOutlineAnchors.get(anchor) ?? [];
    list.push({ key, collapsed: collapsedRowGroups.has(key) });
    rowOutlineAnchors.set(anchor, list);
  }
  const colOutlineAnchors = new Map<number, OutlineToggleState[]>();
  for (const group of colOutlineGroups) {
    const key = outlineGroupKey("col", group);
    const right = group.end + 1 < sheet.colCount;
    const anchor = pickOutlineAnchor(
      right ? group.end + 1 : group.start - 1,
      right ? 1 : -1,
      right ? group.start - 1 : group.start,
      sheet.colCount,
      isColHidden,
    );
    if (anchor < 0) continue;
    const list = colOutlineAnchors.get(anchor) ?? [];
    list.push({ key, collapsed: collapsedColGroups.has(key) });
    colOutlineAnchors.set(anchor, list);
  }
  const toggleOutlineGroup = (
    axis: "row" | "col",
    key: string,
  ): void => {
    const updater = (prev: Set<string>): Set<string> => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    };
    if (axis === "row") setCollapsedRowGroups(updater);
    else setCollapsedColGroups(updater);
  };
  /** 表头行高 28px / 未自定义行高时的默认行高 */
  const headerHeight = 28;
  const defaultRowHeight = sheet.defaultRowHeight ?? XLSX_FALLBACK_ROW_HEIGHT;
  const defaultColWidth = sheet.defaultColWidth ?? 96;
  const customRowHeights = sheet.customRowHeights ?? [];
  const freezeRows = Math.min(sheet.freezeRows ?? 0, sheet.rowCount);
  const freezeCols = Math.min(sheet.freezeCols ?? 0, sheet.colCount);
  /** 冻结行顶部偏移（相对表头下方，跳过隐藏行） */
  const frozenRowTops: number[] = [];
  let frozenRowAcc = 0;
  for (let r = 0; r < freezeRows; r += 1) {
    frozenRowTops[r] = frozenRowAcc;
    if (!isRowHidden(r)) {
      frozenRowAcc += sheet.rowHeights[r] ?? defaultRowHeight;
    }
  }
  /** 冻结列左侧偏移（相对行号列右侧，跳过隐藏列） */
  const frozenColLefts: number[] = [];
  let frozenColAcc = 0;
  for (let c = 0; c < freezeCols; c += 1) {
    frozenColLefts[c] = frozenColAcc;
    if (!isColHidden(c)) {
      frozenColAcc += sheet.colWidths[c] ?? 96;
    }
  }
  /** 合并单元格跨过的隐藏行不渲染 ⇒ rowSpan 按可见行数折算 */
  const visibleRowSpan = (span: number | undefined, r: number) => {
    if (!span || span <= 1) return span;
    let count = 0;
    const end = Math.min(r + span, sheet.rowCount);
    for (let rr = r; rr < end; rr += 1) {
      if (!isRowHidden(rr)) count += 1;
    }
    return Math.max(1, count);
  };
  const totalWidth =
    rowHeaderWidth +
    sheet.colWidths.reduce(
      (sum, width, c) => sum + (isColHidden(c) ? 0 : width),
      0,
    );
  /** 画布列边界（相对滚动内容左侧）与行边界（相对顶部）——图片/图表锚点定位用 */
  const colEdges: number[] = [rowHeaderWidth];
  for (let c = 0; c < sheet.colCount; c += 1) {
    colEdges.push(
      colEdges[c]! + (isColHidden(c) ? 0 : (sheet.colWidths[c] ?? 96)),
    );
  }
  const rowEdges: number[] = [headerHeight];
  for (let r = 0; r < sheet.rowCount; r += 1) {
    rowEdges.push(
      rowEdges[r]! +
        (isRowHidden(r) ? 0 : (sheet.rowHeights[r] ?? defaultRowHeight)),
    );
  }
  const tableHeight = rowEdges[sheet.rowCount] ?? headerHeight;
  const resolveColX = (absCol: number, offsetPx: number): number => {
    const rel = absCol - sheet.startCol;
    if (rel <= 0) return rowHeaderWidth + offsetPx;
    if (rel <= sheet.colCount) return colEdges[rel]! + offsetPx;
    // 锚点列超出已用数据区域（图表/图片放在数据右侧）时按默认列宽外推；
    // 夹到表格右缘会让起止列重合、宽高为 0 而被丢弃
    return (
      colEdges[sheet.colCount]! +
      (rel - sheet.colCount) * defaultColWidth +
      offsetPx
    );
  };
  const resolveRowY = (absRow: number, offsetPx: number): number => {
    const rel = absRow - sheet.startRow;
    if (rel <= 0) return headerHeight + offsetPx;
    if (rel <= sheet.rowCount) return rowEdges[rel]! + offsetPx;
    return (
      rowEdges[sheet.rowCount]! +
      (rel - sheet.rowCount) * defaultRowHeight +
      offsetPx
    );
  };
  const resolveAnchorBox = (anchor: XlsxFloatingAnchor) => {
    const left =
      anchor.absoluteXPx !== undefined
        ? rowHeaderWidth + anchor.absoluteXPx
        : resolveColX(anchor.fromCol, anchor.fromColOffsetPx);
    const top =
      anchor.absoluteYPx !== undefined
        ? headerHeight + anchor.absoluteYPx
        : resolveRowY(anchor.fromRow, anchor.fromRowOffsetPx);
    let width = anchor.width;
    let height = anchor.height;
    if (anchor.toCol !== undefined && anchor.toRow !== undefined) {
      const right = resolveColX(anchor.toCol, anchor.toColOffsetPx ?? 0);
      const bottom = resolveRowY(anchor.toRow, anchor.toRowOffsetPx ?? 0);
      if (right - left > 1) width = right - left;
      if (bottom - top > 1) height = bottom - top;
    }
    return { left, top, width, height };
  };
  const overlayItems: ResolvedOverlay[] = [];
  (sheet.images ?? []).forEach((image, index) => {
    const box = resolveAnchorBox(image);
    if (box.width <= 0 || box.height <= 0) return;
    overlayItems.push({
      kind: "image",
      key: `image-${index}`,
      ...box,
      image,
    });
  });
  (sheet.charts ?? []).forEach((chart, index) => {
    const box = resolveAnchorBox(chart);
    if (box.width <= 0 || box.height <= 0) return;
    overlayItems.push({
      kind: "chart",
      key: `chart-${index}`,
      ...box,
      chart,
    });
  });
  (sheet.shapes ?? []).forEach((shape, index) => {
    const box = resolveAnchorBox(shape);
    if (box.width <= 0 || box.height <= 0) return;
    overlayItems.push({
      kind: "shape",
      key: `shape-${index}`,
      ...box,
      shape,
    });
  });
  const overlayRight = overlayItems.reduce(
    (max, item) => Math.max(max, item.left + item.width),
    totalWidth,
  );
  const overlayBottom = overlayItems.reduce(
    (max, item) => Math.max(max, item.top + item.height),
    tableHeight,
  );
  /** 自动筛选：表头行（筛选区域首行）各列的只读筛选按钮与条件 */
  const filterColumnsByCol = new Map<number, XlsxAutoFilterColumn | null>();
  const filterHeaderRow = sheet.autoFilter
    ? (() => {
        const range = parseXlsxRangeRef(sheet.autoFilter.ref);
        if (!range) return -1;
        for (let absCol = range.c1; absCol <= range.c2; absCol += 1) {
          const relCol = absCol - sheet.startCol;
          if (relCol >= 0 && relCol < sheet.colCount) {
            filterColumnsByCol.set(relCol, null);
          }
        }
        for (const column of sheet.autoFilter.columns) {
          const absCol = range.c1 + column.colId;
          if (absCol > range.c2) continue;
          const relCol = absCol - sheet.startCol;
          if (filterColumnsByCol.has(relCol)) {
            filterColumnsByCol.set(relCol, column);
          }
        }
        return range.r1 - sheet.startRow;
      })()
    : -1;
  const filterPopupColumn =
    filterPopup !== null ? (filterColumnsByCol.get(filterPopup.c) ?? null) : null;
  /** 打印区域虚线框（只读提示） */
  const printRange = sheet.printSetup?.printArea
    ? parseXlsxRangeRef(sheet.printSetup.printArea)
    : null;
  const printAreaBox = (() => {
    if (!printRange) return null;
    const r1 = Math.max(0, Math.min(sheet.rowCount, printRange.r1 - sheet.startRow));
    const c1 = Math.max(0, Math.min(sheet.colCount, printRange.c1 - sheet.startCol));
    const r2 = Math.max(
      0,
      Math.min(sheet.rowCount, printRange.r2 - sheet.startRow + 1),
    );
    const c2 = Math.max(
      0,
      Math.min(sheet.colCount, printRange.c2 - sheet.startCol + 1),
    );
    if (r2 <= r1 || c2 <= c1) return null;
    const left = colEdges[c1] ?? rowHeaderWidth;
    const top = rowEdges[r1] ?? headerHeight;
    const width = (colEdges[c2] ?? left) - left;
    const height = (rowEdges[r2] ?? top) - top;
    if (width <= 0 || height <= 0) return null;
    return { left, top, width, height };
  })();
  const printSetupText = (() => {
    const setup = sheet.printSetup;
    if (!setup) return "";
    const parts: string[] = [];
    if (setup.orientation) {
      parts.push(
        setup.orientation === "landscape"
          ? t("office.xlsxPrintLandscape", "横向")
          : t("office.xlsxPrintPortrait", "纵向"),
      );
    }
    if (setup.paperSize) {
      parts.push(
        t("office.xlsxPrintPaper", "纸张 {{paper}}", {
          paper: paperSizeLabel(setup.paperSize),
        }),
      );
    }
    if (setup.scale) {
      parts.push(t("office.xlsxPrintScale", "缩放 {{scale}}%", { scale: setup.scale }));
    }
    if (setup.fitToWidth) {
      parts.push(
        t("office.xlsxPrintFitWidth", "适应 {{width}} 页宽", {
          width: setup.fitToWidth,
        }),
      );
    }
    if (setup.fitToHeight) {
      parts.push(
        t("office.xlsxPrintFitHeight", "适应 {{height}} 页高", {
          height: setup.fitToHeight,
        }),
      );
    }
    if (setup.printArea) {
      parts.push(
        t("office.xlsxPrintArea", "打印区域 {{area}}", {
          area: setup.printArea,
        }),
      );
    }
    return parts.join(t("office.xlsxUnsupportedSeparator", "、"));
  })();
  /** 虚拟滚动：仅渲染冻结行列与视口附近的行列（小表保持全量渲染） */
  const virtualRows = sheet.rowCount > 120;
  const virtualCols = sheet.colCount > 30;
  let winRowStart = 0;
  let winRowEnd = sheet.rowCount;
  let winColStart = 0;
  let winColEnd = sheet.colCount;
  if (virtualRows) {
    const visibleTop = scrollViewport.scrollTop + headerHeight + frozenRowAcc;
    const visibleBottom =
      scrollViewport.scrollTop + Math.max(1, scrollViewport.height);
    winRowStart = freezeRows;
    while (
      winRowStart < sheet.rowCount &&
      rowEdges[winRowStart + 1]! <= visibleTop
    ) {
      winRowStart += 1;
    }
    winRowStart = Math.max(freezeRows, winRowStart - 2);
    winRowEnd = winRowStart;
    while (
      winRowEnd < sheet.rowCount &&
      rowEdges[winRowEnd]! < visibleBottom
    ) {
      winRowEnd += 1;
    }
    winRowEnd = Math.min(sheet.rowCount, winRowEnd + 2);
  }
  if (virtualCols) {
    const visibleLeft =
      scrollViewport.scrollLeft + rowHeaderWidth + frozenColAcc;
    const visibleRight =
      scrollViewport.scrollLeft + Math.max(1, scrollViewport.width);
    winColStart = freezeCols;
    while (
      winColStart < sheet.colCount &&
      colEdges[winColStart + 1]! <= visibleLeft
    ) {
      winColStart += 1;
    }
    winColStart = Math.max(freezeCols, winColStart - 1);
    winColEnd = winColStart;
    while (
      winColEnd < sheet.colCount &&
      colEdges[winColEnd]! < visibleRight
    ) {
      winColEnd += 1;
    }
    winColEnd = Math.min(sheet.colCount, winColEnd + 1);
  }
  const rowRenderList: RowRenderEntry[] = [];
  if (virtualRows) {
    for (let r = 0; r < freezeRows; r += 1) {
      rowRenderList.push({ type: "row", r });
    }
    const topSpacer = rowEdges[winRowStart]! - rowEdges[freezeRows]!;
    if (topSpacer > 0) {
      rowRenderList.push({ type: "spacer", key: "row-top", height: topSpacer });
    }
    for (let r = winRowStart; r < winRowEnd; r += 1) {
      rowRenderList.push({ type: "row", r });
    }
    const bottomSpacer =
      rowEdges[sheet.rowCount]! - rowEdges[winRowEnd]!;
    if (bottomSpacer > 0) {
      rowRenderList.push({
        type: "spacer",
        key: "row-bottom",
        height: bottomSpacer,
      });
    }
  } else {
    for (let r = 0; r < sheet.rowCount; r += 1) {
      rowRenderList.push({ type: "row", r });
    }
  }
  const colRenderList: ColRenderEntry[] = [];
  if (virtualCols) {
    for (let c = 0; c < freezeCols; c += 1) {
      colRenderList.push({ type: "col", c });
    }
    if (winColStart > freezeCols) {
      colRenderList.push({
        type: "gap",
        key: "col-left",
        span: winColStart - freezeCols,
      });
    }
    for (let c = winColStart; c < winColEnd; c += 1) {
      colRenderList.push({ type: "col", c });
    }
    if (winColEnd < sheet.colCount) {
      colRenderList.push({
        type: "gap",
        key: "col-right",
        span: sheet.colCount - winColEnd,
      });
    }
  } else {
    for (let c = 0; c < sheet.colCount; c += 1) {
      colRenderList.push({ type: "col", c });
    }
  }

  return (
    <div className="h-full flex flex-col bg-gray-100 dark:bg-neutral-900">
      {/* 只读公式栏 */}
      <div
        className="flex items-center gap-2 border-b border-gray-200 bg-white px-2 py-1 text-xs text-gray-800 shrink-0"
        aria-label={t("office.xlsxFormulaBar", "公式栏")}
      >
        {nameBoxEditing ? (
          <input
            data-testid="xlsx-name-box-input"
            autoFocus
            value={nameBoxValue}
            onChange={(event) => setNameBoxValue(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                jumpToNameBox(nameBoxValue);
                setNameBoxEditing(false);
              } else if (event.key === "Escape") {
                setNameBoxEditing(false);
              }
            }}
            onBlur={() => setNameBoxEditing(false)}
            className="h-5 w-[86px] rounded border border-blue-400 bg-white px-1.5 text-center font-mono text-gray-700 outline-none"
          />
        ) : (
          <span
            data-testid="xlsx-address"
            role="button"
            tabIndex={0}
            title={t("office.xlsxNameBoxHint", "点击输入单元格或区域地址跳转")}
            onClick={() => {
              setNameBoxValue(address === "—" ? "" : address);
              setNameBoxEditing(true);
            }}
            className="min-w-[52px] cursor-text rounded border border-gray-200 bg-gray-50 px-1.5 py-0.5 text-center font-mono text-gray-600 hover:border-gray-300"
          >
            {address}
          </span>
        )}
        <span className="h-4 w-px bg-gray-200" aria-hidden="true" />
        <span
          className="flex-1 min-w-0 overflow-x-auto whitespace-nowrap font-mono"
          title={formulaText}
          data-testid="xlsx-formula-value"
        >
          {formulaText}
        </span>
        {selection && isOfficePreview && (
          <button
            type="button"
            data-testid="xlsx-ask-ai-selection"
            onClick={handleAskAiSelection}
            disabled={composerRefs.length >= OFFICE_CONTEXT_MAX_REFS}
            title={
              composerRefs.length >= OFFICE_CONTEXT_MAX_REFS
                ? t("office.contextRefLimit", "单条消息最多引用 5 个文件")
                : t("office.xlsxAskAiSelection", "询问 AI 关于选区")
            }
            className="shrink-0 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] text-blue-600 hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300"
          >
            {t("office.xlsxAskAiSelection", "询问 AI 关于选区")}
          </button>
        )}
        {copyResult && (
          <span
            role="status"
            className={copyResult.ok ? "text-green-600" : "text-red-500"}
          >
            {copyResult.message}
          </span>
        )}
        {formulaWithoutResultCount > 0 && (
          <button
            type="button"
            data-testid="xlsx-formula-warning"
            aria-expanded={formulaWarningOpen}
            onClick={() => setFormulaWarningOpen((value) => !value)}
            title={formulaWarningHint}
            className="shrink-0 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-700 hover:bg-amber-100"
          >
            {t("office.xlsxFormulaWarningBadge", "! {{count}} 个公式无结果", {
              count: formulaWithoutResultCount,
            })}
          </button>
        )}
        <button
          type="button"
          onClick={() => void handleCopy()}
          disabled={!selection}
          title={t("office.xlsxCopy", "复制单元格")}
          aria-label={t("office.xlsxCopy", "复制单元格")}
          className="rounded border border-gray-200 px-1.5 py-0.5 text-gray-600 hover:bg-gray-100 disabled:opacity-40"
        >
          ⧉
        </button>
        <button
          type="button"
          data-testid="xlsx-search-toggle"
          onClick={() => {
            if (searchOpen) closeSearch();
            else setSearchOpen(true);
          }}
          aria-pressed={searchOpen}
          title={t("office.xlsxSearch", "搜索")}
          aria-label={t("office.xlsxSearch", "搜索")}
          className={`rounded border px-1.5 py-0.5 transition-colors ${
            searchOpen
              ? "border-blue-500 bg-blue-50 text-blue-600"
              : "border-gray-200 text-gray-600 hover:bg-gray-100"
          }`}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z"
            />
          </svg>
        </button>
      </div>

      {formulaWarningOpen && formulaWarningHint && (
        <div
          data-testid="xlsx-formula-warning-detail"
          className="shrink-0 border-b border-amber-200 bg-amber-50 px-2 py-1 text-[11px] leading-relaxed text-amber-700"
        >
          {formulaWarningHint}
        </div>
      )}

      {searchOpen && (
        <div className="shrink-0 border-b border-gray-200 bg-white text-xs">
          <div className="flex items-center gap-1 px-2 py-1">
          <input
            ref={searchInputRef}
            autoFocus
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                stepMatch(event.shiftKey ? -1 : 1);
              } else if (event.key === "Escape") {
                closeSearch();
              }
            }}
            placeholder={t("office.xlsxSearchPlaceholder", "在当前工作表搜索")}
            aria-label={t("office.xlsxSearchPlaceholder", "在当前工作表搜索")}
            data-testid="xlsx-search-input"
            className="h-6 min-w-0 flex-1 rounded border border-gray-300 px-2 text-xs text-gray-700 outline-none focus:border-blue-500"
          />
          <SearchOptionToggles
            value={searchOptions}
            onChange={(next) => {
              setSearchOptions(next);
            }}
            testIdPrefix="xlsx-search"
          />
          <span
            data-testid="xlsx-search-count"
            className="min-w-[56px] text-center text-[11px] text-gray-500"
          >
            {searchQuery.trim()
              ? searchOptions.regex &&
                !hasValidSearchPattern(searchQuery, searchOptions)
                ? t("office.codeSearchInvalidRegex", "正则表达式无效")
                : searchMatches.length > 0
                  ? t("office.xlsxSearchPosition", "{{current}} / {{total}}", {
                      current:
                        currentMatchIndex >= 0 ? currentMatchIndex + 1 : 1,
                      total: searchMatches.length,
                    })
                  : t("office.xlsxSearchNoResult", "无结果")
              : ""}
          </span>
          <button
            type="button"
            onClick={() => stepMatch(-1)}
            disabled={searchMatches.length === 0}
            aria-label={t("office.xlsxSearchPrev", "上一个匹配")}
            className="flex h-6 w-6 items-center justify-center rounded border border-gray-300 text-gray-600 hover:bg-gray-100 disabled:opacity-40"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="h-3.5 w-3.5"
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
            disabled={searchMatches.length === 0}
            aria-label={t("office.xlsxSearchNext", "下一个匹配")}
            className="flex h-6 w-6 items-center justify-center rounded border border-gray-300 text-gray-600 hover:bg-gray-100 disabled:opacity-40"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="h-3.5 w-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          <button
            type="button"
            onClick={closeSearch}
            aria-label={t("common.close", "关闭")}
            className="flex h-6 w-6 items-center justify-center rounded border border-gray-300 text-gray-600 hover:bg-gray-100"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="h-3.5 w-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
          </div>
          {otherSheetMatches.length > 0 && (
            <div
              data-testid="xlsx-search-other-sheets"
              className="flex flex-wrap items-center gap-1 border-t border-gray-100 px-2 py-1 text-[11px] text-gray-500"
            >
              <span>{t("office.xlsxSearchOtherSheets", "其他工作表命中：")}</span>
              {otherSheetMatches.map((item) => (
                <button
                  key={item.sheetIndex}
                  type="button"
                  onClick={() => {
                    setActiveSheet(item.sheetIndex);
                    setSelection(null);
                  }}
                  title={t(
                    "office.xlsxSearchSwitchSheet",
                    "切换到该工作表查看命中",
                  )}
                  className="rounded border border-gray-200 px-1.5 py-0.5 text-gray-600 hover:bg-gray-100 hover:text-blue-600"
                >
                  {t(
                    "office.xlsxSearchOtherSheetChip",
                    "{{name}}（{{count}}）",
                    { name: item.sheetName, count: item.count },
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {sheet.truncatedRows || sheet.truncatedCols ? (
        <div className="border-b border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-700 shrink-0">
          {t("office.xlsxTruncated", {
            rows: sheet.rowCount,
            cols: sheet.colCount,
          })}
        </div>
      ) : null}

      {unsupportedNotice && (
        <div
          data-testid="xlsx-unsupported-notice"
          className="border-b border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-700 shrink-0"
        >
          {unsupportedNotice}
        </div>
      )}

      {printSetupText && (
        <div
          data-testid="xlsx-print-setup"
          className="border-b border-gray-200 bg-gray-50 px-2 py-1 text-[11px] text-gray-500 shrink-0"
        >
          {t("office.xlsxPrintSetup", "打印设置（只读）")}：{printSetupText}
        </div>
      )}

      {/* 表格区域 */}
      {sheet.rowCount === 0 || sheet.colCount === 0 ? (
        <div className="flex-1 flex items-center justify-center text-sm text-gray-400">
          {t("office.docPreviewEmptyWorkbook", "空工作簿")}
        </div>
      ) : (
        <div
          ref={tableWrapRef}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onScroll={(event) => {
            const el = event.currentTarget;
            setScrollViewport({
              scrollTop: el.scrollTop,
              scrollLeft: el.scrollLeft,
              width: el.clientWidth || 900,
              height: el.clientHeight || 600,
            });
          }}
          className="relative flex-1 min-h-0 overflow-auto bg-white outline-none office-preview-scroll"
        >
          <table
            className="border-collapse text-xs text-gray-800"
            style={{ tableLayout: "fixed", width: totalWidth, zoom: zoom / 100 }}
            data-zoom={zoom}
          >
            <colgroup>
              <col style={{ width: rowHeaderWidth }} />
              {sheet.colWidths.map((width, c) => (
                <col key={c} style={{ width: isColHidden(c) ? 0 : width }} />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th
                  data-testid="xlsx-select-all"
                  title={t("office.xlsxSelectAll", "选择整个工作表")}
                  onClick={selectAll}
                  className="sticky top-0 left-0 z-30 h-7 cursor-pointer border border-gray-200 bg-gray-100 text-center font-normal text-gray-500 hover:bg-gray-200"
                >
                  #
                </th>
                {colRenderList.map((entry) => {
                  if (entry.type === "gap") {
                    return (
                      <th
                        key={entry.key}
                        colSpan={entry.span}
                        aria-hidden="true"
                        className="h-7 border border-gray-200 bg-gray-100"
                      />
                    );
                  }
                  const c = entry.c;
                  if (isColHidden(c)) {
                    return (
                      <th
                        key={c}
                        aria-hidden="true"
                        className="w-0 max-w-0 border-0 p-0"
                      />
                    );
                  }
                  return (
                    <th
                      key={c}
                      data-col-header={c}
                      title={t("office.xlsxSelectColumn", "选择整列")}
                      onClick={() => selectColumn(c)}
                      style={
                        c < freezeCols
                          ? {
                              left: rowHeaderWidth + frozenColLefts[c]!,
                              zIndex: 25,
                            }
                          : undefined
                      }
                      className={`relative sticky top-0 z-20 h-7 cursor-pointer border border-gray-200 text-center font-medium hover:bg-gray-200 ${
                        rangeBounds &&
                        c >= rangeBounds.c1 &&
                        c <= rangeBounds.c2
                          ? "bg-blue-50 text-blue-700"
                          : "bg-gray-100 text-gray-500"
                      }`}
                    >
                      {columnLabel(sheet.startCol + c)}
                      {(colOutlineAnchors.get(c) ?? []).map((toggle) => (
                        <button
                          key={toggle.key}
                          type="button"
                          data-testid="xlsx-col-group-toggle"
                          data-group-key={toggle.key}
                          aria-expanded={!toggle.collapsed}
                          title={
                            toggle.collapsed
                              ? t("office.xlsxExpandColGroup", "展开列分组")
                              : t("office.xlsxCollapseColGroup", "折叠列分组")
                          }
                          onMouseDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggleOutlineGroup("col", toggle.key);
                          }}
                          className="absolute right-0 top-0 z-10 flex h-3 w-3 items-center justify-center rounded-bl border-b border-l border-gray-300 bg-white text-[9px] leading-none text-gray-600 hover:bg-gray-100"
                        >
                          {toggle.collapsed ? "+" : "−"}
                        </button>
                      ))}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rowRenderList.map((entry) => {
                if (entry.type === "spacer") {
                  return (
                    <tr
                      key={entry.key}
                      aria-hidden="true"
                      data-testid={
                        entry.key === "row-top"
                          ? "xlsx-row-spacer-top"
                          : "xlsx-row-spacer-bottom"
                      }
                      style={{ height: entry.height }}
                    >
                      <td colSpan={1 + sheet.colCount} className="p-0" />
                    </tr>
                  );
                }
                const r = entry.r;
                if (isRowHidden(r)) return null;
                const isCustomRowHeight = customRowHeights[r] === true;
                // 非自定义行高固定为默认行高（table 行高为最小高度，换行内容仍可撑开），
                // 使虚拟滚动的行高估算与实际渲染一致，避免末行被底部占位替换
                const rowHeightStyle =
                  isCustomRowHeight || r < freezeRows
                    ? { height: sheet.rowHeights[r] ?? defaultRowHeight }
                    : { height: defaultRowHeight };
                return (
                <tr
                  key={r}
                  style={rowHeightStyle}
                >
                  <th
                    data-row-header={r}
                    title={t("office.xlsxSelectRow", "选择整行")}
                    onClick={() => selectRow(r)}
                    style={
                      r < freezeRows
                        ? {
                            top: headerHeight + frozenRowTops[r]!,
                            zIndex: 25,
                          }
                        : undefined
                    }
                    className={`relative sticky left-0 z-10 cursor-pointer border border-gray-200 text-center font-normal hover:bg-gray-200 ${
                      rangeBounds &&
                      r >= rangeBounds.r1 &&
                      r <= rangeBounds.r2
                        ? "bg-blue-50 text-blue-700"
                        : "bg-gray-50 text-gray-400"
                    }`}
                  >
                    {sheet.startRow + r + 1}
                    {(rowOutlineAnchors.get(r) ?? []).map((toggle) => (
                      <button
                        key={toggle.key}
                        type="button"
                        data-testid="xlsx-row-group-toggle"
                        data-group-key={toggle.key}
                        aria-expanded={!toggle.collapsed}
                        title={
                          toggle.collapsed
                            ? t("office.xlsxExpandRowGroup", "展开行分组")
                            : t("office.xlsxCollapseRowGroup", "折叠行分组")
                        }
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleOutlineGroup("row", toggle.key);
                        }}
                        className="absolute right-0 top-0 z-10 flex h-3 w-3 items-center justify-center rounded-bl border-b border-l border-gray-300 bg-white text-[9px] leading-none text-gray-600 hover:bg-gray-100"
                      >
                        {toggle.collapsed ? "+" : "−"}
                      </button>
                    ))}
                  </th>
                  {colRenderList.map((entry) => {
                    if (entry.type === "gap") {
                      return (
                        <td
                          key={`${r}:gap:${entry.key}`}
                          colSpan={entry.span}
                          aria-hidden="true"
                          className={
                            sheet.showGridLines === false
                              ? "border-transparent"
                              : "border border-gray-200"
                          }
                        />
                      );
                    }
                    const c = entry.c;
                    const key = `${r}:${c}`;
                    if (coveredSet.has(key)) return null;
                    if (isColHidden(c)) {
                      return (
                        <td
                          key={key}
                          aria-hidden="true"
                          className="w-0 max-w-0 border-0 p-0"
                        />
                      );
                    }
                    const cell = sheet.cells[key];
                    const isSelected =
                      selected?.r === r && selected?.c === c;
                    const inRange =
                      rangeBounds !== null &&
                      r >= rangeBounds.r1 &&
                      r <= rangeBounds.r2 &&
                      c >= rangeBounds.c1 &&
                      c <= rangeBounds.c2;
                    const isMatch = matchKeys.has(key);
                    const fillOverlay = isSelected
                      ? "rgba(219,234,254,0.65)"
                      : inRange
                        ? "rgba(239,246,255,0.7)"
                        : isMatch
                          ? "rgba(254,243,199,0.75)"
                          : null;
                    const baseStyle = buildCellInlineStyle(cell, fillOverlay);
                    const isFrozenRow = r < freezeRows;
                    const isFrozenCol = c < freezeCols;
                    const stickyStyle: React.CSSProperties =
                      isFrozenRow || isFrozenCol
                        ? {
                            position: "sticky",
                            ...(isFrozenRow
                              ? { top: headerHeight + frozenRowTops[r]! }
                              : {}),
                            ...(isFrozenCol
                              ? { left: rowHeaderWidth + frozenColLefts[c]! }
                              : {}),
                            // 冻结单元格必须有实色背景，遮挡滚动到其下方的非冻结单元格内容
                            ...(baseStyle?.backgroundColor
                              ? {}
                              : { backgroundColor: "#ffffff" }),
                            // 冻结行需盖住下方冻结列单元格，行列交叉处最高
                            zIndex:
                              isFrozenRow && isFrozenCol
                                ? 15
                                : isFrozenRow
                                  ? 10
                                  : 5,
                          }
                        : {};
                    const cellStyle = isFrozenRow || isFrozenCol
                      ? { ...baseStyle, ...stickyStyle }
                      : baseStyle;
                    const rowSpan = visibleRowSpan(cell?.rowSpan, r);
                    // 仅显式自定义行高才裁剪换行文本；自动行高随内容增高（合并单元格需跨行均自定义）
                    let clipHeight: number | undefined;
                    if (cell?.wrap === true) {
                      if (rowSpan && rowSpan > 1) {
                        let sum = 0;
                        let allCustom = true;
                        for (
                          let rr = r;
                          rr < Math.min(r + rowSpan, sheet.rowCount);
                          rr += 1
                        ) {
                          if (isRowHidden(rr)) continue;
                          const height = sheet.rowHeights[rr];
                          if (
                            customRowHeights[rr] !== true ||
                            height === undefined
                          ) {
                            allCustom = false;
                            break;
                          }
                          sum += height;
                        }
                        if (allCustom) clipHeight = sum;
                      } else if (customRowHeights[r] === true) {
                        clipHeight = sheet.rowHeights[r];
                      }
                    }
                    const clipWrapContent =
                      cell?.wrap === true && clipHeight !== undefined;
                    const cellText = cell?.text ?? "";
                    const spillAllowed =
                      !!cell &&
                      cell.wrap !== true &&
                      cell.numeric !== true &&
                      cellText.length > 0 &&
                      !(cell.colSpan && cell.colSpan > 1) &&
                      !isFrozenRow &&
                      !isFrozenCol &&
                      (cellStyle?.textAlign === undefined ||
                        cellStyle.textAlign === "left" ||
                        cellStyle.textAlign === "justify");
                    const spillWidth = resolveXlsxTextSpillWidth(
                      sheet,
                      r,
                      c,
                      isColHidden,
                      spillAllowed,
                    );
                    const cellTdStyle: React.CSSProperties | undefined =
                      spillWidth > 0
                        ? {
                            ...(cellStyle ?? {}),
                            overflow: "visible",
                            textOverflow: "clip",
                            position: "relative",
                            zIndex: 1,
                          }
                        : cellStyle;
                    const linkHref = cell?.hyperlink?.href;
                    const linkLocation = cell?.hyperlink?.location;
                    const textContent = cell?.richText?.length ? (
                      <>
                        {cell.richText.map((run, runIndex) => {
                          const runStyle: React.CSSProperties = {};
                          if (run.color) runStyle.color = run.color;
                          if (run.bold) runStyle.fontWeight = 700;
                          if (run.italic) runStyle.fontStyle = "italic";
                          if (run.underline || run.strike) {
                            runStyle.textDecoration = [
                              run.underline ? "underline" : null,
                              run.strike ? "line-through" : null,
                            ]
                              .filter(Boolean)
                              .join(" ");
                          }
                          if (run.fontSize) {
                            runStyle.fontSize = `${
                              Math.round(
                                run.fontSize * (96 / 72) * 100,
                              ) / 100
                            }px`;
                          }
                          if (run.fontFamily) {
                            runStyle.fontFamily = `${run.fontFamily}, "Microsoft YaHei", "PingFang SC", sans-serif`;
                          }
                          return (
                            <span key={runIndex} style={runStyle}>
                              {run.text}
                            </span>
                          );
                        })}
                      </>
                    ) : (
                      cellText
                    );
                    const cellTextNode = cell?.hyperlink ? (
                      <a
                        href={
                          linkHref ??
                          (linkLocation ? `#${linkLocation}` : undefined)
                        }
                        {...(linkHref
                          ? { target: "_blank", rel: "noreferrer noopener" }
                          : {})}
                        title={
                          cell.hyperlink.tooltip ?? linkHref ?? linkLocation
                        }
                        className="text-blue-600 underline"
                        onClick={(event) => {
                          event.stopPropagation();
                          if (!linkHref && linkLocation) {
                            event.preventDefault();
                            jumpToNameBox(linkLocation.replace(/^#/, ""));
                          }
                        }}
                        onMouseDown={(event) => event.stopPropagation()}
                      >
                        {textContent}
                      </a>
                    ) : (
                      textContent
                    );
                    const cellContent = cell?.icon ? (
                      <>
                        <span className="mr-1">{cell.icon}</span>
                        {cellTextNode}
                      </>
                    ) : (
                      cellTextNode
                    );
                    const cellTitle = cell?.comment
                      ? `${cell.comment}\n${cell.formula ?? cell.text ?? ""}`
                      : (cell?.formula ?? cell?.text);
                    return (
                      <td
                        key={key}
                        data-cell={key}
                        style={cellTdStyle}
                        data-xlsx-match={isMatch ? "true" : undefined}
                        data-range={inRange ? "true" : undefined}
                        colSpan={cell?.colSpan}
                        rowSpan={rowSpan}
                        title={cellTitle}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          tableWrapRef.current?.focus();
                          draggingRef.current = true;
                          dragMovedRef.current = false;
                          if (event.shiftKey && selection) {
                            setSelection({
                              anchor: selection.anchor,
                              focus: { r, c },
                            });
                          } else {
                            setSelection({
                              anchor: { r, c },
                              focus: { r, c },
                            });
                          }
                        }}
                        onMouseEnter={() => {
                          if (!draggingRef.current || !selection) return;
                          dragMovedRef.current = true;
                          setSelection({
                            anchor: selection.anchor,
                            focus: { r, c },
                          });
                        }}
                        onClick={(event) => {
                          if (dragMovedRef.current) {
                            dragMovedRef.current = false;
                            return;
                          }
                          if (event.shiftKey && selection) {
                            setSelection({
                              anchor: selection.anchor,
                              focus: { r, c },
                            });
                          } else {
                            setSelection({
                              anchor: { r, c },
                              focus: { r, c },
                            });
                          }
                        }}
                        className={`relative overflow-hidden text-ellipsis whitespace-nowrap border px-2 py-1 cursor-cell
                          ${sheet.showGridLines === false ? "border-transparent" : "border-gray-200"}
                          ${cell?.numeric ? "text-right" : ""}
                          ${
                            isSelected
                              ? "bg-blue-100 ring-1 ring-inset ring-blue-500"
                              : inRange
                                ? "bg-blue-50"
                                : isMatch
                                  ? "bg-amber-100"
                                  : ""
                          }
                        `}
                      >
                        {clipWrapContent ? (
                          <div
                            data-xlsx-clip="true"
                            style={{
                              maxHeight: Math.max(12, (clipHeight ?? 0) - 1),
                              overflow: "hidden",
                            }}
                          >
                            {cellContent}
                          </div>
                        ) : spillWidth > 0 ? (
                          <div
                            data-xlsx-spill="true"
                            style={{
                              width: `calc(100% + ${spillWidth}px)`,
                              minWidth: "100%",
                              overflow: "hidden",
                              whiteSpace: "nowrap",
                              textOverflow: "clip",
                            }}
                          >
                            {cellContent}
                          </div>
                        ) : (
                          cellContent
                        )}
                        {cell?.comment && (
                          <span
                            aria-label={cell.comment}
                            title={cell.comment}
                            className="pointer-events-none absolute right-0 top-0 h-0 w-0 border-l-[6px] border-t-[6px] border-l-transparent border-t-red-500"
                          />
                        )}
                        {filterHeaderRow === r && filterColumnsByCol.has(c) && (
                          <button
                            type="button"
                            data-testid="xlsx-filter-button"
                            data-filter-active={
                              filterColumnHasCriteria(filterColumnsByCol.get(c))
                                ? "true"
                                : undefined
                            }
                            aria-label={t("office.xlsxFilterReadonly", "筛选（只读）")}
                            title={t("office.xlsxFilterReadonly", "筛选（只读）")}
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              setFilterPopup((prev) =>
                                prev && prev.r === r && prev.c === c
                                  ? null
                                  : { r, c },
                              );
                            }}
                            className={`absolute right-0 top-0 z-10 flex h-4 w-4 items-center justify-center rounded-bl border-b border-l text-[9px] leading-none ${
                              filterColumnHasCriteria(
                                filterColumnsByCol.get(c),
                              )
                                ? "border-blue-500 bg-blue-500 text-white"
                                : "border-gray-300 bg-gray-50 text-gray-500 hover:bg-gray-200"
                            }`}
                          >
                            ▾
                          </button>
                        )}
                      </td>
                    );
                  })}
                </tr>
                );
              })}
            </tbody>
          </table>
          {printAreaBox && (
            <div
              data-testid="xlsx-print-area"
              aria-hidden="true"
              className="pointer-events-none absolute border-2 border-dashed border-blue-400/70"
              style={{
                left: printAreaBox.left,
                top: printAreaBox.top,
                width: printAreaBox.width,
                height: printAreaBox.height,
                transform: `scale(${zoom / 100})`,
                transformOrigin: "0 0",
                zIndex: 1,
              }}
            />
          )}
          {overlayItems.length > 0 && (
            <div
              data-testid="xlsx-overlays"
              className="pointer-events-none absolute left-0 top-0"
              style={{
                width: overlayRight,
                height: overlayBottom,
                transform: `scale(${zoom / 100})`,
                transformOrigin: "0 0",
              }}
            >
              {overlayItems.map((item) => {
                if (item.kind === "image") {
                  const image = item.image;
                  if (image.src) {
                    return (
                      <img
                        key={item.key}
                        data-testid="xlsx-image"
                        src={image.src}
                        alt={image.title ?? ""}
                        title={image.title}
                        draggable={false}
                        className="absolute"
                        style={{
                          left: item.left,
                          top: item.top,
                          width: item.width,
                          height: item.height,
                          objectFit: "contain",
                          transform: image.rotation
                            ? `rotate(${image.rotation}deg)`
                            : undefined,
                          transformOrigin: "center center",
                        }}
                      />
                    );
                  }
                  return (
                    <div
                      key={item.key}
                      data-testid="xlsx-image-placeholder"
                      title={image.title}
                      className="absolute flex items-center justify-center overflow-hidden border border-dashed border-amber-400 bg-amber-50/80 px-1 text-center text-[10px] text-amber-700"
                      style={{
                        left: item.left,
                        top: item.top,
                        width: item.width,
                        height: item.height,
                      }}
                    >
                      {t(
                        "office.xlsxImageUnsupported",
                        "{{format}} 图片暂不支持预览",
                        {
                          format: (image.unsupportedFormat ?? "").toUpperCase(),
                        },
                      )}
                    </div>
                  );
                }
                if (item.kind === "shape") {
                  const shape = item.shape;
                  if (shape.geometry === "line") {
                    const width = Math.max(1, item.width);
                    const height = Math.max(1, item.height);
                    const startX = shape.flipH ? width : 0;
                    const startY = shape.flipV ? height : 0;
                    const endX = shape.flipH ? 0 : width;
                    const endY = shape.flipV ? 0 : height;
                    const stroke = shape.line ?? "#111827";
                    const strokeWidth = Math.max(1, shape.lineWidth ?? 1);
                    const angle = Math.atan2(endY - startY, endX - startX);
                    const arrowSize = Math.max(6, strokeWidth * 3);
                    return (
                      <div
                        key={item.key}
                        data-testid="xlsx-shape"
                        data-shape-geometry="line"
                        className="pointer-events-none absolute"
                        style={{
                          left: item.left,
                          top: item.top,
                          width,
                          height,
                          overflow: "visible",
                          transform: shape.rotation
                            ? `rotate(${shape.rotation}deg)`
                            : undefined,
                          transformOrigin: "center center",
                        }}
                      >
                        <svg
                          width={width}
                          height={height}
                          className="block overflow-visible"
                          aria-hidden="true"
                        >
                          <line
                            x1={startX}
                            y1={startY}
                            x2={endX}
                            y2={endY}
                            stroke={stroke}
                            strokeWidth={strokeWidth}
                          />
                          {shape.endArrow && (
                            <polygon
                              points={connectorArrowPoints(
                                endX,
                                endY,
                                angle,
                                arrowSize,
                              )}
                              fill={stroke}
                            />
                          )}
                          {shape.startArrow && (
                            <polygon
                              points={connectorArrowPoints(
                                startX,
                                startY,
                                angle + Math.PI,
                                arrowSize,
                              )}
                              fill={stroke}
                            />
                          )}
                        </svg>
                      </div>
                    );
                  }
                  const borderRadius =
                    shape.geometry === "ellipse"
                      ? "50%"
                      : shape.geometry === "roundRect"
                        ? Math.min(
                            24,
                            Math.max(4, Math.min(item.width, item.height) * 0.16),
                          )
                        : undefined;
                  return (
                    <div
                      key={item.key}
                      data-testid="xlsx-shape"
                      data-shape-geometry={shape.geometry}
                      title={shape.text}
                      className="absolute flex overflow-hidden"
                      style={{
                        left: item.left,
                        top: item.top,
                        width: item.width,
                        height: item.height,
                        backgroundColor: shape.fill,
                        backgroundImage: shape.fillGradient,
                        border: shape.line
                          ? `${Math.max(1, shape.lineWidth ?? 1)}px solid ${shape.line}`
                          : undefined,
                        borderRadius,
                        clipPath: SHAPE_CLIP_PATHS[shape.geometry],
                        justifyContent:
                          shape.align === "left"
                            ? "flex-start"
                            : shape.align === "right"
                              ? "flex-end"
                              : "center",
                        alignItems:
                          shape.verticalAlign === "top"
                            ? "flex-start"
                            : shape.verticalAlign === "bottom"
                              ? "flex-end"
                              : "center",
                        padding: 4,
                        boxSizing: "border-box",
                        transform: shape.rotation
                          ? `rotate(${shape.rotation}deg)`
                          : undefined,
                        transformOrigin: "center center",
                        color: shape.textColor ?? "#111827",
                        fontSize: shape.fontSize ?? 12,
                        fontWeight: shape.bold ? 700 : undefined,
                        fontStyle: shape.italic ? "italic" : undefined,
                        lineHeight: 1.25,
                      }}
                    >
                      {shape.text && (
                        <span
                          className="w-full whitespace-pre-wrap break-words"
                          style={{ textAlign: shape.align ?? "center" }}
                        >
                          {shape.text}
                        </span>
                      )}
                    </div>
                  );
                }
                const chart = item.chart;
                if (!chart.kind) {
                  return (
                    <div
                      key={item.key}
                      data-testid="xlsx-chart-placeholder"
                      title={chart.title}
                      className="absolute flex flex-col items-center justify-center gap-1 overflow-hidden border border-dashed border-amber-400 bg-amber-50/80 px-2 text-center text-[11px] text-amber-700"
                      style={{
                        left: item.left,
                        top: item.top,
                        width: item.width,
                        height: item.height,
                        transform: chart.rotation
                          ? `rotate(${chart.rotation}deg)`
                          : undefined,
                        transformOrigin: "center center",
                      }}
                    >
                      <span className="font-medium">
                        {chart.title ??
                          t("office.xlsxUnsupportedCharts", "部分复杂图表")}
                      </span>
                      <span>
                        {t(
                          "office.xlsxChartUnsupported",
                          "此图表类型暂不支持预览",
                        )}
                        {chart.unsupportedKind
                          ? ` (${chart.unsupportedKind})`
                          : ""}
                      </span>
                    </div>
                  );
                }
                return (
                  <div
                    key={item.key}
                    data-testid="xlsx-chart"
                    data-chart-kind={chart.kind}
                    title={chart.title}
                    className="absolute overflow-hidden"
                    style={{
                      left: item.left,
                      top: item.top,
                      width: item.width,
                      height: item.height,
                      transform: chart.rotation
                        ? `rotate(${chart.rotation}deg)`
                        : undefined,
                      transformOrigin: "center center",
                    }}
                  >
                    <div
                      className="h-full w-full"
                      dangerouslySetInnerHTML={{
                        __html: buildXlsxChartSvg(
                          chart,
                          item.width,
                          item.height,
                        ),
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )}
          {filterPopup && filterHeaderRow >= 0 && (
            <div
              data-testid="xlsx-filter-popup"
              className="absolute z-40 w-56 rounded border border-gray-300 bg-white p-2 text-xs text-gray-700 shadow-lg"
              style={{
                left: Math.min(
                  colEdges[filterPopup.c] ?? rowHeaderWidth,
                  Math.max(0, overlayRight - 240),
                ),
                top:
                  (rowEdges[filterPopup.r] ?? headerHeight) +
                  (sheet.rowHeights[filterPopup.r] ?? defaultRowHeight),
                transform: `scale(${zoom / 100})`,
                transformOrigin: "0 0",
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <div className="mb-1 flex items-center justify-between">
                <span className="font-medium">
                  {t("office.xlsxFilterTitle", "筛选条件（只读）")}
                </span>
                <button
                  type="button"
                  onClick={() => setFilterPopup(null)}
                  aria-label={t("common.close", "关闭")}
                  className="text-gray-400 hover:text-gray-600"
                >
                  ×
                </button>
              </div>
              {filterColumnHasCriteria(filterPopupColumn) ? (
                <div className="space-y-0.5">
                  {filterPopupColumn?.values &&
                  filterPopupColumn.values.length > 0 ? (
                    <div>
                      {t("office.xlsxFilterValues", "可选值：{{values}}", {
                        values: filterPopupColumn.values.join("、"),
                      })}
                    </div>
                  ) : null}
                  {filterPopupColumn?.conditions?.map((condition, index) => (
                    <div key={index}>{filterConditionLabel(condition)}</div>
                  ))}
                </div>
              ) : (
                <div className="text-gray-500">
                  {t("office.xlsxFilterNoCriteria", "未设置筛选条件")}
                </div>
              )}
              <div className="mt-1 border-t border-gray-100 pt-1 text-[10px] text-gray-400">
                {t(
                  "office.xlsxFilterReadonlyHint",
                  "预览为只读模式，不会修改或应用筛选",
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 选区统计（计数 / 求和 / 平均值） */}
      {selection && selectionStats && selectionStats.count > 0 && (
        <div
          data-testid="xlsx-selection-stats"
          className="flex shrink-0 items-center justify-end gap-3 border-t border-gray-200 bg-white px-2 py-1 text-[11px] text-gray-500"
        >
          <span>
            {t("office.xlsxStatsCount", "计数 {{count}}", {
              count: selectionStats.count,
            })}
          </span>
          {selectionStats.numericCount > 0 && (
            <>
              <span>
                {t("office.xlsxStatsSum", "求和 {{sum}}", {
                  sum: formatStatNumber(selectionStats.sum),
                })}
              </span>
              <span>
                {t("office.xlsxStatsAverage", "平均值 {{avg}}", {
                  avg: formatStatNumber(selectionStats.average ?? 0),
                })}
              </span>
            </>
          )}
        </div>
      )}

      {/* 工作表 tab（左右切换按钮 + 横向滚动） */}
      <div className="flex shrink-0 items-center gap-1 border-t border-gray-200 bg-gray-50 px-2 py-1 dark:border-gray-700 dark:bg-gray-900">
        {visibleSheetIndexes.length > 1 && (
          <button
            type="button"
            onClick={() => stepSheet(-1)}
            aria-label={t("office.xlsxPrevSheet", "上一个工作表")}
            title={t("office.xlsxPrevSheet", "上一个工作表")}
            data-testid="xlsx-prev-sheet"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-gray-500 hover:bg-gray-200 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-700"
          >
            ‹
          </button>
        )}
        <div
          ref={tabListRef}
          role="tablist"
          aria-label={t("office.xlsxSheetTabs", "工作表")}
          onWheel={(event) => {
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
              event.currentTarget.scrollLeft += event.deltaY;
            }
          }}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {visibleSheetIndexes.map((index) => {
            const item = sheets[index]!;
            const active = index === effectiveSheetIndex;
            const hiddenStyle = item.hidden
              ? " italic opacity-70"
              : "";
            return (
              <button
                key={`${item.name}-${index}`}
                type="button"
                role="tab"
                aria-selected={active}
                title={
                  item.hidden
                    ? t("office.xlsxHiddenSheet", "隐藏工作表")
                    : undefined
                }
                data-sheet-hidden={item.hidden ? "true" : undefined}
                onClick={() => switchSheet(index)}
                className={`shrink-0 rounded px-2 py-1 text-xs transition-colors${hiddenStyle} ${
                  active
                    ? "bg-white text-blue-600 shadow-sm dark:bg-gray-700 dark:text-blue-300"
                    : "text-gray-600 hover:bg-gray-200 dark:text-gray-400 dark:hover:bg-gray-800"
                }`}
              >
                {item.name}
              </button>
            );
          })}
        </div>
        {hiddenSheetCount > 0 && (
          <button
            type="button"
            data-testid="xlsx-toggle-hidden-sheets"
            aria-pressed={showHidden}
            title={
              showHidden
                ? t("office.xlsxHideHiddenSheets", "收起隐藏工作表")
                : t("office.xlsxShowHiddenSheets", "显示隐藏工作表（{{count}}）", {
                    count: hiddenSheetCount,
                  })
            }
            onClick={() => setShowHidden((value) => !value)}
            className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-gray-500 hover:bg-gray-200 dark:text-gray-400 dark:hover:bg-gray-700"
          >
            {showHidden
              ? t("office.xlsxHideHiddenSheets", "收起隐藏工作表")
              : t("office.xlsxShowHiddenSheets", "显示隐藏工作表（{{count}}）", {
                  count: hiddenSheetCount,
                })}
          </button>
        )}
        {visibleSheetIndexes.length > 1 && (
          <button
            type="button"
            onClick={() => stepSheet(1)}
            aria-label={t("office.xlsxNextSheet", "下一个工作表")}
            title={t("office.xlsxNextSheet", "下一个工作表")}
            data-testid="xlsx-next-sheet"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-gray-500 hover:bg-gray-200 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-700"
          >
            ›
          </button>
        )}
      </div>
    </div>
  );
}

