/**
 * 文档工作流进度载荷契约（SSE），2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `app/src/modules/doc/types/outline.ts`：`ChatStreamChunk.docWorkflowData` 需要它，
 * 而流式契约要下沉 `shared/`（channels / service / app 共用）。`outline.ts` 按原路径**再导出**，
 * 既有消费者零改动。
 */

/** 文档格式 */
export type DocFormat = 'docx' | 'pptx' | 'html' | 'pdf';

export type DocWorkflowStage = 'outline' | 'filling' | 'compose';
export type DocWorkflowStageStatus =
  | 'pending'
  | 'in_progress'
  | 'awaiting_confirm'
  | 'completed'
  | 'failed';

export interface DocWorkflowNodeProgress {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  hasImage?: boolean;
}

export interface DocWorkflowStageData {
  status: DocWorkflowStageStatus;
  progress?: number;
  description?: string;
  nodes?: DocWorkflowNodeProgress[];
}

/**
 * 文档工作流进度数据（SSE 推送到前端）
 * 与前端 DocWorkflowProgressData 对齐
 */
export interface DocWorkflowProgressData {
  title: string;
  format: DocFormat;
  currentStage: DocWorkflowStage;
  stages: Record<DocWorkflowStage, DocWorkflowStageData>;
  outputFilePath?: string;
  error?: string;
}
