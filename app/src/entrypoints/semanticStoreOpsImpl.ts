/**
 * 语义存储创建实现（2026-12-27，P1-2 切片 17 自 `domainSnapshotOps.ts` 抽出）
 *
 * 入口层允许动态导入 `@modules/ai`；由 `CoreApiAppDeps.semanticStoreOps` 组合根
 * 门面惰性加载，CoreAPI.getKnowledgeOpsPort() 的 createSemanticStore 按需消费。
 */

import type { SemanticStorePort } from '@openliri/service/runtime/api/knowledgeOpsPorts';

export async function createSemanticStore(
  indexDir: string
): Promise<SemanticStorePort> {
  const { SemanticStore } =
    await import('@openliri/knowledge/semantic/store');
  const { globalEmbeddingManager } = await import('@modules/ai');
  await globalEmbeddingManager.initialize();
  const store = new SemanticStore(
    indexDir,
    globalEmbeddingManager.getIdentity()
  );
  await store.load();
  return store;
}