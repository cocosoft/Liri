/**
 * render-node-to-output 状态/辅助函数（P3-3 #1824/#1829 自 render-node-to-output.ts 抽出）
 */
import indentString from 'indent-string';
import { applyTextStyles } from './colorize.js';
import type { DOMElement } from './dom.js';
import getMaxWidth from './get-max-width.js';
import type { Rectangle } from './layout/geometry.js';
import { LayoutDisplay, LayoutEdge, type LayoutNode } from './layout/node.js';
import { nodeCache, pendingClears } from './node-cache.js';
import type Output from './output.js';
import renderBorder from './render-border.js';
import type { Screen } from './screen.js';
import {
  type StyledSegment,
  squashTextNodesToSegments,
} from './squash-text-nodes.js';
import type { Color } from './style-types.js';
import { configManager } from '@openliri/infra/config';
import { isXtermJs } from './terminal.js';
import { widestLine } from './widest-line.js';
import wrapText from './wrap-text.js';

export type RenderNodeOptions = {
  offsetX?: number;
  offsetY?: number;
  prevScreen: Screen | undefined;
  skipSelfBlit?: boolean;
  inheritedBackgroundColor?: Color;
};
export type RenderNodeFn = (
  node: DOMElement,
  output: Output,
  options: RenderNodeOptions
) => void;
export type RenderChildrenFn = (
  node: DOMElement,
  output: Output,
  offsetX: number,
  offsetY: number,
  hasRemovedChild: boolean,
  prevScreen: Screen | undefined,
  inheritedBackgroundColor: Color | undefined
) => void;

export const renderState = {
  layoutShifted: false,
  scrollHint: null as ScrollHint | null,
  absoluteRectsPrev: [] as Rectangle[],
  absoluteRectsCur: [] as Rectangle[],
  scrollDrainNode: null as DOMElement | null,
  followScroll: null as FollowScroll | null,
};

// Matches detectXtermJsWheel() in ScrollKeybindingHandler.tsx — the curve
// and drain must agree on terminal detection. TERM_PROGRAM check is the sync
// fallback; isXtermJs() is the authoritative XTVERSION-probe result.
export function isXtermJsHost(): boolean {
  return configManager.env('TERM_PROGRAM') === 'vscode' || isXtermJs();
}

// Per-frame scratch: set when any node's yoga position/size differs from
// its cached value, or a child was removed. Read by ink.tsx to decide
// whether the full-damage sledgehammer (PR #20120) is needed this frame.
// Applies on both alt-screen and main-screen. Steady-state frames
// (spinner tick, clock tick, text append into a fixed-height box) don't
// shift layout → narrow damage bounds → O(changed cells) diff instead of
// O(rows×cols).

export function resetLayoutShifted(): void {
  renderState.layoutShifted = false;
}

export function didLayoutShift(): boolean {
  return renderState.layoutShifted;
}

// DECSTBM scroll optimization hint. When a ScrollBox's scrollTop changes
// between frames (and nothing else moved), log-update.ts can emit a
// hardware scroll (DECSTBM + SU/SD) instead of rewriting the whole
// viewport. top/bottom are 0-indexed inclusive screen rows; delta > 0 =
// content moved up (scrollTop increased, CSI n S).
export type ScrollHint = { top: number; bottom: number; delta: number };

// Rects of position:absolute nodes from the PREVIOUS frame, used by
// ScrollBox's blit+shift third-pass repair (see usage site). Recorded at
// three paths — full-render nodeCache.set, node-level blit early-return,
// blitEscapingAbsoluteDescendants — so clean-overlay consecutive scrolls
// still have the rect.

export function resetScrollHint(): void {
  renderState.scrollHint = null;
  renderState.absoluteRectsPrev = renderState.absoluteRectsCur;
  renderState.absoluteRectsCur = [];
}

export function getScrollHint(): ScrollHint | null {
  return renderState.scrollHint;
}

// The ScrollBox DOM node (if any) with pendingScrollDelta left after this
// frame's drain. renderer.ts calls markDirty(it) post-render so the NEXT
// frame's root blit check fails and we descend to continue draining.
// Without this, after the scrollbox's dirty flag is cleared (line ~721),
// the next frame blits root and never reaches the scrollbox — drain stalls.

export function resetScrollDrainNode(): void {
  renderState.scrollDrainNode = null;
}

export function getScrollDrainNode(): DOMElement | null {
  return renderState.scrollDrainNode;
}

// At-bottom follow scroll event this frame. When streaming content
// triggers scrollTop = maxScroll, the ScrollBox records the delta +
// viewport bounds here. ink.tsx consumes it post-render to translate any active
// text selection by -delta so the highlight stays anchored to the TEXT
// (native terminal behavior — the selection walks up the screen as content
// scrolls, eventually clipping at the top). The frontFrame screen buffer
// still holds the old content at that point — captureScrolledRows reads
// from it before the front/back swap to preserve the text for copy.
export type FollowScroll = {
  delta: number;
  viewportTop: number;
  viewportBottom: number;
};

export function consumeFollowScroll(): FollowScroll | null {
  const f = renderState.followScroll;
  renderState.followScroll = null;
  return f;
}

// ── Native terminal drain (iTerm2/Ghostty/etc. — proportional events) ──
// Minimum rows applied per frame. Above this, drain is proportional (~3/4
// of remaining) so big bursts catch up in log₄ frames while the tail
// decelerates smoothly. Hard cap is innerHeight-1 so DECSTBM hint fires.
export const SCROLL_MIN_PER_FRAME = 4;

// ── xterm.js (VS Code) smooth drain ──
// Low pending (≤5) drains ALL in one frame — slow wheel clicks should be
// instant (click → visible jump → done), not micro-stutter 1-row frames.
// Higher pending drains at a small fixed step so fast-scroll animation
// stays smooth (no big jumps). Pending >MAX snaps excess.
export const SCROLL_INSTANT_THRESHOLD = 5; // ≤ this: drain all at once
export const SCROLL_HIGH_PENDING = 12; // threshold for HIGH step
export const SCROLL_STEP_MED = 2; // pending (INSTANT, HIGH): catch-up
export const SCROLL_STEP_HIGH = 3; // pending ≥ HIGH: fast flick
export const SCROLL_MAX_PENDING = 30; // snap excess beyond this

// xterm.js adaptive drain. Returns rows applied; mutates pendingScrollDelta.
export function drainAdaptive(
  node: DOMElement,
  pending: number,
  innerHeight: number
): number {
  const sign = pending > 0 ? 1 : -1;
  let abs = Math.abs(pending);
  let applied = 0;
  // Snap excess beyond animation window so big flicks don't coast.
  if (abs > SCROLL_MAX_PENDING) {
    applied += sign * (abs - SCROLL_MAX_PENDING);
    abs = SCROLL_MAX_PENDING;
  }
  // ≤5: drain all (slow click = instant). Above: small fixed step.
  const step =
    abs <= SCROLL_INSTANT_THRESHOLD
      ? abs
      : abs < SCROLL_HIGH_PENDING
        ? SCROLL_STEP_MED
        : SCROLL_STEP_HIGH;
  applied += sign * step;
  const rem = abs - step;
  // Cap total at innerHeight-1 so DECSTBM blit+shift fast path fires
  // (matches drainProportional). Excess stays in pendingScrollDelta.
  const cap = Math.max(1, innerHeight - 1);
  const totalAbs = Math.abs(applied);
  if (totalAbs > cap) {
    const excess = totalAbs - cap;
    node.pendingScrollDelta = sign * (rem + excess);
    return sign * cap;
  }
  node.pendingScrollDelta = rem > 0 ? sign * rem : undefined;
  return applied;
}

// Native proportional drain. step = max(MIN, floor(abs*3/4)), capped at
// innerHeight-1 so DECSTBM + blit+shift fast path fire.
export function drainProportional(
  node: DOMElement,
  pending: number,
  innerHeight: number
): number {
  const abs = Math.abs(pending);
  const cap = Math.max(1, innerHeight - 1);
  const step = Math.min(cap, Math.max(SCROLL_MIN_PER_FRAME, (abs * 3) >> 2));
  if (abs <= step) {
    node.pendingScrollDelta = undefined;
    return pending;
  }
  const applied = pending > 0 ? step : -step;
  node.pendingScrollDelta = pending - applied;
  return applied;
}

// OSC 8 hyperlink escape sequences. Empty params (;;) — ansi-tokenize only
// recognizes this exact prefix. The id= param (for grouping wrapped lines)
// is added at terminal-output time in termio/osc.ts link().
export const OSC = '\u001B]';
export const BEL = '\u0007';

export function wrapWithOsc8Link(text: string, url: string): string {
  return `${OSC}8;;${url}${BEL}${text}${OSC}8;;${BEL}`;
}

/**
 * Build a mapping from each character position in the plain text to its segment index.
 * Returns an array where charToSegment[i] is the segment index for character i.
 */
export function buildCharToSegmentMap(segments: StyledSegment[]): number[] {
  const map: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const len = segments[i]!.text.length;
    for (let j = 0; j < len; j++) {
      map.push(i);
    }
  }
  return map;
}

/**
 * Apply styles to wrapped text by mapping each character back to its original segment.
 * This preserves per-segment styles even when text wraps across lines.
 *
 * @param trimEnabled - Whether whitespace trimming is enabled (wrap-trim mode).
 *   When true, we skip whitespace in the original that was trimmed from the output.
 *   When false (wrap mode), all whitespace is preserved so no skipping is needed.
 */
export function applyStylesToWrappedText(
  wrappedPlain: string,
  segments: StyledSegment[],
  charToSegment: number[],
  originalPlain: string,
  trimEnabled: boolean = false
): string {
  const lines = wrappedPlain.split('\n');
  const resultLines: string[] = [];

  let charIndex = 0;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;

    // In trim mode, skip leading whitespace that was trimmed from this line.
    // Only skip if the original has whitespace but the output line doesn't start
    // with whitespace (meaning it was trimmed). If both have whitespace, the
    // whitespace was preserved and we shouldn't skip.
    if (trimEnabled && line.length > 0) {
      const lineStartsWithWhitespace = /\s/.test(line[0]!);
      const originalHasWhitespace =
        charIndex < originalPlain.length &&
        /\s/.test(originalPlain[charIndex]!);

      // Only skip if original has whitespace but line doesn't
      if (originalHasWhitespace && !lineStartsWithWhitespace) {
        while (
          charIndex < originalPlain.length &&
          /\s/.test(originalPlain[charIndex]!)
        ) {
          charIndex++;
        }
      }
    }

    let styledLine = '';
    let runStart = 0;
    let runSegmentIndex = charToSegment[charIndex] ?? 0;

    for (let i = 0; i < line.length; i++) {
      const currentSegmentIndex = charToSegment[charIndex] ?? runSegmentIndex;

      if (currentSegmentIndex !== runSegmentIndex) {
        // Flush the current run
        const runText = line.slice(runStart, i);
        const segment = segments[runSegmentIndex];
        if (segment) {
          let styled = applyTextStyles(runText, segment.styles);
          if (segment.hyperlink) {
            styled = wrapWithOsc8Link(styled, segment.hyperlink);
          }
          styledLine += styled;
        } else {
          styledLine += runText;
        }
        runStart = i;
        runSegmentIndex = currentSegmentIndex;
      }

      charIndex++;
    }

    // Flush the final run
    const runText = line.slice(runStart);
    const segment = segments[runSegmentIndex];
    if (segment) {
      let styled = applyTextStyles(runText, segment.styles);
      if (segment.hyperlink) {
        styled = wrapWithOsc8Link(styled, segment.hyperlink);
      }
      styledLine += styled;
    } else {
      styledLine += runText;
    }

    resultLines.push(styledLine);

    // Skip newline character in original that corresponds to this line break.
    // This is needed when the original text contains actual newlines (not just
    // wrapping-inserted newlines). Without this, charIndex gets out of sync
    // because the newline is in originalPlain/charToSegment but not in the
    // split lines.
    if (charIndex < originalPlain.length && originalPlain[charIndex] === '\n') {
      charIndex++;
    }

    // In trim mode, skip whitespace that was replaced by newline when wrapping.
    // We skip whitespace in the original until we reach a character that matches
    // the first character of the next line. This handles cases like:
    // - "AB   \tD" wrapped to "AB\n\tD" - skip spaces until we hit the tab
    // In non-trim mode, whitespace is preserved so no skipping is needed.
    if (trimEnabled && lineIdx < lines.length - 1) {
      const nextLine = lines[lineIdx + 1]!;
      const nextLineFirstChar = nextLine.length > 0 ? nextLine[0] : null;

      // Skip whitespace until we hit a char that matches the next line's first char
      while (
        charIndex < originalPlain.length &&
        /\s/.test(originalPlain[charIndex]!)
      ) {
        // Stop if we found the character that starts the next line
        if (
          nextLineFirstChar !== null &&
          originalPlain[charIndex] === nextLineFirstChar
        ) {
          break;
        }
        charIndex++;
      }
    }
  }

  return resultLines.join('\n');
}

/**
 * Wrap text and record which output lines are soft-wrap continuations
 * (i.e. the `\n` before them was inserted by word-wrap, not in the
 * source). wrapAnsi already processes each input line independently, so
 * wrapping per-input-line here gives identical output to a single
 * whole-string wrap while letting us mark per-piece provenance.
 * Truncate modes never add newlines (cli-truncate is whole-string) so
 * they fall through with softWrap undefined — no tracking, no behavior
 * change from the pre-softWrap path.
 */
export function wrapWithSoftWrap(
  plainText: string,
  maxWidth: number,
  textWrap: Parameters<typeof wrapText>[2]
): { wrapped: string; softWrap: boolean[] | undefined } {
  if (textWrap !== 'wrap' && textWrap !== 'wrap-trim') {
    return {
      wrapped: wrapText(plainText, maxWidth, textWrap),
      softWrap: undefined,
    };
  }
  const origLines = plainText.split('\n');
  const outLines: string[] = [];
  const softWrap: boolean[] = [];
  for (const orig of origLines) {
    const pieces = wrapText(orig, maxWidth, textWrap).split('\n');
    for (let i = 0; i < pieces.length; i++) {
      outLines.push(pieces[i]!);
      softWrap.push(i > 0);
    }
  }
  return { wrapped: outLines.join('\n'), softWrap };
}

// If parent container is `<Box>`, text nodes will be treated as separate nodes in
// the tree and will have their own coordinates in the layout.
// To ensure text nodes are aligned correctly, take X and Y of the first text node
// and use it as offset for the rest of the nodes
// Only first node is taken into account, because other text nodes can't have margin or padding,
// so their coordinates will be relative to the first node anyway
export function applyPaddingToText(
  node: DOMElement,
  text: string,
  softWrap?: boolean[]
): string {
  const yogaNode = node.childNodes[0]?.yogaNode;

  if (yogaNode) {
    const offsetX = yogaNode.getComputedLeft();
    const offsetY = yogaNode.getComputedTop();
    text = '\n'.repeat(offsetY) + indentString(text, offsetX);
    if (softWrap && offsetY > 0) {
      // Prepend `false` for each padding line so indices stay aligned
      // with text.split('\n'). Mutate in place — caller owns the array.
      softWrap.unshift(...Array<boolean>(offsetY).fill(false));
    }
  }

  return text;
}

// After nodes are laid out, render each to output object, which later gets rendered to terminal

export function clipsBothAxes(node: DOMElement): boolean {
  const ox = node.style.overflowX ?? node.style.overflow;
  const oy = node.style.overflowY ?? node.style.overflow;
  return (
    (ox === 'hidden' || ox === 'scroll') && (oy === 'hidden' || oy === 'scroll')
  );
}

// When Yoga squeezes a box to h=0, the ghost only happens if a sibling
// lands at the same computed top — then both write to that row and the
// shorter content leaves the longer's tail visible. Yoga's pixel-grid
// rounding can give h=0 while still advancing the next sibling's top
// (HelpV2's third shortcuts column), so h=0 alone isn't sufficient.
export function siblingSharesY(
  node: DOMElement,
  yogaNode: LayoutNode
): boolean {
  const parent = node.parentNode;
  if (!parent) return false;
  const myTop = yogaNode.getComputedTop();
  const siblings = parent.childNodes;
  const idx = siblings.indexOf(node);
  for (let i = idx + 1; i < siblings.length; i++) {
    const sib = (siblings[i] as DOMElement).yogaNode;
    if (!sib) continue;
    return sib.getComputedTop() === myTop;
  }
  // No next sibling with a yoga node — check previous. A run of h=0 boxes
  // at the tail would all share y with each other.
  for (let i = idx - 1; i >= 0; i--) {
    const sib = (siblings[i] as DOMElement).yogaNode;
    if (!sib) continue;
    return sib.getComputedTop() === myTop;
  }
  return false;
}

// When a node blits, its absolute-positioned descendants that paint outside
// the node's layout bounds are NOT covered by the blit (which only copies
// the node's own rect). If a dirty sibling re-rendered and overwrote those
// cells, we must re-blit them from prevScreen so the overlays survive.
// Example: PromptInputFooter's slash menu uses position='absolute' bottom='100%'
// to float above the prompt; a spinner tick in the ScrollBox above re-renders
// and overwrites those cells. Without this, the menu vanishes on the next frame.
export function blitEscapingAbsoluteDescendants(
  node: DOMElement,
  output: Output,
  prevScreen: Screen,
  px: number,
  py: number,
  pw: number,
  ph: number
): void {
  const pr = px + pw;
  const pb = py + ph;
  for (const child of node.childNodes) {
    if (child.nodeName === '#text') continue;
    const elem = child as DOMElement;
    if (elem.style.position === 'absolute') {
      const cached = nodeCache.get(elem);
      if (cached) {
        renderState.absoluteRectsCur.push(cached);
        const cx = Math.floor(cached.x);
        const cy = Math.floor(cached.y);
        const cw = Math.floor(cached.width);
        const ch = Math.floor(cached.height);
        // Only blit rects that extend outside the parent's layout bounds —
        // cells within the parent rect are already covered by the parent blit.
        if (cx < px || cy < py || cx + cw > pr || cy + ch > pb) {
          output.blit(prevScreen, cx, cy, cw, ch);
        }
      }
    }
    // Recurse — absolute descendants can be nested arbitrarily deep
    blitEscapingAbsoluteDescendants(elem, output, prevScreen, px, py, pw, ph);
  }
}

// Render children of a scroll container with viewport culling.
// scrollTopY..scrollBottomY are the visible window in CHILD-LOCAL Yoga coords
// (i.e. what getComputedTop() returns). Children entirely outside this window
// are skipped; their nodeCache entry is deleted so if they re-enter the
// viewport later they don't emit a stale clear for a position now occupied
// by a sibling.
export function renderScrolledChildren(
  renderNode: RenderNodeFn,
  node: DOMElement,
  output: Output,
  offsetX: number,
  offsetY: number,
  hasRemovedChild: boolean,
  prevScreen: Screen | undefined,
  scrollTopY: number,
  scrollBottomY: number,
  inheritedBackgroundColor: Color | undefined,
  // When true (DECSTBM fast path), culled children keep their cache —
  // the blit+shift put stable rows in next.screen so stale cache is
  // never read. Avoids walking O(total_children * subtree_depth) per frame.
  preserveCulledCache = false
): void {
  let seenDirtyChild = false;
  // Track cumulative height shift of dirty children iterated so far. When
  // zero, a clean child's yogaTop is unchanged (no sibling above it grew),
  // so cached.top is fresh and the cull check skips yoga. Bottom-append
  // has the dirty child last → all prior clean children hit cache →
  // O(dirty) not O(mounted). Middle-growth leaves shift non-zero after
  // the dirty child → subsequent children yoga-read (needed for correct
  // culling since their yogaTop shifted).
  let cumHeightShift = 0;
  for (const childNode of node.childNodes) {
    const childElem = childNode as DOMElement;
    const cy = childElem.yogaNode;
    if (cy) {
      const cached = nodeCache.get(childElem);
      let top: number;
      let height: number;
      if (
        cached?.top !== undefined &&
        !childElem.dirty &&
        cumHeightShift === 0
      ) {
        top = cached.top;
        height = cached.height;
      } else {
        top = cy.getComputedTop();
        height = cy.getComputedHeight();
        if (childElem.dirty) {
          cumHeightShift += height - (cached ? cached.height : 0);
        }
        // Refresh cached top so next frame's cumShift===0 path stays
        // correct. For culled children with preserveCulledCache=true this
        // is the ONLY refresh point — without it, a middle-growth frame
        // leaves stale tops that misfire next frame.
        if (cached) cached.top = top;
      }
      const bottom = top + height;
      if (bottom <= scrollTopY || top >= scrollBottomY) {
        // Culled — outside visible window. Drop stale cache entries from
        // the subtree so when this child re-enters it doesn't fire clears
        // at positions now occupied by siblings. The viewport-clear on
        // scroll-change handles the visible-area repaint.
        if (!preserveCulledCache) dropSubtreeCache(childElem);
        continue;
      }
    }
    const wasDirty = childElem.dirty;
    renderNode(childElem, output, {
      offsetX,
      offsetY,
      prevScreen: hasRemovedChild || seenDirtyChild ? undefined : prevScreen,
      inheritedBackgroundColor,
    });
    if (wasDirty) {
      seenDirtyChild = true;
    }
  }
}

export function dropSubtreeCache(node: DOMElement): void {
  nodeCache.delete(node);
  for (const child of node.childNodes) {
    if (child.nodeName !== '#text') {
      dropSubtreeCache(child as DOMElement);
    }
  }
}
