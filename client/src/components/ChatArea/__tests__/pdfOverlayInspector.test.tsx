import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PdfOverlayInspector } from "../PdfOverlayInspector";
import type { OfficePdfOverlayInfo } from "../../../types/office";

const stamp: OfficePdfOverlayInfo = {
  revision: 2,
  action: "stamp",
  summary: "PDF stamp",
  page: 1,
  color: "#112233",
  opacity: 1,
  fontSize: 18,
  rotation: 0,
};

describe("PdfOverlayInspector", () => {
  it("编辑颜色、透明度、字号、旋转角并在失焦时提交 patch", () => {
    const onUpdate = vi.fn();
    render(<PdfOverlayInspector overlay={stamp} onUpdate={onUpdate} />);
    const color = screen.getByTestId(
      "pdf-overlay-inspector-color",
    ) as HTMLInputElement;
    fireEvent.change(color, { target: { value: "#ff0000" } });
    fireEvent.blur(color);
    expect(onUpdate).toHaveBeenCalledWith({ color: "#ff0000" });

    const opacity = screen.getByTestId(
      "pdf-overlay-inspector-opacity",
    ) as HTMLInputElement;
    fireEvent.change(opacity, { target: { value: "0.5" } });
    fireEvent.blur(opacity);
    expect(onUpdate).toHaveBeenCalledWith({ opacity: 0.5 });

    const fontSize = screen.getByTestId(
      "pdf-overlay-inspector-font-size",
    ) as HTMLInputElement;
    fireEvent.change(fontSize, { target: { value: "24" } });
    fireEvent.blur(fontSize);
    expect(onUpdate).toHaveBeenCalledWith({ font_size: 24 });

    const rotation = screen.getByTestId(
      "pdf-overlay-inspector-rotation",
    ) as HTMLInputElement;
    fireEvent.change(rotation, { target: { value: "30" } });
    fireEvent.blur(rotation);
    expect(onUpdate).toHaveBeenCalledWith({ rotation: 30 });
  });

  it("图片叠加隐藏颜色与字号，仅显示透明度与旋转", () => {
    render(
      <PdfOverlayInspector
        overlay={{
          revision: 3,
          action: "image_overlay",
          summary: "PDF image overlay",
          page: 1,
          opacity: 0.8,
          rotation: 15,
        }}
        onUpdate={() => {}}
      />,
    );
    expect(screen.queryByTestId("pdf-overlay-inspector-color")).toBeNull();
    expect(
      screen.queryByTestId("pdf-overlay-inspector-font-size"),
    ).toBeNull();
    expect(screen.getByTestId("pdf-overlay-inspector-opacity")).toBeTruthy();
    expect(screen.getByTestId("pdf-overlay-inspector-rotation")).toBeTruthy();
  });
});
