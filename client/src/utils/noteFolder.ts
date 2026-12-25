/**
 * noteFolder — 从笔记绝对路径提取相对文件夹（用于文件夹筛选/展示）
 *
 * 识别 data/notebooks、output/notebooks、knowledge/quick-notes 等笔记根；
 * 根目录直接存放的笔记返回空串，子文件夹返回 `a/b` 形式。
 */
const FOLDER_MARKERS = [
  "/data/notebooks/",
  "/output/notebooks/",
  "/quick-notes/",
  "/notebooks/",
];

export function extractNoteFolder(filePath?: string): string {
  if (!filePath) return "";
  const normalized = filePath.replace(/\\/g, "/");
  for (const marker of FOLDER_MARKERS) {
    const index = normalized.lastIndexOf(marker);
    if (index < 0) continue;
    const rest = normalized.slice(index + marker.length);
    const slash = rest.lastIndexOf("/");
    return slash >= 0 ? rest.slice(0, slash) : "";
  }
  return "";
}
