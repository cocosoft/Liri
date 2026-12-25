/**
 * PdfPagesResult — PDF 多页分析结果（逐页展示 + 失败页）
 */
import { useTranslation } from "react-i18next";
import MetadataResult from "./MetadataResult";
import ColorAnalysisResult from "./ColorAnalysisResult";
import ContentAnalysisResult from "./ContentAnalysisResult";
import VisionAnalysisResult from "./VisionAnalysisResult";

interface PageData {
  page?: number;
  metadata?: Record<string, unknown>;
  colors?: Record<string, unknown>;
  content?: Record<string, unknown>;
  description?: string;
}

interface FailedPage {
  page?: number;
  error?: string;
}

interface Props {
  data: Record<string, unknown>;
}

export default function PdfPagesResult({ data }: Props) {
  const { t } = useTranslation();
  const pages = Array.isArray(data.pdfPages)
    ? (data.pdfPages as PageData[])
    : [];
  const failedPages = Array.isArray(data.pdfFailedPages)
    ? (data.pdfFailedPages as FailedPage[])
    : [];

  return (
    <div className="space-y-2">
      <div className="text-[10px] font-medium text-gray-300">
        {t("image.pdfPagesResult")} ({pages.length})
      </div>
      {pages.map((page, idx) => {
        const pageNo = page.page ?? idx + 1;
        return (
          <div
            key={pageNo}
            className="space-y-2 rounded border border-gray-700/30 p-2"
          >
            <div className="text-[10px] text-gray-400">
              {t("image.pdfPageLabel", { page: pageNo })}
            </div>
            {page.metadata && (
              <MetadataResult data={{ metadata: page.metadata }} />
            )}
            {page.colors && (
              <ColorAnalysisResult data={{ colors: page.colors }} />
            )}
            {page.content && (
              <ContentAnalysisResult data={{ content: page.content }} />
            )}
            {page.description && (
              <VisionAnalysisResult data={{ description: page.description }} />
            )}
          </div>
        );
      })}
      {failedPages.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10px] text-amber-500">
            {t("image.pdfFailedPages")}
          </div>
          {failedPages.map((failed, idx) => (
            <div
              key={`${failed.page ?? idx}-${idx}`}
              className="text-[10px] text-red-400"
            >
              {t("image.pdfPageLabel", { page: failed.page ?? idx + 1 })}:{" "}
              {failed.error ?? ""}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
