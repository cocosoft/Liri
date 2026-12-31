/**
 * `packages/*` 的 **聚合 ESLint 配置**（S5 / D3 门禁减法，2026-12-01）
 *
 * 背景：拆包时为绕过 ESLint 9 flat config 的 basePath 限制，每个包各有一份配置 +
 * 一条 `lint:<pkg>` 门禁（共 33 条），`ci` 与 `ci.yml` 各登记一遍。判据本身完全相同，
 * 只是被拆成了 33 次进程启动 ⇒ 门禁数量虚高、失败归因分散。
 *
 * 本文件**只做数组拼接**：逐份 import 既有配置并展开，**不新增、不放宽任何规则**。
 * 之所以安全：每份配置的每个条目都以 `files` 限定自己的包目录，33 个 glob 互不重叠；
 * flat config 按顺序匹配，命中结果与逐包调用一致。basePath 仍按 cwd（仓库根）解析，
 * 与逐包脚本的 `cd .. && node …` 完全相同。
 *
 * 执行面：`app/package.json#lint:packages`（`ci` 中替代原 33 条）与
 * `doc-gate/ci.yml` 的 `Packages linter (aggregate)` step。
 *
 * 逐包脚本（`lint:sandbox` 等）**保留**：它们是单包排障入口，规则定义仍在本目录各配置里
 * （聚合配置 import 它们 ⇒ 单一事实源不变）；因不再进 `ci`，按 `lint:orphan-gates`
 * 口径登记为手动工具（`.trae/architecture/orphan-gate-allowlist.json`）。
 */

import cfg_agent from './eslint.agent.config.js';
import cfg_auto_reply from './eslint.auto-reply.config.js';
import cfg_buddy from './eslint.buddy.config.js';
import cfg_channels from './eslint.channels.config.js';
import cfg_compaction from './eslint.compaction.config.js';
import cfg_context_engine from './eslint.context-engine.config.js';
import cfg_docs from './eslint.docs.config.js';
import cfg_dream from './eslint.dream.config.js';
import cfg_evals from './eslint.evals.config.js';
import cfg_governance from './eslint.governance.config.js';
import cfg_hooks from './eslint.hooks.config.js';
import cfg_infra from './eslint.infra.config.js';
import cfg_kernel from './eslint.kernel.config.js';
import cfg_knowledge from './eslint.knowledge.config.js';
import cfg_office from './eslint.office.config.js';
import cfg_plugins from './eslint.plugins.config.js';
import cfg_mcp from './eslint.mcp.config.js';
import cfg_mcp_http from './eslint.mcp-http.config.js';
import cfg_plugin_sdk from './eslint.plugin-sdk.config.js';
import cfg_proactive from './eslint.proactive.config.js';
import cfg_project from './eslint.project.config.js';
import cfg_query from './eslint.query.config.js';
import cfg_resourceGovernor from './eslint.resourceGovernor.config.js';
import cfg_sandbox from './eslint.sandbox.config.js';
import cfg_service from './eslint.service.config.js';
import cfg_skills from './eslint.skills.config.js';
import cfg_subagent from './eslint.subagent.config.js';
import cfg_tasks from './eslint.tasks.config.js';
import cfg_tokenBudget from './eslint.tokenBudget.config.js';
import cfg_tool_agent from './eslint.tool-agent.config.js';
import cfg_tool_base from './eslint.tool-base.config.js';
import cfg_tool_browser from './eslint.tool-browser.config.js';
import cfg_tool_code from './eslint.tool-code.config.js';
import cfg_tool_desktop from './eslint.tool-desktop.config.js';
import cfg_tool_mcp from './eslint.tool-mcp.config.js';
import cfg_tool_media from './eslint.tool-media.config.js';
import cfg_tool_office from './eslint.tool-office.config.js';
import cfg_tool_runtime from './eslint.tool-runtime.config.js';
import cfg_tool_session from './eslint.tool-session.config.js';
import cfg_tool_task from './eslint.tool-task.config.js';
import cfg_tool_web from './eslint.tool-web.config.js';
import cfg_tool_workspace from './eslint.tool-workspace.config.js';
import cfg_tool from './eslint.tool.config.js';
import cfg_vfs from './eslint.vfs.config.js';
import cfg_workflow from './eslint.workflow.config.js';
import cfg_workspaces from './eslint.workspaces.config.js';
import cfg_media_mcp from './eslint.media-mcp.config.js';
import cfg_mail_calendar_mcp from './eslint.mail-calendar-mcp.config.js';
import cfg_notebook from './eslint.notebook.config.js';
import cfg_office_calendar from './eslint.office-calendar.config.js';
import cfg_office_doc from './eslint.office-doc.config.js';
import cfg_office_mail from './eslint.office-mail.config.js';
import cfg_office_mcp from './eslint.office-mcp.config.js';
import cfg_workbench_ext_evals from './eslint.workbench-ext-evals.config.js';
import cfg_workbench_sdk from './eslint.workbench-sdk.config.js';
import cfg_workbench_pack from './eslint.workbench-pack.config.js';

export default [
  ...cfg_agent,
  ...cfg_auto_reply,
  ...cfg_buddy,
  ...cfg_channels,
  ...cfg_compaction,
  ...cfg_context_engine,
  ...cfg_docs,
  ...cfg_dream,
  ...cfg_evals,
  ...cfg_governance,
  ...cfg_hooks,
  ...cfg_infra,
  ...cfg_kernel,
  ...cfg_knowledge,
  ...cfg_office,
  ...cfg_plugins,
  ...cfg_mcp,`n  ...cfg_mcp_http,
  ...cfg_plugin_sdk,
  ...cfg_proactive,
  ...cfg_project,
  ...cfg_query,
  ...cfg_resourceGovernor,
  ...cfg_sandbox,
  ...cfg_service,
  ...cfg_skills,
  ...cfg_subagent,
  ...cfg_tasks,
  ...cfg_tokenBudget,
  ...cfg_tool_agent,
  ...cfg_tool_base,
  ...cfg_tool_browser,
  ...cfg_tool_code,
  ...cfg_tool_desktop,
  ...cfg_tool_mcp,
  ...cfg_tool_media,
  ...cfg_tool_office,
  ...cfg_tool_runtime,
  ...cfg_tool_session,
  ...cfg_tool_task,
  ...cfg_tool_web,
  ...cfg_tool_workspace,
  ...cfg_tool,
  ...cfg_vfs,
  ...cfg_workflow,
  ...cfg_workspaces,
  ...cfg_media_mcp,
  ...cfg_mail_calendar_mcp,
  ...cfg_notebook,
  ...cfg_office_calendar,
  ...cfg_office_doc,
  ...cfg_office_mail,
  ...cfg_office_mcp,
  ...cfg_workbench_ext_evals,
  ...cfg_workbench_sdk,
  ...cfg_workbench_pack,
];




