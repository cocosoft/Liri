import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  PdfFormOverlayLayer,
  initialPdfFormFieldValue,
  mapPdfRectToPercent,
} from "../PdfFormOverlayLayer";
import type { OfficePdfFormField } from "../../../types/office";

describe("mapPdfRectToPercent", () => {
  it("未旋转页面：PDF 左下角原点换算为左上角百分比", () => {
    const mapped = mapPdfRectToPercent(
      { x: 100, y: 100, width: 100, height: 20 },
      { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] },
    );
    expect(mapped.left).toBeCloseTo((100 / 600) * 100);
    expect(mapped.top).toBeCloseTo((680 / 800) * 100);
    expect(mapped.width).toBeCloseTo((100 / 600) * 100);
    expect(mapped.height).toBeCloseTo((20 / 800) * 100);
  });

  it("旋转 90° 页面：按变换矩阵映射四角并取包围盒", () => {
    const mapped = mapPdfRectToPercent(
      { x: 100, y: 200, width: 50, height: 30 },
      { width: 800, height: 600, transform: [0, 1, 1, 0, 0, 0] },
    );
    expect(mapped.left).toBeCloseTo((200 / 800) * 100);
    expect(mapped.top).toBeCloseTo((100 / 600) * 100);
    expect(mapped.width).toBeCloseTo((30 / 800) * 100);
    expect(mapped.height).toBeCloseTo((50 / 600) * 100);
  });

  it("单选组按控件 option 渲染 radio 并提交选择值", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <PdfFormOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        fields={[
          {
            name: "theme",
            type: "radio",
            value: "Light",
            options: ["Light", "Dark"],
            widgets: [
              {
                pageIndex: 0,
                x: 50,
                y: 200,
                width: 16,
                height: 16,
                option: "Light",
              },
              {
                pageIndex: 0,
                x: 100,
                y: 200,
                width: 16,
                height: 16,
                option: "Dark",
              },
            ],
          },
        ]}
        values={{ theme: "Light" }}
        onChange={onChange}
        onCommit={onCommit}
      />,
    );
    const radios = screen.getAllByTestId(
      "pdf-form-field-control-theme",
    ) as HTMLInputElement[];
    expect(radios).toHaveLength(2);
    expect(radios[0]?.type).toBe("radio");
    expect(radios[0]?.checked).toBe(true);
    expect(radios[1]?.checked).toBe(false);
    fireEvent.click(radios[1]!);
    expect(onChange).toHaveBeenCalledWith("theme", "Dark");
    expect(onCommit).toHaveBeenCalledWith("theme", "Dark");
  });

  it("文本输入框 Enter 失焦提交并将焦点移到下一个控件", () => {
    const onCommit = vi.fn();
    render(
      <div data-pdf-preview-root="">
        <PdfFormOverlayLayer
          pageNumber={1}
          pageViewport={{
            width: 600,
            height: 800,
            transform: [1, 0, 0, -1, 0, 800],
          }}
          fields={[
            {
              name: "first",
              type: "text",
              value: "",
              widgets: [
                { pageIndex: 0, x: 50, y: 300, width: 100, height: 20 },
              ],
            },
            {
              name: "second",
              type: "text",
              value: "",
              widgets: [
                { pageIndex: 0, x: 50, y: 200, width: 100, height: 20 },
              ],
            },
          ]}
          values={{ first: "next value" }}
          onChange={() => {}}
          onCommit={onCommit}
        />
      </div>,
    );
    const first = screen.getByTestId(
      "pdf-form-field-control-first",
    ) as HTMLInputElement;
    const second = screen.getByTestId(
      "pdf-form-field-control-second",
    ) as HTMLInputElement;
    first.focus();
    fireEvent.keyDown(first, { key: "Enter" });
    expect(second).toHaveFocus();
    expect(onCommit).toHaveBeenCalledWith("first", "next value");
    fireEvent.keyDown(second, { key: "Enter", shiftKey: true });
    expect(first).toHaveFocus();
  });

  it("Tab 在首尾控件之间循环，中间控件保持原生顺序", () => {
    render(
      <div data-pdf-preview-root="">
        <PdfFormOverlayLayer
          pageNumber={1}
          pageViewport={{
            width: 600,
            height: 800,
            transform: [1, 0, 0, -1, 0, 800],
          }}
          fields={[
            {
              name: "first",
              type: "text",
              value: "",
              widgets: [
                { pageIndex: 0, x: 50, y: 300, width: 100, height: 20 },
              ],
            },
            {
              name: "second",
              type: "text",
              value: "",
              widgets: [
                { pageIndex: 0, x: 50, y: 200, width: 100, height: 20 },
              ],
            },
          ]}
          values={{}}
          onChange={() => {}}
          onCommit={() => {}}
        />
      </div>,
    );
    const first = screen.getByTestId(
      "pdf-form-field-control-first",
    ) as HTMLInputElement;
    const second = screen.getByTestId(
      "pdf-form-field-control-second",
    ) as HTMLInputElement;
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "Tab" });
    expect(first).toHaveFocus();
    // 中间位置不拦截原生 Tab
    const middleEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    first.dispatchEvent(middleEvent);
    expect(middleEvent.defaultPrevented).toBe(false);
  });

  it("按页面视觉顺序（上→下、左→右）排序表单控件", () => {
    render(
      <PdfFormOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        fields={[
          {
            name: "bottom",
            type: "text",
            value: "",
            widgets: [{ pageIndex: 0, x: 50, y: 100, width: 80, height: 20 }],
          },
          {
            name: "topRight",
            type: "text",
            value: "",
            widgets: [{ pageIndex: 0, x: 200, y: 300, width: 80, height: 20 }],
          },
          {
            name: "topLeft",
            type: "text",
            value: "",
            widgets: [{ pageIndex: 0, x: 50, y: 300, width: 80, height: 20 }],
          },
        ]}
        values={{}}
        onChange={() => {}}
        onCommit={() => {}}
      />,
    );
    const ids = screen
      .getAllByTestId(/^pdf-form-field-control-/)
      .map((node) => node.getAttribute("data-testid"));
    expect(ids).toEqual([
      "pdf-form-field-control-topLeft",
      "pdf-form-field-control-topRight",
      "pdf-form-field-control-bottom",
    ]);
  });

  it("必填复选框/单选组未填时外层显示红色描边", () => {
    render(
      <PdfFormOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        fields={[
          {
            name: "agree",
            type: "checkbox",
            value: false,
            required: true,
            widgets: [{ pageIndex: 0, x: 50, y: 300, width: 16, height: 16 }],
          },
          {
            name: "theme",
            type: "radio",
            value: "",
            required: true,
            options: ["A", "B"],
            widgets: [
              {
                pageIndex: 0,
                x: 50,
                y: 250,
                width: 16,
                height: 16,
                option: "A",
              },
            ],
          },
        ]}
        values={{}}
        onChange={() => {}}
        onCommit={() => {}}
      />,
    );
    expect(
      screen.getByTestId("pdf-form-field-agree").className,
    ).toContain("ring-red-400");
    expect(
      screen.getByTestId("pdf-form-field-theme").className,
    ).toContain("ring-red-400");
  });

  it("只读字段禁用控件，other 类型字段不渲染", () => {
    render(
      <PdfFormOverlayLayer
        pageNumber={1}
        pageViewport={{
          width: 600,
          height: 800,
          transform: [1, 0, 0, -1, 0, 800],
        }}
        fields={[
          {
            name: "locked",
            type: "text",
            value: "RO",
            readOnly: true,
            widgets: [
              { pageIndex: 0, x: 50, y: 200, width: 100, height: 20 },
            ],
          },
          {
            name: "signature",
            type: "other",
            widgets: [
              { pageIndex: 0, x: 50, y: 150, width: 100, height: 20 },
            ],
          },
        ]}
        values={{}}
        onChange={() => {}}
        onCommit={() => {}}
      />,
    );
    const locked = screen.getByTestId(
      "pdf-form-field-control-locked",
    ) as HTMLInputElement;
    expect(locked.disabled).toBe(true);
    expect(screen.queryByTestId("pdf-form-field-control-signature")).toBeNull();
  });

  it("成功写回字段可显示短暂高亮环", () => {
    const props = {
      pageNumber: 1,
      pageViewport: {
        width: 600,
        height: 800,
        transform: [1, 0, 0, -1, 0, 800],
      },
      fields: [
        {
          name: "name",
          type: "text" as const,
          value: "Alice",
          widgets: [{ pageIndex: 0, x: 50, y: 200, width: 100, height: 20 }],
        },
      ],
      values: { name: "Alice" },
      onChange: () => {},
      onCommit: () => {},
    };
    const { rerender } = render(<PdfFormOverlayLayer {...props} />);
    expect(
      screen
        .getByTestId("pdf-form-field-name")
        .getAttribute("data-highlighted"),
    ).toBeNull();
    rerender(
      <PdfFormOverlayLayer {...props} highlightedField="name" />,
    );
    expect(
      screen
        .getByTestId("pdf-form-field-name")
        .getAttribute("data-highlighted"),
    ).toBe("true");
  });

  it("必填字段为空时标记 aria-invalid，填写后清除", () => {
    const viewport = {
      width: 600,
      height: 800,
      transform: [1, 0, 0, -1, 0, 800],
    };
    const fields = [
      {
        name: "email",
        type: "text" as const,
        value: "",
        required: true,
        widgets: [
          { pageIndex: 0, x: 50, y: 200, width: 100, height: 20 },
        ],
      },
    ];
    const { rerender } = render(
      <PdfFormOverlayLayer
        pageNumber={1}
        pageViewport={viewport}
        fields={fields}
        values={{}}
        onChange={() => {}}
        onCommit={() => {}}
      />,
    );
    const empty = screen.getByTestId(
      "pdf-form-field-control-email",
    ) as HTMLInputElement;
    expect(empty.getAttribute("aria-required")).toBe("true");
    expect(empty.getAttribute("aria-invalid")).toBe("true");
    rerender(
      <PdfFormOverlayLayer
        pageNumber={1}
        pageViewport={viewport}
        fields={fields}
        values={{ email: "a@b.c" }}
        onChange={() => {}}
        onCommit={() => {}}
      />,
    );
    expect(
      screen
        .getByTestId("pdf-form-field-control-email")
        .getAttribute("aria-invalid"),
    ).toBeNull();
  });

  it("字段初始值：复选框布尔、数组取首项、空值为空串", () => {
    const base: OfficePdfFormField = { name: "f", type: "text" };
    expect(initialPdfFormFieldValue({ ...base, value: "x" })).toBe("x");
    expect(
      initialPdfFormFieldValue({
        ...base,
        type: "checkbox",
        value: true,
      }),
    ).toBe(true);
    expect(
      initialPdfFormFieldValue({
        ...base,
        type: "dropdown",
        value: ["B", "C"],
      }),
    ).toBe("B");
    expect(
      initialPdfFormFieldValue({
        ...base,
        type: "optionList",
        value: ["A", "C"],
      }),
    ).toEqual(["A", "C"]);
    expect(initialPdfFormFieldValue(base)).toBe("");
  });
});
