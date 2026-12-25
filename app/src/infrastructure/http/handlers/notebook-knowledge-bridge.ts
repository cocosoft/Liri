/**
 * notebook-knowledge-bridge — 知识库搜索接入笔记检索的桥接
 *
 * `/v1/knowledge/search?buckets=1` 在根目录/无域查询时附加 `notes` 分桶；
 * 动态导入 tool-code 以避免把代码工具包静态拉入知识接口启动面。
 * 笔记检索失败时降级为空数组，不影响知识库原有搜索结果。
 */
export async function searchNotesBucketSafe(
  query: string,
  filterTags?: string[]
): Promise<unknown[]> {
  try {
    const { searchNoteKnowledgeBucket } = await import('@openliri/tool-code');
    return searchNoteKnowledgeBucket(query, filterTags, 5);
  } catch {
    // @ignore-catch — 笔记检索失败不影响知识库搜索
    return [];
  }
}
