import { describe, expect, it } from "vitest";
import {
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
    expect(initialPdfFormFieldValue(base)).toBe("");
  });
});
