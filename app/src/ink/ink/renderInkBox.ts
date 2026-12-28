/**
 * render-node-to-output ink-box 分支（P3-3 #1824/#1829 自 render-node-to-output.ts 抽出）
 */
import { applyTextStyles } from './colorize.js';
import type { DOMElement } from './dom.js';
import { LayoutDisplay, LayoutEdge, type LayoutNode } from './layout/node.js';
import { nodeCache, pendingClears } from './node-cache.js';
import type Output from './output.js';
import renderBorder from './render-border.js';
import type { Screen } from './screen.js';
import type { Color } from './style-types.js';
import { isXtermJs } from './terminal.js';
import type {
  ScrollHint,
  RenderChildrenFn,
  RenderNodeFn,
} from './renderNodeSupport';
import {
  renderState,
  isXtermJsHost,
  drainAdaptive,
  drainProportional,
  renderScrolledChildren,
} from './renderNodeSupport';

export function renderInkBoxNode(args: {
  node: DOMElement;
  output: Output;
  x: number;
  y: number;
  width: number;
  height: number;
  yogaNode: LayoutNode;
  inheritedBackgroundColor?: Color;
  prevScreen: Screen | undefined;
  skipSelfBlit: boolean;
  yogaTop: number;
  cached:
    | { x: number; y: number; width: number; height: number; top?: number }
    | undefined;
  hasRemovedChild: boolean;
  positionChanged: boolean;
  renderNodeToOutput: RenderNodeFn;
  renderChildren: RenderChildrenFn;
}): void {
  const {
    node,
    output,
    x,
    y,
    width,
    height,
    yogaNode,
    inheritedBackgroundColor,
    prevScreen,
    skipSelfBlit,
    yogaTop,
    cached,
    hasRemovedChild,
    positionChanged,
    renderNodeToOutput,
    renderChildren,
  } = args;
  const boxBackgroundColor =
    node.style.backgroundColor ?? inheritedBackgroundColor;

  // Mark this box's region as non-selectable (fullscreen text
  // selection). noSelect ops are applied AFTER blits/writes in
  // output.get(), so this wins regardless of what's rendered into
  // the region — including blits from prevScreen when the box is
  // clean (the op is emitted on both the dirty-render path here
  // AND on the blit fast-path at line ~235 since blitRegion copies
  // the noSelect bitmap alongside cells).
  //
  // 'from-left-edge' extends the exclusion from col 0 so any
  // upstream indentation (tool prefix, tree lines) is covered too
  // — a multi-row drag over a diff gutter shouldn't pick up the
  // `  ⎿  ` prefix on row 0 or the blank cells under it on row 1+.
  if (node.style.noSelect) {
    const boxX = Math.floor(x);
    const fromEdge = node.style.noSelect === 'from-left-edge';
    output.noSelect({
      x: fromEdge ? 0 : boxX,
      y: Math.floor(y),
      width: fromEdge ? boxX + Math.floor(width) : Math.floor(width),
      height: Math.floor(height),
    });
  }

  const overflowX = node.style.overflowX ?? node.style.overflow;
  const overflowY = node.style.overflowY ?? node.style.overflow;
  const clipHorizontally = overflowX === 'hidden' || overflowX === 'scroll';
  const clipVertically = overflowY === 'hidden' || overflowY === 'scroll';
  const isScrollY = overflowY === 'scroll';

  const needsClip = clipHorizontally || clipVertically;
  let y1: number | undefined;
  let y2: number | undefined;
  if (needsClip) {
    const x1 = clipHorizontally
      ? x + yogaNode.getComputedBorder(LayoutEdge.Left)
      : undefined;

    const x2 = clipHorizontally
      ? x +
        yogaNode.getComputedWidth() -
        yogaNode.getComputedBorder(LayoutEdge.Right)
      : undefined;

    y1 = clipVertically
      ? y + yogaNode.getComputedBorder(LayoutEdge.Top)
      : undefined;

    y2 = clipVertically
      ? y +
        yogaNode.getComputedHeight() -
        yogaNode.getComputedBorder(LayoutEdge.Bottom)
      : undefined;

    output.clip({ x1, x2, y1, y2 });
  }

  if (isScrollY) {
    // Scroll containers follow the ScrollBox component structure:
    // a single content-wrapper child with flexShrink:0 (doesn't shrink
    // to fit), whose children are the scrollable items. scrollHeight
    // comes from the wrapper's intrinsic Yoga height. The wrapper is
    // rendered with its Y translated by -scrollTop; its children are
    // culled against the visible window.
    const padTop = yogaNode.getComputedPadding(LayoutEdge.Top);
    const innerHeight = Math.max(
      0,
      (y2 ?? y + height) -
        (y1 ?? y) -
        padTop -
        yogaNode.getComputedPadding(LayoutEdge.Bottom)
    );

    const content = node.childNodes.find((c) => (c as DOMElement).yogaNode) as
      | DOMElement
      | undefined;
    const contentYoga = content?.yogaNode;
    // scrollHeight is the intrinsic height of the content wrapper.
    // Do NOT add getComputedTop() — that's the wrapper's offset
    // within the viewport (equal to the scroll container's
    // paddingTop), and innerHeight already subtracts padding, so
    // including it double-counts padding and inflates maxScroll.
    const scrollHeight = contentYoga?.getComputedHeight() ?? 0;
    // Capture previous scroll bounds BEFORE overwriting — the at-bottom
    // follow check compares against last frame's max.
    const prevScrollHeight = node.scrollHeight ?? scrollHeight;
    const prevInnerHeight = node.scrollViewportHeight ?? innerHeight;
    node.scrollHeight = scrollHeight;
    node.scrollViewportHeight = innerHeight;
    // Absolute screen-buffer row where the scrollable area (inside
    // padding) begins. Exposed via ScrollBoxHandle.getViewportTop() so
    // drag-to-scroll can detect when the drag leaves the scroll viewport.
    node.scrollViewportTop = (y1 ?? y) + padTop;

    const maxScroll = Math.max(0, scrollHeight - innerHeight);
    // scrollAnchor: scroll so the anchored element's top is at the
    // viewport top (plus offset). Yoga is FRESH — same calculateLayout
    // pass that just produced scrollHeight. Deterministic alternative
    // to scrollTo(N) which bakes a number that's stale by the throttled
    // render; the element ref defers the read to now. One-shot snap.
    // A prior eased-seek version (proportional drain over ~5 frames)
    // moved scrollTop without firing React's notify → parent's quantized
    // store snapshot never updated → StickyTracker got stale range props
    // → firstVisible wrong. Also: SCROLL_MIN_PER_FRAME=4 with snap-at-1
    // ping-ponged forever at delta=2. Smooth needs drain-end notify
    // plumbing; shipping instant first. stickyScroll overrides.
    if (node.scrollAnchor) {
      const anchorTop = node.scrollAnchor.el.yogaNode?.getComputedTop();
      if (anchorTop != null) {
        node.scrollTop = anchorTop + node.scrollAnchor.offset;
        node.pendingScrollDelta = undefined;
      }
      node.scrollAnchor = undefined;
    }
    // At-bottom follow. Positional: if scrollTop was at (or past) the
    // previous max, pin to the new max. Scroll away → stop following;
    // scroll back (or scrollToBottom/sticky attr) → resume. The sticky
    // flag is OR'd in for cold start (scrollTop=0 before first layout)
    // and scrollToBottom-from-far-away (flag set before scrollTop moves)
    // — the imperative field takes precedence over the attribute so
    // scrollTo/scrollBy can break stickiness. pendingDelta<0 guard:
    // don't cancel an in-flight scroll-up when content races in.
    // Capture scrollTop before follow so ink.tsx can translate any
    // active text selection by the same delta (native terminal behavior:
    // view keeps scrolling, highlight walks up with the text).
    const scrollTopBeforeFollow = node.scrollTop ?? 0;
    const sticky =
      node.stickyScroll ?? Boolean(node.attributes['stickyScroll']);
    const prevMaxScroll = Math.max(0, prevScrollHeight - prevInnerHeight);
    // Positional check only valid when content grew — virtualization can
    // transiently SHRINK scrollHeight (tail unmount + stale heightCache
    // spacer) making scrollTop >= prevMaxScroll true by artifact, not
    // because the user was at bottom.
    const grew = scrollHeight >= prevScrollHeight;
    const atBottom = sticky || (grew && scrollTopBeforeFollow >= prevMaxScroll);
    if (atBottom && (node.pendingScrollDelta ?? 0) >= 0) {
      node.scrollTop = maxScroll;
      node.pendingScrollDelta = undefined;
      // Sync flag so useVirtualScroll's isSticky() agrees with positional
      // state — sticky-broken-but-at-bottom (wheel tremor, click-select
      // at max) otherwise leaves useVirtualScroll's clamp holding the
      // viewport short of new streaming content. scrollTo/scrollBy set
      // false; this restores true, same as scrollToBottom() would.
      // Only restore when (a) positionally at bottom and (b) the flag
      // was explicitly broken (===false) by scrollTo/scrollBy. When
      // undefined (never set by user action) leave it alone — setting it
      // would make the sticky flag sticky-by-default and lock out
      // direct scrollTop writes (e.g. the alt-screen-perf test).
      if (
        node.stickyScroll === false &&
        scrollTopBeforeFollow >= prevMaxScroll
      ) {
        node.stickyScroll = true;
      }
    }
    const followDelta = (node.scrollTop ?? 0) - scrollTopBeforeFollow;
    if (followDelta > 0) {
      const vpTop = node.scrollViewportTop ?? 0;
      renderState.followScroll = {
        delta: followDelta,
        viewportTop: vpTop,
        viewportBottom: vpTop + innerHeight - 1,
      };
    }
    // Drain pendingScrollDelta. Native terminals (proportional burst
    // events) use proportional drain; xterm.js (VS Code, sparse events +
    // app-side accel curve) uses adaptive small-step drain. isXtermJs()
    // depends on the async XTVERSION probe, but by the time this runs
    // (pendingScrollDelta is only set by wheel events, >>50ms after
    // startup) the probe has resolved — same timing guarantee the
    // wheel-accel curve relies on.
    let cur = node.scrollTop ?? 0;
    const pending = node.pendingScrollDelta;
    const cMin = node.scrollClampMin;
    const cMax = node.scrollClampMax;
    const haveClamp = cMin !== undefined && cMax !== undefined;
    if (pending !== undefined && pending !== 0) {
      // Drain continues even past the clamp — the render-clamp below
      // holds the VISUAL at the mounted edge regardless. Hard-stopping
      // here caused stop-start jutter: drain hits edge → pause → React
      // commits → clamp widens → drain resumes → edge again. Letting
      // scrollTop advance smoothly while the clamp lags gives continuous
      // visual scroll at React's commit rate (the clamp catches up each
      // commit). But THROTTLE the drain when already past the clamp so
      // scrollTop doesn't race 5000 rows ahead of the mounted range
      // (slide-cap would then take 200 commits to catch up = long
      // perceived stall at the edge). Past-clamp drain caps at ~4 rows/
      // frame, roughly matching React's slide rate so the gap stays
      // bounded and catch-up is quick once input stops.
      const pastClamp =
        haveClamp &&
        ((pending < 0 && cur < cMin) || (pending > 0 && cur > cMax));
      const eff = pastClamp ? Math.min(4, innerHeight >> 3) : innerHeight;
      cur += isXtermJsHost()
        ? drainAdaptive(node, pending, eff)
        : drainProportional(node, pending, eff);
    } else if (pending === 0) {
      // Opposite scrollBy calls cancelled to zero — clear so we don't
      // schedule an infinite loop of no-op drain frames.
      node.pendingScrollDelta = undefined;
    }
    let scrollTop = Math.max(0, Math.min(cur, maxScroll));
    // Virtual-scroll clamp: if scrollTop raced past the currently-mounted
    // range (burst PageUp before React re-renders), render at the EDGE of
    // the mounted children instead of blank spacer. Do NOT write back to
    // node.scrollTop — the clamped value is for this paint only; the real
    // scrollTop stays so React's next commit sees the target and mounts
    // the right range. Not scheduling renderState.scrollDrainNode here keeps the
    // clamp passive — React's commit → resetAfterCommit → onRender will
    // paint again with fresh bounds.
    const clamped = haveClamp
      ? Math.max(cMin, Math.min(scrollTop, cMax))
      : scrollTop;
    node.scrollTop = scrollTop;
    // Clamp hitting top/bottom consumes any remainder. Set drainPending
    // only after clamp so a wasted no-op frame isn't scheduled.
    if (scrollTop !== cur) node.pendingScrollDelta = undefined;
    if (node.pendingScrollDelta !== undefined)
      renderState.scrollDrainNode = node;
    scrollTop = clamped;

    if (content && contentYoga) {
      // Compute content wrapper's absolute render position with scroll
      // offset applied, then render its children with culling.
      const contentX = x + contentYoga.getComputedLeft();
      const contentY = y + contentYoga.getComputedTop() - scrollTop;
      // renderState.layoutShifted detection gap: when scrollTop moves by >= viewport
      // height (batched PageUps, fast wheel), every visible child gets
      // culled (cache dropped) and every newly-visible child has no
      // cache — so the children's positionChanged check can't fire.
      // The content wrapper's cached y (which encodes -scrollTop) is
      // the only node that survives to witness the scroll.
      const contentCached = nodeCache.get(content);
      let hint: ScrollHint | null = null;
      if (contentCached && contentCached.y !== contentY) {
        // delta = newScrollTop - oldScrollTop (positive = scrolled down).
        // Capture a DECSTBM hint if the container itself didn't move
        // and the shift fits within the viewport — otherwise the full
        // rewrite is needed anyway, and renderState.layoutShifted stays the fallback.
        const delta = contentCached.y - contentY;
        const regionTop = Math.floor(y + contentYoga.getComputedTop());
        const regionBottom = regionTop + innerHeight - 1;
        if (
          cached?.y === y &&
          cached.height === height &&
          innerHeight > 0 &&
          Math.abs(delta) < innerHeight
        ) {
          hint = { top: regionTop, bottom: regionBottom, delta };
          renderState.scrollHint = hint;
        } else {
          renderState.layoutShifted = true;
        }
      }
      // Fast path: scroll (hint captured) with usable prevScreen.
      // Blit prevScreen's scroll region into next.screen, shift in-place
      // by delta (mirrors DECSTBM), then render ONLY the edge rows. The
      // nested clip keeps child writes out of stable rows — a tall child
      // that spans edge+stable still renders but stable cells are
      // clipped, preserving the blit. Avoids re-rendering every visible
      // child (expensive for long syntax-highlighted transcripts).
      //
      // When content.dirty (e.g. streaming text at the bottom of the
      // scroll), we still use the fast path — the dirty child is almost
      // always in the edge rows (the bottom, where new content appears).
      // After edge rendering, any dirty children in stable rows are
      // re-rendered in a second pass to avoid showing stale blitted
      // content.
      //
      // Guard: the fast path only handles pure scroll or bottom-append.
      // Child removal/insertion changes the content height in a way that
      // doesn't match the scroll delta — fall back to the full path so
      // removed children don't leave stale cells and shifted siblings
      // render at their new positions.
      const scrollHeight = contentYoga.getComputedHeight();
      const prevHeight = contentCached?.height ?? scrollHeight;
      const heightDelta = scrollHeight - prevHeight;
      const safeForFastPath =
        !hint ||
        heightDelta === 0 ||
        (hint.delta > 0 && heightDelta === hint.delta);
      // renderState.scrollHint is set above when hint is captured. If safeForFastPath
      // is false the full path renders a next.screen that doesn't match
      // the DECSTBM shift — emitting DECSTBM leaves stale rows (seen as
      // content bleeding through during scroll-up + streaming). Clear it.
      if (!safeForFastPath) renderState.scrollHint = null;
      if (hint && prevScreen && safeForFastPath) {
        const { top, bottom, delta } = hint;
        const w = Math.floor(width);
        output.blit(prevScreen, Math.floor(x), top, w, bottom - top + 1);
        output.shift(top, bottom, delta);
        // Edge rows: new content entering the viewport.
        const edgeTop = delta > 0 ? bottom - delta + 1 : top;
        const edgeBottom = delta > 0 ? bottom : top - delta - 1;
        output.clear({
          x: Math.floor(x),
          y: edgeTop,
          width: w,
          height: edgeBottom - edgeTop + 1,
        });
        output.clip({
          x1: undefined,
          x2: undefined,
          y1: edgeTop,
          y2: edgeBottom + 1,
        });
        // Snapshot dirty children before the first pass — the first
        // pass clears dirty flags, and edge-spanning children would be
        // missed by the second pass without this snapshot.
        const dirtyChildren = content.dirty
          ? new Set(content.childNodes.filter((c) => (c as DOMElement).dirty))
          : null;
        renderScrolledChildren(
          renderNodeToOutput,
          content,
          output,
          contentX,
          contentY,
          hasRemovedChild,
          undefined,
          // Cull to edge in child-local coords (inverse of contentY offset).
          edgeTop - contentY,
          edgeBottom + 1 - contentY,
          boxBackgroundColor,
          true
        );
        output.unclip();

        // Second pass: re-render children in stable rows whose screen
        // position doesn't match where the shift put their old pixels.
        // Covers TWO cases:
        //   1. Dirty children — their content changed, blitted pixels are
        //      stale regardless of position.
        //   2. Clean children BELOW a middle-growth point — when a dirty
        //      sibling above them grows, their yogaTop increases but
        //      scrollTop increases by the same amount (sticky), so their
        //      screenY is CONSTANT. The shift moved their old pixels to
        //      screenY-delta (wrong); they should stay at screenY. Without
        //      this, the spinner/tmux-monitor ghost at shifted positions
        //      during streaming (e.g. triple spinner, pill duplication).
        //   For bottom-append (the common case), all clean children are
        //   ABOVE the growth point; their screenY decreased by delta and
        //   the shift put them at the right place — skipped here, fast
        //   path preserved.
        if (dirtyChildren) {
          const edgeTopLocal = edgeTop - contentY;
          const edgeBottomLocal = edgeBottom + 1 - contentY;
          const spaces = ' '.repeat(w);
          // Track cumulative height change of children iterated so far.
          // A clean child's yogaTop is unchanged iff this is zero (no
          // sibling above it grew/shrank/mounted). When zero, the skip
          // check cached.y−delta === screenY reduces to delta === delta
          // (tautology) → skip without yoga reads. Restores O(dirty)
          // that #24536 traded away: for bottom-append the dirty child
          // is last (all clean children skip); for virtual-scroll range
          // shift the topSpacer shrink + new-item heights self-balance
          // to zero before reaching the clean block. Middle-growth
          // leaves shift non-zero → clean children after the growth
          // point fall through to yoga + the fine-grained check below,
          // preserving the ghost-box fix.
          let cumHeightShift = 0;
          for (const childNode of content.childNodes) {
            const childElem = childNode as DOMElement;
            const isDirty = dirtyChildren.has(childNode);
            if (!isDirty && cumHeightShift === 0) {
              if (nodeCache.has(childElem)) continue;
              // Uncached = culled last frame, now re-entering. blit
              // never painted it → fall through to yoga + render.
              // Height unchanged (clean), so cumHeightShift stays 0.
            }
            const cy = childElem.yogaNode;
            if (!cy) continue;
            const childTop = cy.getComputedTop();
            const childH = cy.getComputedHeight();
            const childBottom = childTop + childH;
            if (isDirty) {
              const prev = nodeCache.get(childElem);
              cumHeightShift += childH - (prev ? prev.height : 0);
            }
            // Skip culled children (outside viewport)
            if (childBottom <= scrollTop || childTop >= scrollTop + innerHeight)
              continue;
            // Skip children entirely within edge rows (already rendered)
            if (childTop >= edgeTopLocal && childBottom <= edgeBottomLocal)
              continue;
            const screenY = Math.floor(contentY + childTop);
            // Clean children reaching here have cumHeightShift ≠ 0 OR
            // no cache. Re-check precisely: cached.y − delta is where
            // the shift left old pixels; if it equals new screenY the
            // blit is correct (shift re-balanced at this child, or
            // yogaTop happens to net out). No cache → blit never
            // painted it → render.
            if (!isDirty) {
              const childCached = nodeCache.get(childElem);
              if (
                childCached &&
                Math.floor(childCached.y) - delta === screenY
              ) {
                continue;
              }
            }
            // Wipe this child's region with spaces to overwrite stale
            // blitted content — output.clear() only expands damage and
            // cannot zero cells that the blit already wrote.
            const screenBottom = Math.min(
              Math.floor(contentY + childBottom),
              Math.floor((y1 ?? y) + padTop + innerHeight)
            );
            if (screenY < screenBottom) {
              const fill = Array(screenBottom - screenY)
                .fill(spaces)
                .join('\n');
              output.write(Math.floor(x), screenY, fill);
              output.clip({
                x1: undefined,
                x2: undefined,
                y1: screenY,
                y2: screenBottom,
              });
              renderNodeToOutput(childElem, output, {
                offsetX: contentX,
                offsetY: contentY,
                prevScreen: undefined,
                inheritedBackgroundColor: boxBackgroundColor,
              });
              output.unclip();
            }
          }
        }

        // Third pass: repair rows where shifted copies of absolute
        // overlays landed. The blit copied prevScreen cells INCLUDING
        // overlay pixels (overlays render AFTER this ScrollBox so they
        // painted into prevScreen's scroll region). After shift, those
        // pixels sit at (rect.y - delta) — neither edge render nor the
        // overlay's own re-render covers them. Wipe and re-render
        // ScrollBox content so the diff writes correct cells.
        const spaces = renderState.absoluteRectsPrev.length
          ? ' '.repeat(w)
          : '';
        for (const r of renderState.absoluteRectsPrev) {
          if (r.y >= bottom + 1 || r.y + r.height <= top) continue;
          const shiftedTop = Math.max(top, Math.floor(r.y) - delta);
          const shiftedBottom = Math.min(
            bottom + 1,
            Math.floor(r.y + r.height) - delta
          );
          // Skip if entirely within edge rows (already rendered).
          if (shiftedTop >= edgeTop && shiftedBottom <= edgeBottom + 1)
            continue;
          if (shiftedTop >= shiftedBottom) continue;
          const fill = Array(shiftedBottom - shiftedTop)
            .fill(spaces)
            .join('\n');
          output.write(Math.floor(x), shiftedTop, fill);
          output.clip({
            x1: undefined,
            x2: undefined,
            y1: shiftedTop,
            y2: shiftedBottom,
          });
          renderScrolledChildren(
            renderNodeToOutput,
            content,
            output,
            contentX,
            contentY,
            hasRemovedChild,
            undefined,
            shiftedTop - contentY,
            shiftedBottom - contentY,
            boxBackgroundColor,
            true
          );
          output.unclip();
        }
      } else {
        // Full path. Two sub-cases:
        //
        // Scrolled without a usable hint (big jump, container moved):
        // child positions in prevScreen are stale. Clear the viewport
        // and disable blit so children don't restore shifted content.
        //
        // No scroll (spinner tick, content edit): child positions in
        // prevScreen are still valid. Skip the viewport clear and pass
        // prevScreen so unchanged children blit. Dirty children already
        // self-clear via their own cached-rect clear. Without this, a
        // spinner inside ScrollBox forces a full-content rewrite every
        // frame — on wide terminals over tmux (no BSU/ESU) the
        // bandwidth crosses the chunk boundary and the frame tears.
        const scrolled = contentCached && contentCached.y !== contentY;
        if (scrolled && y1 !== undefined && y2 !== undefined) {
          output.clear({
            x: Math.floor(x),
            y: Math.floor(y1),
            width: Math.floor(width),
            height: Math.floor(y2 - y1),
          });
        }
        // positionChanged (ScrollBox height shrunk — pill mount) means a
        // child spanning the old bottom edge would blit its full cached
        // rect past the new clip. output.ts clips blits now, but also
        // disable prevScreen here so the partial-row child re-renders at
        // correct bounds instead of blitting a clipped (truncated) old
        // rect.
        renderScrolledChildren(
          renderNodeToOutput,
          content,
          output,
          contentX,
          contentY,
          hasRemovedChild,
          scrolled || positionChanged ? undefined : prevScreen,
          scrollTop,
          scrollTop + innerHeight,
          boxBackgroundColor
        );
      }
      nodeCache.set(content, {
        x: contentX,
        y: contentY,
        width: contentYoga.getComputedWidth(),
        height: contentYoga.getComputedHeight(),
      });
      content.dirty = false;
    }
  } else {
    // Fill interior with background color before rendering children.
    // This covers padding areas and empty space; child text inherits
    // the color via inheritedBackgroundColor so written cells also
    // get the background.
    // Disable prevScreen for children: the fill overwrites the entire
    // interior each render, so child blits from prevScreen would restore
    // stale cells (wrong bg if it changed) on top of the fresh fill.
    const ownBackgroundColor = node.style.backgroundColor;
    if (ownBackgroundColor || node.style.opaque) {
      const borderLeft = yogaNode.getComputedBorder(LayoutEdge.Left);
      const borderRight = yogaNode.getComputedBorder(LayoutEdge.Right);
      const borderTop = yogaNode.getComputedBorder(LayoutEdge.Top);
      const borderBottom = yogaNode.getComputedBorder(LayoutEdge.Bottom);
      const innerWidth = Math.floor(width) - borderLeft - borderRight;
      const innerHeight = Math.floor(height) - borderTop - borderBottom;
      if (innerWidth > 0 && innerHeight > 0) {
        const spaces = ' '.repeat(innerWidth);
        const fillLine = ownBackgroundColor
          ? applyTextStyles(spaces, { backgroundColor: ownBackgroundColor })
          : spaces;
        const fill = Array(innerHeight).fill(fillLine).join('\n');
        output.write(x + borderLeft, y + borderTop, fill);
      }
    }

    renderChildren(
      node,
      output,
      x,
      y,
      hasRemovedChild,
      // backgroundColor and opaque both disable child blit: the fill
      // overwrites the entire interior each render, so any child whose
      // layout position shifted would blit stale cells from prevScreen
      // on top of the fresh fill. Previously opaque kept blit enabled
      // on the assumption that plain-space fill + unchanged children =
      // valid composite, but children CAN reposition (ScrollBox remeasure
      // on re-render → /permissions body blanked on Down arrow, #25436).
      ownBackgroundColor || node.style.opaque ? undefined : prevScreen,
      boxBackgroundColor
    );
  }

  if (needsClip) {
    output.unclip();
  }

  // Render border AFTER children to ensure it's not overwritten by child
  // clearing operations. When a child shrinks, it clears its old area,
  // which may overlap with where the parent's border now is.
  renderBorder(x, y, node, output);
}
