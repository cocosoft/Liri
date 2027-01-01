import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PdfOverlayInspector } from "../PdfOverlayInspector";
import { PdfOverlayMultiInspector } from "../PdfOverlayMultiInspector";
import { overlayCreateOperation } from "../usePdfOverlayEditing";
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

    const width = screen.getByTestId(
      "pdf-overlay-inspector-width",
    ) as HTMLInputElement;
    fireEvent.change(width, { target: { value: "180" } });
    fireEvent.blur(width);
    expect(onUpdate).toHaveBeenCalledWith({ width: 180 });

    const height = screen.getByTestId(
      "pdf-overlay-inspector-height",
    ) as HTMLInputElement;
    fireEvent.change(height, { target: { value: "60" } });
    fireEvent.blur(height);
    expect(onUpdate).toHaveBeenCalledWith({ height: 60 });

    const borderWidth = screen.getByTestId(
      "pdf-overlay-inspector-border-width",
    ) as HTMLInputElement;
    fireEvent.change(borderWidth, { target: { value: "3" } });
    fireEvent.blur(borderWidth);
    expect(onUpdate).toHaveBeenCalledWith({ border_width: 3 });

    const borderColor = screen.getByTestId(
      "pdf-overlay-inspector-border-color",
    ) as HTMLInputElement;
    fireEvent.change(borderColor, { target: { value: "#00aa00" } });
    fireEvent.blur(borderColor);
    expect(onUpdate).toHaveBeenCalledWith({ border_color: "#00aa00" });

    const borderRadius = screen.getByTestId(
      "pdf-overlay-inspector-border-radius",
    ) as HTMLInputElement;
    fireEvent.change(borderRadius, { target: { value: "8" } });
    fireEvent.blur(borderRadius);
    expect(onUpdate).toHaveBeenCalledWith({ border_radius: 8 });

    const borderStyle = screen.getByTestId(
      "pdf-overlay-inspector-border-style",
    ) as HTMLSelectElement;
    fireEvent.change(borderStyle, { target: { value: "dashed" } });
    expect(onUpdate).toHaveBeenCalledWith({ border_style: "dashed" });

    const fillEnabled = screen.getByTestId(
      "pdf-overlay-inspector-fill-enabled",
    ) as HTMLInputElement;
    fireEvent.click(fillEnabled);
    expect(onUpdate).toHaveBeenCalledWith({ fill_color: "#ffffff" });
    fireEvent.click(fillEnabled);
    expect(onUpdate).toHaveBeenCalledWith({ fill_color: "" });

    const bold = screen.getByTestId(
      "pdf-overlay-inspector-bold",
    ) as HTMLInputElement;
    fireEvent.click(bold);
    expect(onUpdate).toHaveBeenCalledWith({ bold: true });

    const textShadow = screen.getByTestId(
      "pdf-overlay-inspector-text-shadow",
    ) as HTMLInputElement;
    fireEvent.click(textShadow);
    expect(onUpdate).toHaveBeenCalledWith({ text_shadow: true });
    expect(
      screen.queryByTestId("pdf-overlay-inspector-text-shadow-color"),
    ).toBeNull();

    const textStroke = screen.getByTestId(
      "pdf-overlay-inspector-text-stroke",
    ) as HTMLInputElement;
    fireEvent.click(textStroke);
    expect(onUpdate).toHaveBeenCalledWith({ text_stroke: true });

    const align = screen.getByTestId(
      "pdf-overlay-inspector-text-align",
    ) as HTMLSelectElement;
    fireEvent.change(align, { target: { value: "left" } });
    expect(onUpdate).toHaveBeenCalledWith({ text_align: "left" });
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
          imagePath: "/docs/old.png",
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
    expect(
      screen.getByTestId("pdf-overlay-inspector-image-path"),
    ).toBeTruthy();
    expect(screen.getByTestId("pdf-overlay-inspector-width")).toBeTruthy();
    expect(screen.getByTestId("pdf-overlay-inspector-height")).toBeTruthy();
  });

  it("副本按钮触发 onDuplicate，文本/图片叠加显示复制按钮", () => {
    const onDuplicate = vi.fn();
    render(
      <PdfOverlayInspector
        overlay={{ ...stamp, text: "APPROVED" }}
        onDuplicate={onDuplicate}
        onUpdate={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("pdf-overlay-inspector-duplicate"));
    expect(onDuplicate).toHaveBeenCalledTimes(1);
  });

  it("overlayCreateOperation 还原文本/印章/图片创建操作并偏移 12pt", () => {
    expect(
      overlayCreateOperation({
        ...stamp,
        revision: 1,
        text: "APPROVED",
        x: 100,
        y: 200,
        borderWidth: 3,
        borderColor: "#00AA00",
        fillColor: "#FFFF00",
        borderRadius: 8,
        borderStyle: "dashed",
        bold: true,
        textAlign: "left",
        textShadow: true,
        textStroke: true,
        gradientStartColor: "#ff0000",
        gradientEndColor: "#00ff00",
        textShadowColor: "#123456",
        textShadowOffset: 4,
        textShadowAngle: 120,
        textStrokeColor: "#654321",
        textStrokeWidth: 1.5,
      }),
    ).toMatchObject({
      action: "stamp",
      page: 1,
      x: 112,
      y: 188,
      text: "APPROVED",
      border_width: 3,
      border_color: "#00AA00",
      fill_color: "#FFFF00",
      border_radius: 8,
      border_style: "dashed",
      bold: true,
      text_align: "left",
      text_shadow: true,
      text_stroke: true,
      gradient_start_color: "#ff0000",
      gradient_end_color: "#00ff00",
      text_shadow_color: "#123456",
      text_shadow_offset: 4,
      text_shadow_angle: 120,
      text_stroke_color: "#654321",
      text_stroke_width: 1.5,
    });
    expect(
      overlayCreateOperation({
        revision: 2,
        action: "text_overlay",
        summary: "text",
        page: 2,
        x: 50,
        y: 60,
        text: "Hi",
        fontSize: 16,
        color: "#111111",
      }),
    ).toMatchObject({
      action: "text_overlay",
      page: 2,
      x: 62,
      y: 48,
      text: "Hi",
      font_size: 16,
    });
    expect(
      overlayCreateOperation({
        revision: 3,
        action: "image_overlay",
        summary: "image",
        page: 1,
        imagePath: "/docs/logo.png",
        width: 100,
        height: 50,
      }),
    ).toMatchObject({
      action: "image_overlay",
      image_path: "/docs/logo.png",
      width: 100,
      height: 50,
    });
    expect(
      overlayCreateOperation({
        revision: 4,
        action: "annotation",
        summary: "annotation",
        page: 2,
        x: 60,
        y: 300,
        width: 200,
        height: 60,
        text: "note body",
        color: "#112233",
        fontSize: 12,
        annotationType: "note",
      }),
    ).toMatchObject({
      action: "annotation",
      annotation_type: "note",
      page: 2,
      x: 72,
      y: 288,
      width: 200,
      height: 60,
      text: "note body",
      font_size: 12,
    });
  });

  it("批注类型可在便签与高亮间切换，无文本时禁用便签选项", () => {
    const onUpdate = vi.fn();
    const { rerender } = render(
      <PdfOverlayInspector
        overlay={{
          revision: 1,
          action: "annotation",
          summary: "annotation",
          page: 1,
          text: "note body",
          annotationType: "note",
        }}
        onUpdate={onUpdate}
      />,
    );
    const select = screen.getByTestId(
      "pdf-overlay-inspector-annotation-type",
    ) as HTMLSelectElement;
    expect(select.value).toBe("note");
    fireEvent.change(select, { target: { value: "highlight" } });
    expect(onUpdate).toHaveBeenCalledWith({ annotation_type: "highlight" });

    rerender(
      <PdfOverlayInspector
        overlay={{
          revision: 2,
          action: "annotation",
          summary: "annotation",
          page: 1,
          annotationType: "highlight",
        }}
        onUpdate={onUpdate}
      />,
    );
    const select2 = screen.getByTestId(
      "pdf-overlay-inspector-annotation-type",
    ) as HTMLSelectElement;
    expect(select2.value).toBe("highlight");
    const noteOption = screen
      .getByTestId("pdf-overlay-inspector-annotation-type")
      .querySelector('option[value="note"]') as HTMLOptionElement;
    expect(noteOption.disabled).toBe(true);
  });

  it("便签批注使用多行文本域并保留换行提交", () => {
    const onUpdate = vi.fn();
    render(
      <PdfOverlayInspector
        overlay={{
          revision: 7,
          action: "annotation",
          summary: "note",
          page: 1,
          annotationType: "note",
          text: "第一行\n第二行",
        }}
        onUpdate={onUpdate}
      />,
    );
    const input = screen.getByTestId(
      "pdf-overlay-inspector-text",
    ) as HTMLTextAreaElement;
    expect(input.tagName).toBe("TEXTAREA");
    fireEvent.change(input, {
      target: { value: "第一行\n第二行\n第三行" },
    });
    fireEvent.blur(input);
    expect(onUpdate).toHaveBeenCalledWith({
      text: "第一行\n第二行\n第三行",
    });
  });

  it("批注叠加同样显示复制按钮", () => {
    render(
      <PdfOverlayInspector
        overlay={{
          revision: 9,
          action: "annotation",
          summary: "annotation",
          page: 1,
          text: "note",
          annotationType: "note",
        }}
        onDuplicate={() => {}}
        onUpdate={() => {}}
      />,
    );
    expect(
      screen.getByTestId("pdf-overlay-inspector-duplicate"),
    ).toBeTruthy();
  });

  it("印章内容可编辑并提交 text，空内容不提交", () => {
    const onUpdate = vi.fn();
    render(
      <PdfOverlayInspector
        overlay={{ ...stamp, text: "APPROVED" }}
        onUpdate={onUpdate}
      />,
    );
    const input = screen.getByTestId(
      "pdf-overlay-inspector-text",
    ) as HTMLInputElement;
    expect(input.value).toBe("APPROVED");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.blur(input);
    expect(onUpdate).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "FINAL" } });
    fireEvent.blur(input);
    expect(onUpdate).toHaveBeenCalledWith({ text: "FINAL" });
  });

  it("文本叠加可设置字体文件并提交 font_path", () => {
    const onUpdate = vi.fn();
    render(
      <PdfOverlayInspector
        overlay={{
          revision: 6,
          action: "text_overlay",
          summary: "text",
          page: 1,
          text: "Hello",
        }}
        fontSuggestions={["/docs/custom.ttf"]}
        onUpdate={onUpdate}
      />,
    );
    const input = screen.getByTestId(
      "pdf-overlay-inspector-font-path",
    ) as HTMLInputElement;
    expect(
      document.querySelectorAll("#pdf-overlay-inspector-font-paths option"),
    ).toHaveLength(1);
    fireEvent.change(input, { target: { value: "/docs/custom.ttf" } });
    fireEvent.blur(input);
    expect(onUpdate).toHaveBeenCalledWith({ font_path: "/docs/custom.ttf" });
  });

  it("启用文字阴影后可设置阴影颜色与偏移", () => {
    const onUpdate = vi.fn();
    render(
      <PdfOverlayInspector
        overlay={{ ...stamp, text: "APPROVED", textShadow: true }}
        onUpdate={onUpdate}
      />,
    );
    const color = screen.getByTestId(
      "pdf-overlay-inspector-text-shadow-color",
    ) as HTMLInputElement;
    fireEvent.change(color, { target: { value: "#ff0000" } });
    fireEvent.blur(color);
    expect(onUpdate).toHaveBeenCalledWith({ text_shadow_color: "#ff0000" });
    const offset = screen.getByTestId(
      "pdf-overlay-inspector-text-shadow-offset",
    ) as HTMLInputElement;
    fireEvent.change(offset, { target: { value: "4" } });
    fireEvent.blur(offset);
    expect(onUpdate).toHaveBeenCalledWith({ text_shadow_offset: 4 });
    const angle = screen.getByTestId(
      "pdf-overlay-inspector-text-shadow-angle",
    ) as HTMLInputElement;
    fireEvent.change(angle, { target: { value: "135" } });
    fireEvent.blur(angle);
    expect(onUpdate).toHaveBeenCalledWith({ text_shadow_angle: 135 });
  });

  it("启用文字描边后可设置描边颜色与宽度", () => {
    const onUpdate = vi.fn();
    render(
      <PdfOverlayInspector
        overlay={{ ...stamp, text: "APPROVED", textStroke: true }}
        onUpdate={onUpdate}
      />,
    );
    const color = screen.getByTestId(
      "pdf-overlay-inspector-text-stroke-color",
    ) as HTMLInputElement;
    fireEvent.change(color, { target: { value: "#ff0000" } });
    fireEvent.blur(color);
    expect(onUpdate).toHaveBeenCalledWith({ text_stroke_color: "#ff0000" });
    const width = screen.getByTestId(
      "pdf-overlay-inspector-text-stroke-width",
    ) as HTMLInputElement;
    fireEvent.change(width, { target: { value: "1.5" } });
    fireEvent.blur(width);
    expect(onUpdate).toHaveBeenCalledWith({ text_stroke_width: 1.5 });
  });

  it("启用文字渐变后可设置起止颜色并提交两个颜色字段", () => {
    const onUpdate = vi.fn();
    const { rerender } = render(
      <PdfOverlayInspector overlay={stamp} onUpdate={onUpdate} />,
    );
    const checkbox = screen.getByTestId(
      "pdf-overlay-inspector-gradient-enabled",
    ) as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(onUpdate).toHaveBeenCalledWith({
      gradient_start_color: "#000000",
      gradient_end_color: "#3366ff",
    });
    expect(
      screen.queryByTestId("pdf-overlay-inspector-gradient-start"),
    ).toBeNull();
    rerender(
      <PdfOverlayInspector
        overlay={{
          ...stamp,
          gradientStartColor: "#ff0000",
          gradientEndColor: "#0000ff",
        }}
        onUpdate={onUpdate}
      />,
    );
    const end = screen.getByTestId(
      "pdf-overlay-inspector-gradient-end",
    ) as HTMLInputElement;
    fireEvent.change(end, { target: { value: "#00ff00" } });
    fireEvent.blur(end);
    expect(onUpdate).toHaveBeenCalledWith({
      gradient_start_color: "#ff0000",
      gradient_end_color: "#00ff00",
    });
    fireEvent.click(
      screen.getByTestId("pdf-overlay-inspector-gradient-enabled"),
    );
    expect(onUpdate).toHaveBeenCalledWith({
      gradient_start_color: "",
      gradient_end_color: "",
    });
  });

  it("文本叠加不显示宽高输入", () => {
    render(
      <PdfOverlayInspector
        overlay={{
          revision: 5,
          action: "text_overlay",
          summary: "text",
          page: 1,
          text: "Hello",
        }}
        onUpdate={() => {}}
      />,
    );
    expect(screen.queryByTestId("pdf-overlay-inspector-width")).toBeNull();
    expect(screen.queryByTestId("pdf-overlay-inspector-height")).toBeNull();
  });

  it("多选属性面板批量提交透明度、旋转与颜色", () => {
    const onUpdate = vi.fn();
    render(
      <PdfOverlayMultiInspector
        overlays={[
          { ...stamp, revision: 1, opacity: 1, rotation: 0 },
          { ...stamp, revision: 2, opacity: 1, rotation: 0 },
        ]}
        onUpdate={onUpdate}
      />,
    );
    expect(screen.getByTestId("pdf-overlay-multi-inspector")).toHaveTextContent(
      "已选 2 个叠加对象",
    );
    const opacity = screen.getByTestId(
      "pdf-overlay-multi-opacity",
    ) as HTMLInputElement;
    fireEvent.change(opacity, { target: { value: "0.4" } });
    fireEvent.blur(opacity);
    expect(onUpdate).toHaveBeenCalledWith({ opacity: 0.4 });
    const rotation = screen.getByTestId(
      "pdf-overlay-multi-rotation",
    ) as HTMLInputElement;
    fireEvent.change(rotation, { target: { value: "45" } });
    fireEvent.blur(rotation);
    expect(onUpdate).toHaveBeenCalledWith({ rotation: 45 });
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-replace-color"));
    expect(onUpdate).toHaveBeenCalledWith({ color: "#112233" });

    const width = screen.getByTestId(
      "pdf-overlay-multi-width",
    ) as HTMLInputElement;
    fireEvent.change(width, { target: { value: "200" } });
    fireEvent.blur(width);
    expect(onUpdate).toHaveBeenCalledWith({ width: 200 });
    const height = screen.getByTestId(
      "pdf-overlay-multi-height",
    ) as HTMLInputElement;
    fireEvent.change(height, { target: { value: "80" } });
    fireEvent.blur(height);
    expect(onUpdate).toHaveBeenCalledWith({ height: 80 });
  });

  it("多选包含图片叠加时隐藏颜色，保留透明度与旋转", () => {
    render(
      <PdfOverlayMultiInspector
        overlays={[
          { ...stamp, revision: 1 },
          {
            revision: 2,
            action: "image_overlay",
            summary: "image",
            page: 1,
          },
        ]}
        onUpdate={() => {}}
      />,
    );
    expect(screen.queryByTestId("pdf-overlay-multi-color")).toBeNull();
    expect(screen.getByTestId("pdf-overlay-multi-rotation")).toBeTruthy();
    expect(screen.getByTestId("pdf-overlay-multi-opacity")).toBeTruthy();
    expect(screen.getByTestId("pdf-overlay-multi-width")).toBeTruthy();
    expect(screen.getByTestId("pdf-overlay-multi-height")).toBeTruthy();
  });

  it("多选面板支持复制所选与删除所选", () => {
    const onDuplicate = vi.fn();
    const onDelete = vi.fn();
    const onRotate = vi.fn();
    const onScale = vi.fn();
    const onAlign = vi.fn();
    render(
      <PdfOverlayMultiInspector
        overlays={[
          { ...stamp, revision: 1 },
          { ...stamp, revision: 2 },
        ]}
        onUpdate={() => {}}
        onRotate={onRotate}
        onScale={onScale}
        onAlign={onAlign}
        onDuplicate={onDuplicate}
        onDelete={onDelete}
      />,
    );
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-duplicate"));
    expect(onDuplicate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-delete"));
    expect(onDelete).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-rotate-left"));
    expect(onRotate).toHaveBeenCalledWith(-15);
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-rotate-right"));
    expect(onRotate).toHaveBeenCalledWith(15);
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-scale-down"));
    expect(onScale).toHaveBeenCalledWith(0.9);
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-scale-up"));
    expect(onScale).toHaveBeenCalledWith(1.1);
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-align-left"));
    expect(onAlign).toHaveBeenCalledWith("left");
    fireEvent.click(screen.getByTestId("pdf-overlay-multi-align-top"));
    expect(onAlign).toHaveBeenCalledWith("top");
  });

  it("多选包含文本叠加时隐藏批量宽高输入", () => {
    render(
      <PdfOverlayMultiInspector
        overlays={[
          { ...stamp, revision: 1 },
          {
            revision: 2,
            action: "text_overlay",
            summary: "text",
            page: 1,
            text: "Hi",
          },
        ]}
        onUpdate={() => {}}
      />,
    );
    expect(screen.queryByTestId("pdf-overlay-multi-width")).toBeNull();
    expect(screen.queryByTestId("pdf-overlay-multi-height")).toBeNull();
  });

  it("图片叠加可替换图片路径并提交 image_path", () => {
    const onUpdate = vi.fn();
    render(
      <PdfOverlayInspector
        overlay={{
          revision: 4,
          action: "image_overlay",
          summary: "PDF image overlay",
          page: 1,
          imagePath: "/docs/old.png",
        }}
        imageSuggestions={["/docs/new.png"]}
        onUpdate={onUpdate}
      />,
    );
    const input = screen.getByTestId(
      "pdf-overlay-inspector-image-path",
    ) as HTMLInputElement;
    expect(input.value).toBe("/docs/old.png");
    expect(
      document.querySelectorAll("#pdf-overlay-inspector-image-paths option"),
    ).toHaveLength(1);
    fireEvent.change(input, { target: { value: "/docs/new.png" } });
    fireEvent.blur(input);
    expect(onUpdate).toHaveBeenCalledWith({ image_path: "/docs/new.png" });
  });
});
