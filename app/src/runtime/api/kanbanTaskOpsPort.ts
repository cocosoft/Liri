/**
 * 任务运维端口的看板卡片实现（从 `domainSnapshotOps.ts` 外移，避免单文件超过 2000 行硬限；
 * Phase 2 Task 2-1 新增 CAS 方法后触发 R04-001）。
 */
interface KanbanCardWrite {
  id: string;
  title: string;
  description?: string | undefined;
  columnId?: string | undefined;
  assignee?: string | null | undefined;
  priority?: string | undefined;
  tags?: string[] | undefined;
  sortOrder?: number | undefined;
  blockedBy?: string[] | undefined;
  revision?: number | undefined;
  ownerAgentId?: string | null | undefined;
  ownerName?: string | null | undefined;
  writeScopes?: string[] | undefined;
  teamId?: string | null | undefined;
  deletedAt?: number | null | undefined;
}

export interface KanbanTaskStoreLike {
  loadKanbanCards(options?: { includeDeleted?: boolean }): Promise<unknown>;
  saveKanbanCard(card: KanbanCardWrite): Promise<void>;
  deleteKanbanCard(cardId: string): Promise<void>;
  updateKanbanCardColumn(
    cardId: string,
    columnId: string,
    sortOrder: number
  ): Promise<void>;
  updateKanbanCardIfRevision(
    card: KanbanCardWrite,
    expectedRevision: number
  ): Promise<boolean>;
}

export function createKanbanTaskOpsPort(
  taskStore: () => Promise<KanbanTaskStoreLike>
) {
  return {
    listKanbanCards: async (options?: { includeDeleted?: boolean }) =>
      (await taskStore()).loadKanbanCards(options),
    saveKanbanCard: async (card: KanbanCardWrite) => {
      await (await taskStore()).saveKanbanCard(card);
    },
    deleteKanbanCard: async (cardId: string) => {
      await (await taskStore()).deleteKanbanCard(cardId);
    },
    moveKanbanCard: async (
      cardId: string,
      columnId: string,
      sortOrder: number
    ) => {
      await (
        await taskStore()
      ).updateKanbanCardColumn(cardId, columnId, sortOrder);
    },
    updateKanbanCardIfRevision: async (
      card: KanbanCardWrite,
      expectedRevision: number
    ) => {
      return await (
        await taskStore()
      ).updateKanbanCardIfRevision(card, expectedRevision);
    },
  };
}
