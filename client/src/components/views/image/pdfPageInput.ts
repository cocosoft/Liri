/**
 * pdfPageInput — PDF 页码输入解析（1 / 1,3 / 1-3,5）
 */
export const MAX_PDF_PAGES = 10;

export function parsePdfPageInput(input: string): number[] {
  const normalized = input.trim().replace(/，/g, ",").replace(/\s+/g, "");
  if (!normalized) return [];
  const pages = new Set<number>();
  for (const part of normalized.split(",")) {
    if (/^\d+$/.test(part)) {
      const page = Number(part);
      if (page < 1) return [];
      pages.add(page);
      continue;
    }
    const range = part.match(/^(\d+)-(\d+)$/);
    if (!range) return [];
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start < 1 || end < start) return [];
    if (end - start > 1000) return [];
    for (let page = start; page <= end; page += 1) pages.add(page);
  }
  return Array.from(pages).sort((a, b) => a - b);
}
