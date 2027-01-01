import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PdfOverlayLayer } from "../PdfOverlayLayer";
import {
  clampOverlayToPage,
  computeAlignPatches,
  computeGroupScalePatches,
  isBoxOutOfPage,
  pdfPageSizeFromViewport,
} from "../pdfOverlayBox";
import { pdfOverlayNudgeDelta } from "../usePdfOverlayEditing";
import type { OfficePdfOverlayInfo } from "../../../types/office";

const overlay: OfficePdfOverlayInfo = {
  revision: 1,
  action: "stamp",
  summary: "PDF text overlay",
  page: 1,
  x: 100,
  y: 200,
  width: 50,
  height: 20,
  text: "Hello",
};

function renderLayer(overrides: {
  selectedRevision?: number | null;
  onSelect?: (revision: number) => void;
  onMoveCommit?: (revision: number, x: number, y: number) => void;
  onDelete?: (revision: number) => void;
} = {}) {
  return render(
    <div>
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay]}
        selectedRevision={overrides.selectedRevision ?? null}
        onSelect={overrides.onSelect}
        onMoveCommit={overrides.onMoveCommit}
        onDelete={overrides.onDelete}
      />
    </div>,
  );
}

describe("PdfOverlayLayer", () => {
  it("按页渲染叠加对象，选中时显示删除按钮并可删除", () => {
    const onDelete = vi.fn();
    const { rerender } = render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay, { ...overlay, revision: 2, page: 2 }]}
        selectedRevision={null}
        onDelete={onDelete}
      />,
    );
    expect(screen.getByTestId("pdf-overlay-1")).toBeTruthy();
    expect(screen.queryByTestId("pdf-overlay-2")).toBeNull();
    rerender(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay]}
        selectedRevision={1}
        onDelete={onDelete}
      />,
    );
    fireEvent.click(screen.getByTestId("pdf-overlay-delete-1"));
    expect(onDelete).toHaveBeenCalledWith(1);
  });

  it("支持多选：additive 点击追加选择，多选显示各自删除按钮", () => {
    const onSelect = vi.fn();
    const onDelete = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay, { ...overlay, revision: 2 }]}
        selectedRevisions={[1, 2]}
        onSelect={onSelect}
        onDelete={onDelete}
      />,
    );
    expect(screen.getByTestId("pdf-overlay-delete-1")).toBeTruthy();
    expect(screen.getByTestId("pdf-overlay-delete-2")).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId("pdf-overlay-1"), {
      button: 0,
      pointerId: 3,
      ctrlKey: true,
      clientX: 0,
      clientY: 0,
    });
    expect(onSelect).toHaveBeenCalledWith(1, true);
  });

  it("拖动叠加对象时按页面坐标换算并提交新 x/y", () => {
    const onSelect = vi.fn();
    const onMoveCommit = vi.fn();
    renderLayer({ onSelect, onMoveCommit });
    const node = screen.getByTestId("pdf-overlay-1");
    fireEvent.pointerDown(node, {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    });
    expect(onSelect).toHaveBeenCalledWith(1);
    fireEvent.pointerMove(node, {
      pointerId: 1,
      clientX: 24,
      clientY: 16,
    });
    fireEvent.pointerUp(node, {
      pointerId: 1,
      clientX: 24,
      clientY: 16,
    });
    expect(onMoveCommit).toHaveBeenCalledWith(1, 124, 184);
  });

  it("选中叠加对象后拖动缩放手柄提交新宽高", () => {
    const onResizeCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay]}
        selectedRevision={1}
        onResizeCommit={onResizeCommit}
      />,
    );
    const handle = screen.getByTestId("pdf-overlay-resize-1");
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 2,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 2,
      clientX: 40,
      clientY: 20,
    });
    fireEvent.pointerUp(handle, {
      pointerId: 2,
      clientX: 40,
      clientY: 20,
    });
    expect(onResizeCommit).toHaveBeenCalledWith(1, 90, 40);
  });

  it("Shift 拖动缩放手柄时保持原始宽高比", () => {
    const onResizeCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay]}
        selectedRevision={1}
        onResizeCommit={onResizeCommit}
      />,
    );
    const handle = screen.getByTestId("pdf-overlay-resize-1");
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 4,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 4,
      clientX: 25,
      clientY: 20,
      shiftKey: true,
    });
    fireEvent.pointerUp(handle, {
      pointerId: 4,
      clientX: 25,
      clientY: 20,
      shiftKey: true,
    });
    // 初始 50x20（2.5:1）；纵向缩放更明显 → 100x40
    expect(onResizeCommit).toHaveBeenCalledWith(1, 100, 40);
  });

  it("旋转按钮每次 +15°，Shift 点击旋转 -15° 并取模", () => {
    const onRotateCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay]}
        selectedRevision={1}
        onRotateCommit={onRotateCommit}
      />,
    );
    const rotate = screen.getByTestId("pdf-overlay-rotate-1");
    fireEvent.click(rotate);
    expect(onRotateCommit).toHaveBeenCalledWith(1, 15);
    fireEvent.click(rotate, { shiftKey: true });
    expect(onRotateCommit).toHaveBeenCalledWith(1, 345);
  });

  it("图片叠加选中时也提供旋转按钮", () => {
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[{ ...overlay, action: "image_overlay" }]}
        selectedRevision={1}
      />,
    );
    expect(screen.getByTestId("pdf-overlay-rotate-1")).toBeTruthy();
  });

  it("拖动移动时实时限制在页面边界内", () => {
    const onMoveCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[{ ...overlay, x: 540, y: 200, width: 50, height: 20 }]}
        selectedRevision={null}
        onMoveCommit={onMoveCommit}
      />,
    );
    const node = screen.getByTestId("pdf-overlay-1");
    fireEvent.pointerDown(node, {
      button: 0,
      pointerId: 10,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(node, {
      pointerId: 10,
      clientX: 100,
      clientY: 0,
    });
    fireEvent.pointerUp(node, {
      pointerId: 10,
      clientX: 100,
      clientY: 0,
    });
    expect(onMoveCommit).toHaveBeenCalledWith(1, 550, 200);
  });

  it("单对象缩放时实时限制在页面边界内", () => {
    const onResizeCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[{ ...overlay, x: 540, y: 200, width: 50, height: 20 }]}
        selectedRevision={1}
        onResizeCommit={onResizeCommit}
      />,
    );
    const handle = screen.getByTestId("pdf-overlay-resize-1");
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 11,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 11,
      clientX: 25,
      clientY: 0,
    });
    fireEvent.pointerUp(handle, {
      pointerId: 11,
      clientX: 25,
      clientY: 0,
    });
    expect(onResizeCommit).toHaveBeenCalledWith(1, 60, 20);
  });

  it("多选状态下拖动任一选中对象会整体移动并提交批量位移", () => {
    const onSelect = vi.fn();
    const onMoveCommit = vi.fn();
    const onMoveGroupCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay, { ...overlay, revision: 2 }]}
        selectedRevisions={[1, 2]}
        onSelect={onSelect}
        onMoveCommit={onMoveCommit}
        onMoveGroupCommit={onMoveGroupCommit}
      />,
    );
    const node = screen.getByTestId("pdf-overlay-1");
    fireEvent.pointerDown(node, {
      button: 0,
      pointerId: 5,
      clientX: 0,
      clientY: 0,
    });
    expect(onSelect).not.toHaveBeenCalled();
    const second = screen.getByTestId("pdf-overlay-2");
    const beforeLeft = second.style.left;
    fireEvent.pointerMove(node, {
      pointerId: 5,
      clientX: 24,
      clientY: 16,
    });
    expect(second.style.left).not.toBe(beforeLeft);
    fireEvent.pointerUp(node, {
      pointerId: 5,
      clientX: 24,
      clientY: 16,
    });
    expect(onMoveGroupCommit).toHaveBeenCalledWith([1, 2], 24, -16);
    expect(onMoveCommit).not.toHaveBeenCalled();
  });

  it("旋转后的叠加对象热区按左下角原点反向同步旋转", () => {
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[{ ...overlay, rotation: 30 }]}
        selectedRevision={1}
      />,
    );
    const node = screen.getByTestId("pdf-overlay-1");
    expect(node.style.transform).toBe("rotate(-30deg)");
    expect(node.style.transformOrigin).toBe("0% 100%");
    expect(
      screen.getByTestId("pdf-overlay-delete-1").style.transform,
    ).toBe("rotate(30deg)");
  });

  it("拖动旋转手柄左右移动实时旋转并提交角度", () => {
    const onRotateCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay]}
        selectedRevision={1}
        onRotateCommit={onRotateCommit}
      />,
    );
    const handle = screen.getByTestId("pdf-overlay-rotate-handle-1");
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 6,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 6,
      clientX: 60,
      clientY: 0,
    });
    fireEvent.pointerUp(handle, {
      pointerId: 6,
      clientX: 60,
      clientY: 0,
    });
    expect(onRotateCommit).toHaveBeenCalledWith(1, 30);
  });

  it("多选状态下拖动旋转手柄会整体旋转并提交角度增量", () => {
    const onRotateCommit = vi.fn();
    const onRotateGroupCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay, { ...overlay, revision: 2 }]}
        selectedRevisions={[1, 2]}
        onRotateCommit={onRotateCommit}
        onRotateGroupCommit={onRotateGroupCommit}
      />,
    );
    const handle = screen.getByTestId("pdf-overlay-rotate-handle-1");
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 7,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 7,
      clientX: 60,
      clientY: 0,
    });
    fireEvent.pointerUp(handle, {
      pointerId: 7,
      clientX: 60,
      clientY: 0,
    });
    expect(onRotateGroupCommit).toHaveBeenCalledWith([1, 2], 30);
    expect(onRotateCommit).not.toHaveBeenCalled();
  });

  it("多选状态下拖动缩放手柄会整体缩放并提交比例", () => {
    const onResizeCommit = vi.fn();
    const onResizeGroupCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay, { ...overlay, revision: 2 }]}
        selectedRevisions={[1, 2]}
        onResizeCommit={onResizeCommit}
        onResizeGroupCommit={onResizeGroupCommit}
      />,
    );
    const handle = screen.getByTestId("pdf-overlay-resize-1");
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 8,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 8,
      clientX: 25,
      clientY: 0,
    });
    fireEvent.pointerUp(handle, {
      pointerId: 8,
      clientX: 25,
      clientY: 0,
    });
    expect(onResizeGroupCommit).toHaveBeenCalledWith([1, 2], 1.5);
    expect(onResizeCommit).not.toHaveBeenCalled();
  });

  it("多选整体缩放围绕包围盒中心计算位置与尺寸 patch", () => {
    const patches = computeGroupScalePatches(
      [
        { ...overlay, revision: 1, x: 100, y: 200, width: 50, height: 20 },
        { ...overlay, revision: 2, x: 200, y: 300, width: 50, height: 20 },
      ],
      2,
    );
    expect(patches).toEqual([
      {
        revision: 1,
        patch: { width: 100, height: 40, x: 25, y: 140 },
      },
      {
        revision: 2,
        patch: { width: 100, height: 40, x: 225, y: 340 },
      },
    ]);
  });

  it("多选跨页缩放按页分别计算包围盒中心", () => {
    const patches = computeGroupScalePatches(
      [
        {
          ...overlay,
          revision: 1,
          page: 1,
          x: 100,
          y: 200,
          width: 50,
          height: 20,
        },
        {
          ...overlay,
          revision: 2,
          page: 2,
          x: 100,
          y: 200,
          width: 50,
          height: 20,
        },
      ],
      2,
    );
    expect(patches).toEqual([
      {
        revision: 1,
        patch: { width: 100, height: 40, x: 75, y: 190 },
      },
      {
        revision: 2,
        patch: { width: 100, height: 40, x: 75, y: 190 },
      },
    ]);
  });

  it("旋转会导致越界时停留在最后一个合法角度", () => {
    const onRotateCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[
          { ...overlay, x: 580, y: 100, width: 5, height: 50 },
        ]}
        selectedRevision={1}
        onRotateCommit={onRotateCommit}
      />,
    );
    const handle = screen.getByTestId("pdf-overlay-rotate-handle-1");
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 12,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 12,
      clientX: -90,
      clientY: 0,
    });
    fireEvent.pointerUp(handle, {
      pointerId: 12,
      clientX: -90,
      clientY: 0,
    });
    expect(onRotateCommit).not.toHaveBeenCalled();
  });

  it("Shift 拖动旋转手柄时按 15° 吸附", () => {
    const onRotateCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[overlay]}
        selectedRevision={1}
        onRotateCommit={onRotateCommit}
      />,
    );
    const handle = screen.getByTestId("pdf-overlay-rotate-handle-1");
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 9,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 9,
      clientX: 40,
      clientY: 0,
      shiftKey: true,
    });
    fireEvent.pointerUp(handle, {
      pointerId: 9,
      clientX: 40,
      clientY: 0,
      shiftKey: true,
    });
    expect(onRotateCommit).toHaveBeenCalledWith(1, 15);
  });

  it("叠加对象超出页面范围时显示越界提示标记", () => {
    const onMoveCommit = vi.fn();
    render(
      <PdfOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        pageCssWidth={600}
        overlays={[
          { ...overlay, revision: 1, x: 100, y: 200 },
          { ...overlay, revision: 2, x: 560, y: 200, width: 80, height: 20 },
        ]}
        selectedRevision={null}
        onMoveCommit={onMoveCommit}
      />,
    );
    expect(screen.queryByTestId("pdf-overlay-out-of-bounds-1")).toBeNull();
    const badge = screen.getByTestId("pdf-overlay-out-of-bounds-2");
    expect(badge).toBeTruthy();
    expect(screen.getByTestId("pdf-overlay-2").getAttribute("data-out-of-bounds")).toBe(
      "true",
    );
    fireEvent.click(badge);
    expect(onMoveCommit).toHaveBeenCalledWith(2, 520, 200);
  });

  it("多选对齐按页计算左/中/右与顶/中/底位置 patch", () => {
    const overlays = [
      { ...overlay, revision: 1, x: 100, y: 200, width: 50, height: 20 },
      { ...overlay, revision: 2, x: 200, y: 300, width: 50, height: 20 },
    ];
    expect(computeAlignPatches(overlays, "left")).toEqual([
      { revision: 1, patch: { x: 100 } },
      { revision: 2, patch: { x: 100 } },
    ]);
    expect(computeAlignPatches(overlays, "center-x")).toEqual([
      { revision: 1, patch: { x: 150 } },
      { revision: 2, patch: { x: 150 } },
    ]);
    expect(computeAlignPatches(overlays, "right")).toEqual([
      { revision: 1, patch: { x: 200 } },
      { revision: 2, patch: { x: 200 } },
    ]);
    expect(computeAlignPatches(overlays, "bottom")).toEqual([
      { revision: 1, patch: { y: 200 } },
      { revision: 2, patch: { y: 200 } },
    ]);
    expect(computeAlignPatches(overlays, "center-y")).toEqual([
      { revision: 1, patch: { y: 250 } },
      { revision: 2, patch: { y: 250 } },
    ]);
    expect(computeAlignPatches(overlays, "top")).toEqual([
      { revision: 1, patch: { y: 300 } },
      { revision: 2, patch: { y: 300 } },
    ]);
  });

  it("旋转后的叠加对象按旋转包围盒判断越界并可夹取回页面内", () => {
    const box = { x: 580, y: 100, width: 5, height: 50 };
    const pageSize = { width: 600, height: 800 };
    expect(isBoxOutOfPage(box, pageSize, 0)).toBe(false);
    expect(isBoxOutOfPage(box, pageSize, -45)).toBe(true);
    const clamped = clampOverlayToPage(box, pageSize, -45);
    expect(
      isBoxOutOfPage({ ...box, ...clamped }, pageSize, -45),
    ).toBe(false);
  });

  it("页面尺寸推断兼容 90 度旋转并计算边界越界", () => {
    const size = pdfPageSizeFromViewport({
      width: 800,
      height: 600,
      transform: [0, 1, 1, 0, 0, 0],
    });
    expect(size).toEqual({ width: 600, height: 800 });
    expect(isBoxOutOfPage({ x: 560, y: 700, width: 50, height: 20 }, size)).toBe(
      true,
    );
    expect(isBoxOutOfPage({ x: 100, y: 100, width: 50, height: 20 }, size)).toBe(
      false,
    );
  });

  it("方向键微调步长：普通 1pt，Shift 10pt，PDF y 轴向上", () => {
    expect(pdfOverlayNudgeDelta("ArrowRight", false)).toEqual({ dx: 1, dy: 0 });
    expect(pdfOverlayNudgeDelta("ArrowLeft", true)).toEqual({ dx: -10, dy: 0 });
    expect(pdfOverlayNudgeDelta("ArrowUp", false)).toEqual({ dx: 0, dy: 1 });
    expect(pdfOverlayNudgeDelta("ArrowDown", true)).toEqual({ dx: 0, dy: -10 });
    expect(pdfOverlayNudgeDelta("Enter", false)).toBeNull();
  });
});
