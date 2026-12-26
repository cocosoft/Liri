/**
 * 2026-12-03：image_analysis 输出按分支嵌套（metadata / colors / content / comparison）。
 * 此前 AnalysisResultCard 只看顶层字段，四个分支都落到裸 JSON 兜底。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import AnalysisResultCard from "../../vision/analysis/AnalysisResultCard";
import VisionResultCard from "../../vision/VisionResultCard";
import { visionResultToText } from "../../vision/visionResultText";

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

  it("similarity 分支 ⇒ SimilarityResult", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{
          similarity: 0.9,
          label: "cat",
          mode: "image_vs_text",
          allScores: { cat: 0.9, dog: 0.1 },
        }}
      />,
    );
    expect(container.textContent).toContain("image.similarityResult");
  });

  it("segment 分支（masks）⇒ SegmentResult", () => {
    const { container } = render(
      <AnalysisResultCard data={{ masks: ["abc"], scores: [0.8] }} />,
    );
    expect(container.textContent).toContain("image.segmentResult");
  });

  it("depth 分支（depth_image）⇒ DepthResult", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{ depth_image: "abc", min_depth: 0.1, max_depth: 2 }}
      />,
    );
    expect(container.textContent).toContain("image.depthResult");
  });

  it("diagnostics 分支 ⇒ DiagnosticsResult", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{
          diagnostics: {
            engines: { sharp: true, ffmpeg: true, ffprobe: true },
            worker: { reachable: false, error: "no python" },
            cloudVision: { configured: false },
          },
        }}
      />,
    );
    expect(container.textContent).toContain("image.diagnosticsResult");
  });

  it("full + prompt ⇒ 组合结果包含视觉描述", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{
          metadata: { fileSize: 1, format: "png" },
          colors: { dominantColors: [], palette: "x" },
          content: { sizeCategory: "medium" },
          description: "一只猫",
        }}
      />,
    );
    expect(container.textContent).toContain("image.visionAnalysis");
    expect(container.textContent).toContain("一只猫");
  });

  it("VisionResultCard：video_analysis 走视频结果卡片", () => {
    const { container } = render(
      <VisionResultCard
        toolName="video_analysis"
        data={{
          summary: "视频汇总文本",
          frameCount: 1,
          durationMs: 1000,
          frames: [{ index: 1, timestamp: 2.5, analysis: "画面描述" }],
        }}
      />,
    );
    expect(container.textContent).toContain("image.videoAnalysis");
    expect(container.textContent).toContain("视频汇总文本");
    expect(container.textContent).toContain("画面描述");
  });

  it("VisionResultCard：browser_vision 走浏览器视觉结果卡片", () => {
    const { container } = render(
      <VisionResultCard
        toolName="browser_vision"
        data={{
          analysis: "页面分析文本",
          prompt: "Describe the page",
          screenshotPath: "/tmp/shot.jpg",
          durationMs: 1200,
        }}
      />,
    );
    expect(container.textContent).toContain("image.browserVisionAnalysis");
    expect(container.textContent).toContain("页面分析文本");
    expect(container.textContent).toContain("/tmp/shot.jpg");
  });

  it("VisionResultCard：computer_use 截图分析走桌面截图卡片", () => {
    const { container } = render(
      <VisionResultCard
        toolName="computer_use"
        data={{
          analyzed: true,
          analysis: "桌面分析文本",
          path: "/tmp/desktop.jpg",
          width: 1280,
          height: 720,
          format: "jpeg",
          size: 2048,
        }}
      />,
    );
    expect(container.textContent).toContain("image.desktopScreenshotAnalysis");
    expect(container.textContent).toContain("桌面分析文本");
    expect(container.textContent).toContain("/tmp/desktop.jpg");
  });

  it("视频逐帧结果时间戳可点击跳转", () => {
    const onSeek = vi.fn();
    const { getByText } = render(
      <VisionResultCard
        toolName="video_analysis"
        onSeekTimestamp={onSeek}
        data={{
          summary: "汇总",
          frameCount: 1,
          frames: [{ index: 1, timestamp: 65, analysis: "画面" }],
        }}
      />,
    );
    fireEvent.click(getByText("[1] 1:05"));
    expect(onSeek).toHaveBeenCalledWith(65);
  });

  it("segment 结果可展示 mask 与得分", () => {
    const { container } = render(
      <AnalysisResultCard data={{ masks: ["abc"], scores: [0.8] }} />,
    );
    expect(container.textContent).toContain("image.segmentResult");
    expect(container.querySelector("img")?.getAttribute("src")).toContain(
      "data:image/png;base64,abc",
    );
  });

  it("视频逐帧结果可按时间点生成缩略图 URL", () => {
    const { container } = render(
      <VisionResultCard
        toolName="video_analysis"
        videoUrl="/v1/videos/static/2026-12-25/demo.mp4"
        data={{
          summary: "汇总",
          frameCount: 1,
          frames: [{ index: 1, timestamp: 65, analysis: "画面" }],
        }}
      />,
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toContain("/v1/videos/thumbnail?path=");
    expect(img?.getAttribute("src")).toContain("&t=65");
  });

  it("pdfPages 分支 ⇒ PdfPagesResult 并支持多页复制文本", () => {
    const { container } = render(
      <AnalysisResultCard
        data={{
          pdfPages: [
            { page: 1, metadata: { fileSize: 1, format: "jpeg" } },
            { page: 2, description: "第二页文字" },
          ],
          pdfFailedPages: [{ page: 3, error: "bad page" }],
        }}
      />,
    );
    expect(container.textContent).toContain("image.pdfPagesResult");
    expect(container.textContent).toContain("image.pdfPageLabel");
    expect(container.textContent).toContain("第二页文字");
    expect(container.textContent).toContain("image.pdfFailedPages");
    const text = visionResultToText({
      pdfPages: [{ page: 2, description: "第二页文字" }],
    });
    expect(text).toContain("Page 2");
    expect(text).toContain("第二页文字");
  });

  it("visionResultToText 提取视频/图片文本并正确格式化", () => {
    expect(
      visionResultToText({
        summary: "视频汇总",
        frameCount: 1,
        frames: [{ index: 1, timestamp: 65, analysis: "画面" }],
      }),
    ).toContain("[1] 1:05 画面");
    expect(visionResultToText({ description: "描述" })).toBe("描述");
    expect(visionResultToText({ text: "OCR 文本" })).toBe("OCR 文本");
    expect(visionResultToText({ arbitrary: 1 })).toContain('"arbitrary": 1');
  });

  it("VisionResultCard 提供复制/下载结果按钮", () => {
    const { container } = render(
      <VisionResultCard data={{ description: "可复制结果" }} />,
    );
    expect(container.textContent).toContain("image.copyResult");
    expect(container.textContent).toContain("image.downloadResult");
  });
});
