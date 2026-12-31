/**
 * XlsxRenderer 的 JSX 视图层（自 XlsxRenderer.tsx 拆出，保持单文件 <2000 行门禁）。
 * 仅负责渲染，状态与派生计算仍由 XlsxRenderer 持有并通过 props 传入。
 */
import type { XlsxRendererViewState } from "./XlsxRenderer";

export function XlsxRendererView({ state }: { state: XlsxRendererViewState }) {
  const {
    t,
    inlineEdit,
    startCellInlineEdit,
    setInlineEditValue,
    commitCellInlineEdit,
    cancelCellInlineEdit,
    nameBoxEditing,
    nameBoxValue,
    setNameBoxValue,
    jumpToNameBox,
    setNameBoxEditing,
    address,
    formulaText,
    selection,
    isOfficePreview,
    handleAskAiSelection,
    handleEditAiSelection,
    composerRefs,
    OFFICE_CONTEXT_MAX_REFS,
    copyResult,
    formulaWithoutResultCount,
    formulaWarningOpen,
    setFormulaWarningOpen,
    formulaWarningHint,
    handleCopy,
    searchOpen,
    closeSearch,
    setSearchOpen,
    searchInputRef,
    searchQuery,
    setSearchQuery,
    stepMatch,
    SearchOptionToggles,
    searchOptions,
    setSearchOptions,
    hasValidSearchPattern,
    searchMatches,
    currentMatchIndex,
    otherSheetMatches,
    setActiveSheet,
    setSelection,
    sheet,
    unsupportedNotice,
    printSetupText,
    tableWrapRef,
    handleKeyDown,
    setScrollViewport,
    totalWidth,
    zoom,
    rowHeaderWidth,
    isColHidden,
    selectAll,
    colRenderList,
    selectColumn,
    freezeCols,
    frozenColLefts,
    rangeBounds,
    columnLabel,
    colOutlineAnchors,
    toggleOutlineGroup,
    rowRenderList,
    isRowHidden,
    customRowHeights,
    freezeRows,
    defaultRowHeight,
    selectRow,
    headerHeight,
    frozenRowTops,
    rowOutlineAnchors,
    coveredSet,
    selected,
    matchKeys,
    buildCellInlineStyle,
    visibleRowSpan,
    resolveXlsxTextSpillWidth,
    draggingRef,
    dragMovedRef,
    filterHeaderRow,
    filterColumnsByCol,
    filterColumnHasCriteria,
    setFilterPopup,
    printAreaBox,
    overlayItems,
    overlayRight,
    overlayBottom,
    connectorArrowPoints,
    SHAPE_CLIP_PATHS,
    buildXlsxChartSvg,
    filterPopup,
    colEdges,
    rowEdges,
    filterPopupColumn,
    filterConditionLabel,
    selectionStats,
    formatStatNumber,
    visibleSheetIndexes,
    stepSheet,
    tabListRef,
    sheets,
    effectiveSheetIndex,
    switchSheet,
    hiddenSheetCount,
    showHidden,
    setShowHidden,
  } = state;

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
        {selection && isOfficePreview && (
          <button
            type="button"
            data-testid="xlsx-ask-ai-edit"
            onClick={handleEditAiSelection}
            disabled={composerRefs.length >= OFFICE_CONTEXT_MAX_REFS}
            title={t("office.xlsxEditSelection", "让 AI 修改选区")}
            className="shrink-0 rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-600 hover:bg-indigo-100 disabled:opacity-40 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300"
          >
            {t("office.xlsxEditSelection", "让 AI 修改")}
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

      {inlineEdit?.error && (
        <div
          role="alert"
          data-testid="xlsx-inline-edit-error"
          className="shrink-0 border-b border-red-200 bg-red-50 px-2 py-1 text-[11px] text-red-600 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300"
        >
          {inlineEdit.error}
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
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          if (isOfficePreview) {
                            startCellInlineEdit(r, c);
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
                        {inlineEdit &&
                        inlineEdit.r === r &&
                        inlineEdit.c === c ? (
                          <input
                            data-testid="xlsx-inline-editor"
                            autoFocus
                            value={inlineEdit.value}
                            disabled={inlineEdit.busy}
                            aria-label={t("office.xlsxInlineEdit", "编辑单元格")}
                            onChange={(event) =>
                              setInlineEditValue(event.target.value)
                            }
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={(event) => event.stopPropagation()}
                            onDoubleClick={(event) => event.stopPropagation()}
                            onKeyDown={(event) => {
                              event.stopPropagation();
                              if (event.key === "Enter") {
                                event.preventDefault();
                                void commitCellInlineEdit();
                              } else if (event.key === "Escape") {
                                event.preventDefault();
                                cancelCellInlineEdit();
                              }
                            }}
                            className="absolute inset-0 z-20 h-full w-full rounded border border-blue-500 bg-white px-1 text-xs text-gray-800 outline-none dark:bg-neutral-800 dark:text-gray-100"
                          />
                        ) : clipWrapContent ? (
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
