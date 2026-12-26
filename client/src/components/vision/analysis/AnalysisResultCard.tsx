/**
 * AnalysisResultCard
 * 分析结果路由分发 — 不渲染具体内容，按 action 分发到子组件
 */
import MetadataResult from "./MetadataResult";
import ColorAnalysisResult from "./ColorAnalysisResult";
import ContentAnalysisResult from "./ContentAnalysisResult";
import CompareAnalysisResult from "./CompareAnalysisResult";
import FullAnalysisResult from "./FullAnalysisResult";
import VisionAnalysisResult from "./VisionAnalysisResult";
import OcrResult from "./OcrResult";
import ObjectDetectionResult from "./ObjectDetectionResult";
import SimilarityResult from "./SimilarityResult";
import SegmentResult from "./SegmentResult";
import DepthResult from "./DepthResult";
import DiagnosticsResult from "./DiagnosticsResult";
import PdfPagesResult from "./PdfPagesResult";

interface Props {
  data: Record<string, unknown>;
}

export default function AnalysisResultCard({ data }: Props) {
  /**
   * 2026-12-03：工具输出是**按分支嵌套**的（`{metadata}` / `{colors,metadata}` /
   * `{content,metadata}` / `{comparison}`），此前只检查顶层字段 ⇒ metadata/colors/content/
   * compare 四个分支全部落到裸 JSON 兜底。这里同时检查嵌套与旧版顶层两种形态。
   */
  const colors = (data.colors as Record<string, unknown> | undefined) ?? data;
  const content = (data.content as Record<string, unknown> | undefined) ?? data;
  const metadata =
    (data.metadata as Record<string, unknown> | undefined) ?? data;
  const comparison =
    (data.comparison as Record<string, unknown> | undefined) ?? data;

  // 根据 data 的结构判断分析类型
  if (data.diagnostics !== undefined) {
    return <DiagnosticsResult data={data} />;
  }
  if (Array.isArray(data.pdfPages)) {
    return <PdfPagesResult data={data} />;
  }
  if (
    data.similarity !== undefined ||
    data.allScores !== undefined ||
    data.mode !== undefined
  ) {
    return <SimilarityResult data={data} />;
  }
  if (
    data.masks !== undefined ||
    (Array.isArray(data.scores) && data.scores.length > 0)
  ) {
    return <SegmentResult data={data} />;
  }
  if (
    data.depth_image !== undefined ||
    data.min_depth !== undefined ||
    data.max_depth !== undefined
  ) {
    return <DepthResult data={data} />;
  }
  if (data.text !== undefined || data.blocks !== undefined) {
    return <OcrResult data={data} />;
  }
  if (data.objects !== undefined || data.count !== undefined) {
    return <ObjectDetectionResult data={data} />;
  }
  if (colors && content && data.colors && data.content) {
    return <FullAnalysisResult data={data} />;
  }
  if (
    colors.dominantColors !== undefined ||
    colors.palette !== undefined ||
    data.dominantColors !== undefined ||
    data.palette !== undefined
  ) {
    return <ColorAnalysisResult data={data} />;
  }
  if (
    content.sizeCategory !== undefined ||
    content.isSquare !== undefined ||
    data.sizeCategory !== undefined ||
    data.isSquare !== undefined
  ) {
    return <ContentAnalysisResult data={data} />;
  }
  if (
    comparison.sameDimensions !== undefined ||
    data.sameDimensions !== undefined
  ) {
    return <CompareAnalysisResult data={data} />;
  }
  if (data.description) {
    return <VisionAnalysisResult data={data} />;
  }
  if (
    metadata.fileSize !== undefined ||
    metadata.format !== undefined ||
    data.fileSize !== undefined ||
    data.format !== undefined
  ) {
    return <MetadataResult data={data} />;
  }

  // 兜底
  return (
    <pre className="m-0 whitespace-pre-wrap break-words text-[10px] text-gray-800 dark:text-[var(--color-text-primary)] font-mono bg-gray-100 dark:bg-black/15 p-1 rounded max-h-[200px] overflow-y-auto">
      {JSON.stringify(data, null, 2)}
    </pre>
  );
}
