// ⚠️ 此文件由 `bun run gen:tool-governance` **自动生成**，请勿手改。
// 事实源：工具真实实例的 `riskClass` / `riskClassFor({})` / 模块治理声明。
// 用途：可见性报表的 `risk` 与权限层同源（显式声明优先；未声明者沿用 TOOL_EFFECTS）。

import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';

/** 显式风险声明（仅收录有显式声明的运行期工具） */
export const TOOL_RISK_CLASSES: Readonly<Record<string, ToolRiskClass>> = {
  agent: 'external',
  ask_user_question: 'discuss',
  browser: 'external',
  code_analysis: 'read',
  computer_use: 'external',
  create_project: 'write',
  knowledge_save: 'write',
  lsp: 'write',
  media_delete: 'write',
  media_deleteBatch: 'write',
  media_image_adjust: 'write',
  media_image_convert: 'write',
  media_image_crop: 'write',
  media_image_resize: 'write',
  media_image_rotate: 'write',
  media_image_watermark: 'write',
  media_info: 'read',
  media_pdf_extract: 'read',
  media_qr_decode: 'read',
  media_qr_generate: 'write',
  media_video_compress: 'write',
  media_video_extract_audio: 'write',
  media_video_extract_thumbnail: 'write',
  notebook: 'write',
  pdf: 'read',
  plan: 'write',
  read_project_file: 'read',
  recall_memory: 'read',
  skill: 'write',
  sleep: 'write',
  task_list: 'read',
  worktree: 'write',
  write_project_file: 'write',
};
