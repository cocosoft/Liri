/**
 * 2026-12-03：image_analysis 输出按分支嵌套（metadata / colors / content / comparison）。
 * 此前 AnalysisResultCard 只看顶层字段，四个分支都落到裸 JSON 兜底。
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import AnalysisResultCard from "../ImageToolResult/analysis/AnalysisResultCard";

describe("AnalysisResultCard — 嵌套分支路由", () => {
  it("metadata 分支 ⇒ MetadataResult", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{ metadata: { fileSize: 1024, format: "png" } }}
      />,
    );
    expect(container.textContent).toContain("image.imageMetadata");
  });

  it("colors 分支 ⇒ ColorAnalysisResult", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{
          colors: { dominantColors: [], palette: "monochrome" },
          metadata: { fileSize: 1 },
        }}
      />,
    );
    expect(container.textContent).toContain("image.colorAnalysis");
  });

  it("content 分支 ⇒ ContentAnalysisResult", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{
          content: { sizeCategory: "medium" },
          metadata: { fileSize: 1 },
        }}
      />,
    );
    expect(container.textContent).toContain("image.contentAnalysis");
  });

  it("comparison 分支 ⇒ CompareAnalysisResult", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{ comparison: { sameDimensions: true, sameFormat: true } }}
      />,
    );
    expect(container.textContent).toContain("image.compareResult");
  });

  it("full 分支 ⇒ 元数据 + 色彩 + 内容组合", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{
          metadata: { fileSize: 1, format: "png" },
          colors: { dominantColors: [], palette: "x" },
          content: { sizeCategory: "medium" },
        }}
      />,
    );
    expect(container.textContent).toContain("image.imageMetadata");
    expect(container.textContent).toContain("image.colorAnalysis");
    expect(container.textContent).toContain("image.contentAnalysis");
  });

  it("vision 分支保持原有识别", () => {
    const { container } = render(
      <AnalysisResultCard data={{ description: "一只猫" }} />,
    );
    expect(container.textContent).toContain("image.visionAnalysis");
  });
});
