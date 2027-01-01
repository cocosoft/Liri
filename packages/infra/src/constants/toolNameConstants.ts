// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// D11-B（2026-10-11，用户裁定 B「全量常量表」）：**工具名的唯一来源**。
//
// 2026-10-19（U-03 收尾）：**由 `tools/toolNameConstants.ts` 迁入 `constants/`（infra 层）**。
// 原因：`runtime`（service 层）的 `CoreAPIImpl` 需要按工具名分支，但 `service → app(tools)`
// 是 R00-001 分层违规、`@modules/tools/toolNameConstants` 又是 R03-002 子目录 import 违规。
// 迁到 infra 后：`runtime → infra` / `tools(app) → infra` 均合法，且**仍是同一份表**（`tools/toolNameConstants.ts`
// 保留为纯转发，既有 70+ 引用零改动）。
//
// 约定：工具类 / loader / 生成器 / 门禁**一律**引用本表，不再各自写字面量
// （消除"声明名 ↔ 生效面"漂移，并为 G5 门禁提供可比对口径）。key = 工具名本身（标识符安全）。
//
// ⚠️ 表内**同时包含**"未进生效面"的工具名（它们不在生成物 `TOOL_NAMES` 内）
// ⇒ 本表即台账 D-40/D-41 所需的"被排除名清单"的事实来源。
// 差额集（2026-10-23 起 **1**，E 类未接线：`music_generate`；
// `agents_list` / `kanban` / `mcp_auth` / `tts` 已于同日 `rewrite` 后接线）。原先另有 6 个"下线类"影子工具
// （`nodes`/`session_status`/`sessions_send`/`sessions_spawn`/`update_plan`/`thinking`）
// 已按 Q-18 拍板摘除声明，并在 CD05 观察期后删除实现文件（两步均已完成）。
// 逐项保留理由与再评估触发条件见 P4a §2.3。
//
// ⚠️ 命名空间名（含 `:`，如 `office:workflow`）由运行期模块注册、键名非标识符 ⇒ 暂不入本表。

/**
 * 工具名常量表（唯一来源；工具类 / loader / 生成器 / 门禁一律引用本表）。
 *
 * @kind A
 */
export const TOOL_NAME_CONSTANTS = {
  agent: 'agent',
  agents_list: 'agents_list',
  ask_user_question: 'ask_user_question',
  audio_play: 'audio_play',
  bash: 'bash',
  brief: 'brief',
  broadcast: 'broadcast',
  browser: 'browser',
  browser_vision: 'browser_vision',
  camera: 'camera',
  canvas: 'canvas',
  channel: 'channel',
  clipboard: 'clipboard',
  code_analysis: 'code_analysis',
  code_run: 'code_run',
  computer_use: 'computer_use',
  config: 'config',
  // 2026-12-28（P0-2 / issue #1817）：模型主动的受控上下文压缩入口
  context_compact: 'context_compact',
  create_project: 'create_project',
  create_task_list: 'create_task_list',
  cron: 'cron',
  cron_create: 'cron_create',
  cron_delete: 'cron_delete',
  cron_edit: 'cron_edit',
  cron_list: 'cron_list',
  cron_run: 'cron_run',
  cron_stop: 'cron_stop',
  cron_view: 'cron_view',
  doc_generate: 'doc_generate',
  enter_worktree: 'enter_worktree',
  exit_worktree: 'exit_worktree',
  file_convert: 'file_convert',
  file_delete: 'file_delete',
  file_edit: 'file_edit',
  file_read: 'file_read',
  file_write: 'file_write',
  get_task_list: 'get_task_list',
  glob: 'glob',
  grep: 'grep',
  image: 'image',
  image_analysis: 'image_analysis',
  image_display: 'image_display',
  image_generate: 'image_generate',
  image_svg_generate: 'image_svg_generate',
  kanban: 'kanban',
  // 2026-12-13：知识库 7 件恢复接线（`be299590d` 误摘）
  knowledge_delete: 'knowledge_delete',
  knowledge_export: 'knowledge_export',
  knowledge_import: 'knowledge_import',
  knowledge_restore: 'knowledge_restore',
  knowledge_save: 'knowledge_save',
  knowledge_search: 'knowledge_search',
  knowledge_snapshots: 'knowledge_snapshots',
  knowledge_write: 'knowledge_write',
  list_peers: 'list_peers',
  list_vfs: 'list_vfs',
  lsp: 'lsp',
  mcp_auth: 'mcp_auth',
  mcp_resource: 'mcp_resource',
  mcp_tool: 'mcp_tool',
  monitor: 'monitor',
  music: 'music',
  music_generate: 'music_generate',
  notebook: 'notebook',
  pdf: 'pdf',
  plan: 'plan',
  powershell: 'powershell',
  read_project_file: 'read_project_file',
  read_vfs: 'read_vfs',
  // 2026-11-23：接线（系统提示词已引用该能力，此前只有实现未注册）
  recall_memory: 'recall_memory',
  distill_repro: 'distill_repro',
  repl: 'repl',
  save_conversation: 'save_conversation',
  send_message: 'send_message',
  sessions: 'sessions',
  sessions_yield: 'sessions_yield',
  skill: 'skill',
  skill_view: 'skill_view',
  skills_list: 'skills_list',
  // 2026-12-15（P0）：技能族 install 成员（skill(op="install") 的旧名 alias）
  skill_install: 'skill_install',
  sleep: 'sleep',
  sleep_for: 'sleep_for',
  sleep_until: 'sleep_until',
  stat_vfs: 'stat_vfs',
  task_list: 'task_list',
  task_output: 'task_output',
  task_stop: 'task_stop',
  team_create: 'team_create',
  team_delete: 'team_delete',
  todo_write: 'todo_write',
  tool_search: 'tool_search',
  trace_recording: 'trace_recording',
  tts: 'tts',
  tungsten: 'tungsten',
  update_task_status: 'update_task_status',
  video: 'video',
  video_analysis: 'video_analysis',
  video_display: 'video_display',
  video_generate: 'video_generate',
  vfs: 'vfs',
  // 2026-12-16：语音输入工具装配接线（原未注册；命名统一为 wire 名）
  voice_input: 'voice_input',
  web_fetch: 'web_fetch',
  web_search: 'web_search',
  // P0（2026-12-07）：本机/开发 HTTP 探测（默认仅回环），替代被拦截的 curl
  http_probe: 'http_probe',
  // P2（2026-12-08）：可执行技能包（默认关；沙箱内执行，风险档 shell）
  skill_run: 'skill_run',
  write_project_file: 'write_project_file',
  write_vfs: 'write_vfs',
  worktree: 'worktree',
} as const;

/** 常量表里的名字联合类型（拼错 / 不存在 ⇒ typecheck 报错） */
export type ToolNameConstant =
  (typeof TOOL_NAME_CONSTANTS)[keyof typeof TOOL_NAME_CONSTANTS];

/**
 * **P1（2026-10-30）工具族合并后只作 alias 保留的旧名**。
 *
 * 六族合并（治理方案 §4.1）：`vfs` / `sleep` / `skill` / `cron` / `worktree` / `task_list`
 * —— 旧名**不再单独注册**，但：
 * - 仍是**合法的 wire 名**（注册表按 alias 解析回合并后的真名）；
 * - 旧实现类/工厂仍按这些常量登记自身 `name`（本表仍是唯一来源）；
 * - `TOOL_CATEGORIES` **不登记**它们（否则 `getRealToolNamesForTask` 会把未注册的名字
 *   算进任务工具面）；`ALL_BUILTIN_TOOLS_CATEGORIZED` 的编译期断言据此排除本集合。
 *
 * @kind A
 */
export const LEGACY_ALIAS_TOOL_NAMES = [
  'read_vfs',
  'list_vfs',
  'stat_vfs',
  'write_vfs',
  'sleep_for',
  'sleep_until',
  'skill_view',
  'skills_list',
  'skill_install',
  'cron_create',
  'cron_list',
  'cron_stop',
  'cron_delete',
  'cron_view',
  'cron_edit',
  'cron_run',
  'enter_worktree',
  'exit_worktree',
  'create_task_list',
  'get_task_list',
  'update_task_status',
] as const;

/** 合并后旧名（alias-only）联合类型 */
export type LegacyAliasToolName = (typeof LEGACY_ALIAS_TOOL_NAMES)[number];
