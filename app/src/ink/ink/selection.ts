/**
 * Text selection state for fullscreen mode.
 *
 * Tracks a linear selection in screen-buffer coordinates (0-indexed col/row).
 * Selection is line-based: cells from (startCol, startRow) through
 * (endCol, endRow) inclusive, wrapping across line boundaries. This matches
 * terminal-native selection behavior (not rectangular/block).
 *
 * The selection is stored as ANCHOR (where the drag started) + FOCUS (where
 * the cursor is now). The rendered highlight normalizes to start ≤ end.
 */

import { clamp } from './layout/geometry.js';
import type { Screen, StylePool } from './screen.js';
import { CellWidth, cellAt, cellAtIndex, setCellStyleId } from './screen.js';

export function createSelectionState(): SelectionState {
  return {
    anchor: null,
    focus: null,
    isDragging: false,
    anchorSpan: null,
    scrolledOffAbove: [],
    scrolledOffBelow: [],
    scrolledOffAboveSW: [],
    scrolledOffBelowSW: [],
    lastPressHadAlt: false,
  };
}

export function startSelection(
  s: SelectionState,
  col: number,
  row: number
): void {
  s.anchor = { col, row };
  // Focus is not set until the first drag motion. A click-release with no
  // drag leaves focus null → hasSelection/selectionBounds return false/null
  // via the `!s.focus` check, so a bare click never highlights a cell.
  s.focus = null;
  s.isDragging = true;
  s.anchorSpan = null;
  s.scrolledOffAbove = [];
  s.scrolledOffBelow = [];
  s.scrolledOffAboveSW = [];
  s.scrolledOffBelowSW = [];
  s.virtualAnchorRow = undefined;
  s.virtualFocusRow = undefined;
  s.lastPressHadAlt = false;
}

export function updateSelection(
  s: SelectionState,
  col: number,
  row: number
): void {
  if (!s.isDragging) return;
  // First motion at the same cell as anchor is a no-op. Terminals in mode
  // 1002 can fire a drag event at the anchor cell (sub-pixel tremor, or a
  // motion-release pair). Setting focus here would turn a bare click into
  // a 1-cell selection and clobber the clipboard via useCopyOnSelect. Once
  // focus is set (real drag), we track normally including back to anchor.
  if (!s.focus && s.anchor && s.anchor.col === col && s.anchor.row === row)
    return;
  s.focus = { col, row };
}

export function finishSelection(s: SelectionState): void {
  s.isDragging = false;
  // Keep anchor/focus so highlight stays visible and text can be copied.
  // Clear via clearSelection() on Esc or after copy.
}

// Unicode-aware word character matcher: letters (any script), digits,
// and the punctuation set iTerm2 treats as word-part by default.
// Matching iTerm2's default means double-clicking a path like
// `/usr/bin/bash` or `~/.pyapp/config.json` selects the whole thing,
// which is the muscle memory most macOS terminal users have.
// iTerm2 default "characters considered part of a word": /-+\~_.
const WORD_CHAR = /[\p{L}\p{N}_/.\-+~\\]/u;

/**
 * Character class for double-click word-expansion. Cells with the same
 * class as the clicked cell are included in the selection; a class change
 * is a boundary. Matches typical terminal-emulator behavior (iTerm2 etc.):
 * double-click on `foo` selects `foo`, on `->` selects `->`, on spaces
 * selects the whitespace run.
 */
function charClass(c: string): 0 | 1 | 2 {
  if (c === ' ' || c === '') return 0;
  if (WORD_CHAR.test(c)) return 1;
  return 2;
}

/**
 * Find the bounds of the same-class character run at (col, row). Returns
 * null if the click is out of bounds or lands on a noSelect cell. Used by
 * selectWordAt (initial double-click) and extendWordSelection (drag).
 */
function wordBoundsAt(
  screen: Screen,
  col: number,
  row: number
): { lo: number; hi: number } | null {
  if (row < 0 || row >= screen.height) return null;
  const width = screen.width;
  const noSelect = screen.noSelect;
  const rowOff = row * width;

  // If the click landed on the spacer tail of a wide char, step back to
  // the head so the class check sees the actual grapheme.
  let c = col;
  if (c > 0) {
    const cell = cellAt(screen, c, row);
    if (cell && cell.width === CellWidth.SpacerTail) c -= 1;
  }
  if (c < 0 || c >= width || noSelect[rowOff + c] === 1) return null;

  const startCell = cellAt(screen, c, row);
  if (!startCell) return null;
  const cls = charClass(startCell.char);

  // Expand left: include cells of the same class, stop at noSelect or
  // class change. SpacerTail cells are stepped over (the wide-char head
  // at the preceding column determines the class).
  let lo = c;
  while (lo > 0) {
    const prev = lo - 1;
    if (noSelect[rowOff + prev] === 1) break;
    const pc = cellAt(screen, prev, row);
    if (!pc) break;
    if (pc.width === CellWidth.SpacerTail) {
      // Step over the spacer to the wide-char head
      if (prev === 0 || noSelect[rowOff + prev - 1] === 1) break;
      const head = cellAt(screen, prev - 1, row);
      if (!head || charClass(head.char) !== cls) break;
      lo = prev - 1;
      continue;
    }
    if (charClass(pc.char) !== cls) break;
    lo = prev;
  }

  // Expand right: same logic, skipping spacer tails.
  let hi = c;
  while (hi < width - 1) {
    const next = hi + 1;
    if (noSelect[rowOff + next] === 1) break;
    const nc = cellAt(screen, next, row);
    if (!nc) break;
    if (nc.width === CellWidth.SpacerTail) {
      // Include the spacer tail in the selection range (it belongs to
      // the wide char at hi) and continue past it.
      hi = next;
      continue;
    }
    if (charClass(nc.char) !== cls) break;
    hi = next;
  }

  return { lo, hi };
}

/** -1 if a < b, 1 if a > b, 0 if equal (reading order: row then col). */
export function selectWordAt(
  s: SelectionState,
  screen: Screen,
  col: number,
  row: number
): void {
  const b = wordBoundsAt(screen, col, row);
  if (!b) return;
  const lo = { col: b.lo, row };
  const hi = { col: b.hi, row };
  s.anchor = lo;
  s.focus = hi;
  s.isDragging = true;
  s.anchorSpan = { lo, hi, kind: 'word' };
}

// Printable ASCII minus terminal URL delimiters. Restricting to single-
// codeunit ASCII keeps cell-count === string-index, so the column-span
// check below is exact (no wide-char/grapheme drift).
const URL_BOUNDARY = new Set([...'<>"\'` ']);
function isUrlChar(c: string): boolean {
  if (c.length !== 1) return false;
  const code = c.charCodeAt(0);
  return code >= 0x21 && code <= 0x7e && !URL_BOUNDARY.has(c);
}

/**
 * Scan the screen buffer for a plain-text URL at (col, row). Mirrors the
 * terminal's native Cmd+Click URL detection, which fullscreen mode's mouse
 * tracking intercepts. Called from getHyperlinkAt as a fallback when the
 * cell has no OSC 8 hyperlink.
 */
export function findPlainTextUrlAt(
  screen: Screen,
  col: number,
  row: number
): string | undefined {
  if (row < 0 || row >= screen.height) return undefined;
  const width = screen.width;
  const noSelect = screen.noSelect;
  const rowOff = row * width;

  let c = col;
  if (c > 0) {
    const cell = cellAt(screen, c, row);
    if (cell && cell.width === CellWidth.SpacerTail) c -= 1;
  }
  if (c < 0 || c >= width || noSelect[rowOff + c] === 1) return undefined;

  const startCell = cellAt(screen, c, row);
  if (!startCell || !isUrlChar(startCell.char)) return undefined;

  // Expand left/right to the bounds of the URL-char run. URLs are ASCII
  // (CellWidth.Narrow, 1 codeunit), so hitting a non-ASCII/wide/spacer
  // cell is a boundary — no need to step over spacers like wordBoundsAt.
  let lo = c;
  while (lo > 0) {
    const prev = lo - 1;
    if (noSelect[rowOff + prev] === 1) break;
    const pc = cellAt(screen, prev, row);
    if (!pc || pc.width !== CellWidth.Narrow || !isUrlChar(pc.char)) break;
    lo = prev;
  }
  let hi = c;
  while (hi < width - 1) {
    const next = hi + 1;
    if (noSelect[rowOff + next] === 1) break;
    const nc = cellAt(screen, next, row);
    if (!nc || nc.width !== CellWidth.Narrow || !isUrlChar(nc.char)) break;
    hi = next;
  }

  let token = '';
  for (let i = lo; i <= hi; i++) token += cellAt(screen, i, row)!.char;

  // 1 cell = 1 char across [lo, hi] (ASCII-only run), so string index =
  // column offset. Find the last scheme anchor at or before the click —
  // a run like `https://a.com,https://b.com` has two, and clicking the
  // second should return the second URL, not the greedy match of both.
  const clickIdx = c - lo;
  const schemeRe = /(?:https?|file):\/\//g;
  let urlStart = -1;
  let urlEnd = token.length;
  for (let m; (m = schemeRe.exec(token)); ) {
    if (m.index > clickIdx) {
      urlEnd = m.index;
      break;
    }
    urlStart = m.index;
  }
  if (urlStart < 0) return undefined;
  let url = token.slice(urlStart, urlEnd);

  // Strip trailing sentence punctuation. For closers () ] }, only strip
  // if unbalanced — `/wiki/Foo_(bar)` keeps `)`, `/arr[0]` keeps `]`.
  const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  while (url.length > 0) {
    const last = url.at(-1)!;
    if ('.,;:!?'.includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    const opener = OPENER[last];
    if (!opener) break;
    let opens = 0;
    let closes = 0;
    for (let i = 0; i < url.length; i++) {
      const ch = url.charAt(i);
      if (ch === opener) opens++;
      else if (ch === last) closes++;
    }
    if (closes > opens) url = url.slice(0, -1);
    else break;
  }

  // urlStart already guarantees click >= URL start; check right edge.
  if (clickIdx >= urlStart + url.length) return undefined;

  return url;
}

/**
 * Select the entire row. Sets isDragging=true and anchorSpan so a
 * subsequent drag extends the selection line-by-line. The anchor/focus
 * span from col 0 to width-1; getSelectedText handles noSelect skipping
 * and trailing-whitespace trimming so the copied text is just the visible
 * line content.
 */
export function selectLineAt(
  s: SelectionState,
  screen: Screen,
  row: number
): void {
  if (row < 0 || row >= screen.height) return;
  const lo = { col: 0, row };
  const hi = { col: screen.width - 1, row };
  s.anchor = lo;
  s.focus = hi;
  s.isDragging = true;
  s.anchorSpan = { lo, hi, kind: 'line' };
}

/**
 * Extend a word/line-mode selection to the word/line at (col, row). The
 * anchor span (the original multi-clicked word/line) stays selected; the
 * selection grows from that span to the word/line at the current mouse
 * position. Word mode falls back to the raw cell when the mouse is over a
 * noSelect cell or out of bounds, so dragging into gutters still extends.
 */
export function extendSelection(
  s: SelectionState,
  screen: Screen,
  col: number,
  row: number
): void {
  if (!s.isDragging || !s.anchorSpan) return;
  const span = s.anchorSpan;
  let mLo: Point;
  let mHi: Point;
  if (span.kind === 'word') {
    const b = wordBoundsAt(screen, col, row);
    mLo = { col: b ? b.lo : col, row };
    mHi = { col: b ? b.hi : col, row };
  } else {
    const r = clamp(row, 0, screen.height - 1);
    mLo = { col: 0, row: r };
    mHi = { col: screen.width - 1, row: r };
  }
  if (comparePoints(mHi, span.lo) < 0) {
    // Mouse target ends before anchor span: extend backward.
    s.anchor = span.hi;
    s.focus = mLo;
  } else if (comparePoints(mLo, span.hi) > 0) {
    // Mouse target starts after anchor span: extend forward.
    s.anchor = span.lo;
    s.focus = mHi;
  } else {
    // Mouse overlaps the anchor span: just select the anchor span.
    s.anchor = span.lo;
    s.focus = span.hi;
  }
}
import {
  comparePoints,
  type Point,
  type SelectionState,
} from './selection-movement';
export type { SelectionState, FocusMove } from './selection-movement';
export {
  moveFocus,
  clearSelection,
  shiftSelection,
  shiftAnchor,
  shiftSelectionForFollow,
  hasSelection,
  selectionBounds,
  isCellSelected,
  getSelectedText,
  captureScrolledRows,
  applySelectionOverlay,
} from './selection-movement';
