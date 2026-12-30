// ⚠️ 此文件由 `bun run gen:tool-governance` **自动生成**，请勿手改。
// 事实源：工具真实实例的 `riskClass` / `riskClassFor({})` / 模块治理声明。
// 用途：可见性报表的 `risk` 与权限层同源（显式声明优先；未声明者沿用 TOOL_EFFECTS）。

import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';

/** 显式风险声明（仅收录有显式声明的运行期工具） */
export const TOOL_RISK_CLASSES: Readonly<Record<string, ToolRiskClass>> = {
  agent: 'write',
  ask_user_question: 'discuss',
  browser_vision: 'external',
  'calendar:add': 'write',
  'calendar:delete': 'write',
  'calendar:list': 'read',
  'calendar:update': 'write',
  code_analysis: 'read',
  create_project: 'write',
  doc_inspect: 'read',
  document_render: 'read',
  get_tool_result: 'read',
  knowledge_delete: 'write',
  knowledge_export: 'write',
  knowledge_import: 'write',
  knowledge_restore: 'write',
  knowledge_save: 'write',
  knowledge_search: 'read',
  knowledge_snapshots: 'read',
  knowledge_write: 'write',
  list_tool_calls: 'read',
  lsp: 'write',
  'mail:send': 'external',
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
  'office:doc-pipeline': 'write',
  'office:edit': 'write',
  'office:workflow': 'external',
  read_project_file: 'read',
  recall_memory: 'read',
  session_lookup: 'read',
  write_project_file: 'write',
};

/** 按操作分档的工具（`riskClassFor`）：设置页显示「按操作」而非整工具最坏档 */
export const TOOL_RISK_PER_ACTION: ReadonlySet<string> = new Set([
  'browser',
  'computer_use',
  'http_probe',
  'notebook',
  'plan',
  'skill',
  'sleep',
  'task_list',
  'web_fetch',
  'workflow:run-template',
  'worktree',
]);
