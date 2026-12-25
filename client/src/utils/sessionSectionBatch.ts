export interface SectionBatchFailure {
  id: string;
  error: string;
}

export interface SectionBatchResult {
  updated: number;
  failed: SectionBatchFailure[];
}

/** 2026-12-25：逐会话应用分区并汇总失败（不伪造批量存储路径） */
export async function applySectionBatch(
  ids: readonly string[],
  section: string | null,
  updateOne: (id: string, section: string | null) => Promise<void>,
): Promise<SectionBatchResult> {
  let updated = 0;
  const failed: SectionBatchFailure[] = [];
  for (const id of ids) {
    try {
      await updateOne(id, section);
      updated += 1;
    } catch (err) {
      // @ignore-catch — 单会话失败汇总到 failed 列表，不中断整批且随结果返回
      failed.push({
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { updated, failed };
}
