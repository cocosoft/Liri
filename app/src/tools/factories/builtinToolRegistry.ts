// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * builtinToolRegistry — 内置工具的**注册表驱动构造表**（G18，2026-10-11）
 *
 * 背景：`ToolFactory` 原名 ~80 个 `createXxxTool()` 方法（合计 ~700 行）承载"每个工具一个构造入口"，
 * 属**广度型**上帝对象。本表把它收敛为**一张 name → thunk 表**：
 * - **唯一来源**：每个键对应一个构造 thunk，其行为与迁移前的方法体**逐字等价**
 *   （含 `X.create()` 形态、`MCPTool` 直返、`PlanTool` 转型、`guardToolCreation` 守卫、
 *   `isToolEnabled` 门控、以及 `kairosNotificationFactories` 的委托）；
 * - **编译期安全**：`as const` ⇒ `BuiltinToolFactoryKey` 为字面量联合，调用方**拼错键即编译失败**；
 * - `ToolFactory.create(key)` 仅作**转发**（保留 `ToolFactory` 实例 API 与 loader 引用形态）。
 *
 * 键名沿用原方法名（`createBashTool` 等）⇒ 迁移零改名、零语义变化（纯重构）。
 */

import type { Tool } from '../types/Tool';
import { searchMemory as searchMemoryWithAppDeps } from '../memorySearchService';
import { handleError } from '@openliri/infra/error';
import type { ToolProgressData } from '@openliri/infra/utils/toolContract/ToolProgress';

// ── 基础 / 文件 / 搜索 ──
import { BashTool, PowerShellTool } from '@openliri/tool-runtime';
// J 档（2026-11-23）：Web/检索域已下沉 `@openliri/tool-web`
import { HttpProbeTool, WebFetchTool } from '@openliri/tool-web';
import { WebSearchTool } from '@openliri/tool-web';
// ── 代码理解（LSP / REPL / Notebook） ──
// D 档（2026-11-22）：代码理解域已下沉 `@openliri/tool-code`
import {
  LSPToolAdapter,
  REPLToolAdapter,
  NotebookToolAdapter,
  CodeAnalysisTool,
} from '@openliri/tool-code';
// ── 配置 / 任务 / 调度 ──
// F 档（2026-11-22）：任务与调度域已下沉 `@openliri/tool-task`
import {
  ConfigTool,
  ContextCompactTool,
  TaskStopTool,
  TaskOutputTool,
  KanbanTool,
  MonitorTool,
  TraceRecordingTool,
  TimeTool,
  PlanTool,
  TodoWriteTool,
} from '@openliri/tool-task';
// ── Agent / Skill / 知识 ──
// H 档（2026-11-23）：Agent/Skill/Knowledge/Memory 域已下沉 `@openliri/tool-agent`
import {
  AgentTool,
  // Q-18（2026-10-23）：`agents_list` 由影子工具接线（只读活跃代理投影，与 /v1/agents/control 同源）
  AgentsListTool,
  KnowledgeSaveTool,
} from '@openliri/tool-agent';
// 2026-12-13：知识库 7 件恢复接线 —— `be299590d`（死代码清零）以"静态零引用"摘掉了注册，
// 但 `RUNTIME_TOOL_CATEGORIES` / `CAPABILITY_PACKS.knowledge` / agent 工具策略白名单仍引用它们
// （CD07：工具注册域禁止以静态零引用为删除依据）。`knowledgeRouter` 为同步单例，
// 构造期只持引用、不做 IO（`getKnowledgeRouter()` 是 async 且会 ensureIndex，不可用于 thunk）。
import {
  createKnowledgeDeleteTool,
  createKnowledgeExportTool,
  createKnowledgeImportTool,
  createKnowledgeRestoreTool,
  createKnowledgeSearchTool,
  createKnowledgeSnapshotsTool,
  createKnowledgeWriteTool,
  knowledgeRouter,
} from '@openliri/knowledge';
// ── 交互 / 会话 / 桌面 ──
// E 档（2026-11-22）：会话与协作域已下沉 `@openliri/tool-session`
import {
  SessionsTool,
  SessionsYieldTool,
  ChannelTool,
  BroadcastTool,
  SendMessageTool,
  TeamCreateTool,
  TeamDeleteTool,
  ListPeersTool,
  TungstenTool,
  AskUserQuestionTool,
  ClipboardTool,
  BriefTool,
  SaveConversationTool,
} from '@openliri/tool-session';
import { getToolMediaModule, getToolOfficeModule } from './domainToolModule';
import { CodeRunnerTool } from '@openliri/tool-code';
import { createComputerUseTool } from '@openliri/tool-desktop';
// ── 网络 / 浏览器 / 计划 ──
import { BrowserTool, BrowserVisionTool } from '@openliri/tool-browser';
import {
  wrapBrowserToolWithMcpFallback,
  wrapBrowserVisionToolWithMcpFallback,
} from '../packs/browserMcpBridge';
import { ToolSearchTool } from '../ToolSearchTool/ToolSearchTool';
// P2（2026-12-08）：可执行技能包（默认关；沙箱内执行）
import { SkillRunTool } from '@openliri/tool-agent';
// ── 通道 / 团队 ──
// （已并入上方 `@openliri/tool-session` 导入）
// ── 工作区 / 项目文件 / VFS ──
// G 档（2026-11-23）：工作区 / VFS 域已下沉 `@openliri/tool-workspace`
import {
  CreateProjectTool,
  ReadProjectFileTool,
  WriteProjectFileTool,
  FileReadTool,
  FileWriteTool,
  FileDeleteTool,
  FileEditTool,
  GrepTool,
  GlobTool,
} from '@openliri/tool-workspace';
// ── 媒体 ──
// A 档（2026-11-22）：模型面媒体编辑 / 分析工具已下沉 `@openliri/tool-media`
// T1：改为惰性领域加载器，避免 core 静态图拖入媒体实现。
// ── MCP（三方工具面） ──
import { MCPTool } from '@openliri/service/mcp/MCPTool';
// I 档（2026-11-23）：MCP 资源/授权工具已下沉 `@openliri/tool-mcp`
// Q-18（2026-10-23）：`mcp_auth` 由影子工具接线（经 mcpAuthManager；受 MCP_OAUTH 门控）
import { MCPResourceTool, McpAuthTool } from '@openliri/tool-mcp';
// ── 门控 / 守卫 / KAIROS 委托 ──
import { isToolEnabled } from '../utils/ToolFeatureFlags';
// ── P1（2026-10-30）：同资源族合并工具（skill / vfs / worktree / sleep / cron / task_list 均已下沉对应 tool-* 包） ──
import {
  createSkillFamilyTool,
  RecallMemoryTool,
  DistillReproTool,
} from '@openliri/tool-agent';
import {
  createVfsFamilyTool,
  createWorktreeFamilyTool,
} from '@openliri/tool-workspace';
import {
  createSleepFamilyTool,
  createCronFamilyTool,
  createTaskListFamilyTool,
} from '@openliri/tool-task';
import {
  createPushNotificationTool as buildPushNotificationTool,
  createSubscribePRTool as buildSubscribePRTool,
} from './kairosNotificationFactories.js';
import { installImagePixelLimitResolver } from './imagePixelLimitResolver.js';

/**
 * 内置工具构造表（**唯一来源**）。
 *
 * ⚠️ 新增内置工具 = 在此加一条 + 在 `ToolManagerUtils.buildBuiltinToolLoaders` 注册；
 * 键名（`BuiltinToolFactoryKey`）为编译期字面量联合 ⇒ 拼错即 `typecheck` 失败。
 */
export const BUILTIN_TOOL_FACTORIES = {
  // ── 基础 / 文件 / 搜索 ──
  createBashTool: () => new BashTool(),
  createPowerShellTool: () => new PowerShellTool(),
  createFileReadTool: () => new FileReadTool(),
  createFileWriteTool: () => new FileWriteTool(),
  createFileDeleteTool: () => new FileDeleteTool(),
  createFileEditTool: () => new FileEditTool(),
  createFileConvertTool: () => new (getToolOfficeModule().FileConvertTool)(),
  createGrepTool: () => new GrepTool(),
  createGlobTool: () => new GlobTool(),
  createWebFetchTool: () => new WebFetchTool(),
  createWebSearchTool: () => new WebSearchTool(),
  // P0（2026-12-07）：本机/开发 HTTP 探测（替代被安全门拦截的 curl）
  createHttpProbeTool: () => new HttpProbeTool(),
  // P2（2026-12-08）：可执行技能包（注册由 EXECUTABLE_SKILLS 条件门控）
  createSkillRunTool: () => new SkillRunTool(),
  // ── 代码理解 ──
  createLSPTool: () => new LSPToolAdapter(),
  createREPLTool: () => new REPLToolAdapter(),
  createNotebookTool: () => new NotebookToolAdapter(),
  // ── 配置 / 任务 / 调度 ──
  createConfigTool: () => new ConfigTool(),
  // 2026-12-28（P0-2 / issue #1817）：模型主动压缩（加载由 settings.modelCompaction 门控）
  createContextCompactTool: () => new ContextCompactTool(),
  createTodoWriteTool: () => new TodoWriteTool(),
  createTaskStopTool: () => new TaskStopTool(),
  createTaskOutputTool: () => new TaskOutputTool(),
  createKanbanTool: () => new KanbanTool(),
  // ── P1（2026-10-30）：同资源族合并入口（旧名保留为 alias，不再单独注册） ──
  createVfsFamilyTool: () => createVfsFamilyTool(),
  createSleepFamilyTool: () => createSleepFamilyTool(),
  createSkillFamilyTool: () => createSkillFamilyTool(),
  createCronFamilyTool: () => createCronFamilyTool(),
  createWorktreeFamilyTool: () => createWorktreeFamilyTool(),
  createTaskListFamilyTool: () => createTaskListFamilyTool(),
  // ── Agent / Skill / 知识 ──
  createAgentTool: () => new AgentTool(),
  createAgentsListTool: () => new AgentsListTool(),
  createKnowledgeSaveTool: () => new KnowledgeSaveTool(),
  // 2026-12-13：知识库 7 件（恢复 `be299590d` 误摘的接线；风险声明在各工具类内）
  createKnowledgeSearchTool: () => createKnowledgeSearchTool(knowledgeRouter),
  createKnowledgeWriteTool: () => createKnowledgeWriteTool(),
  createKnowledgeDeleteTool: () => createKnowledgeDeleteTool(),
  createKnowledgeImportTool: () => createKnowledgeImportTool(),
  createKnowledgeExportTool: () => createKnowledgeExportTool(),
  createKnowledgeSnapshotsTool: () => createKnowledgeSnapshotsTool(),
  createKnowledgeRestoreTool: () => createKnowledgeRestoreTool(),
  // ── 交互 / 会话 / 桌面 ──
  createAskUserQuestionTool: () => new AskUserQuestionTool(),
  createBriefTool: () => new BriefTool(),
  createSaveConversationTool: () => new SaveConversationTool(),
  createSessionsTool: () => new SessionsTool(),
  createSessionsYieldTool: () => new SessionsYieldTool(),
  createClipboardTool: () => new ClipboardTool(),
  createDocGenerateTool: () => new (getToolOfficeModule().DocGenerateTool)(),
  createComputerUseTool: () => createComputerUseTool(),
  // ── 通用（带守卫 / 门控，逐字保留原语义） ──
  createCodeRunnerTool: () =>
    guardToolCreation('create_code_runner_tool', () => new CodeRunnerTool()),
  createCodeAnalysisTool: () => new CodeAnalysisTool(),
  createMonitorTool: () =>
    guardToolCreation('create_monitor_tool', () => new MonitorTool()),
  createTraceRecordingTool: () =>
    guardToolCreation(
      'create_trace_recording_tool',
      () => new TraceRecordingTool()
    ),
  createSendMessageTool: () =>
    isToolEnabled('ENABLE_SEND_MESSAGE')
      ? guardToolCreation(
          'create_send_message_tool',
          () => new SendMessageTool()
        )
      : null,
  createTeamCreateTool: () =>
    isToolEnabled('ENABLE_TEAM_CREATE')
      ? guardToolCreation('create_team_create_tool', () => new TeamCreateTool())
      : null,
  createTeamDeleteTool: () =>
    isToolEnabled('ENABLE_TEAM_DELETE')
      ? guardToolCreation('create_team_delete_tool', () => new TeamDeleteTool())
      : null,
  // ── 网络 / 浏览器 / 计划 ──
  createBrowserTool: () =>
    wrapBrowserToolWithMcpFallback(new BrowserTool() as unknown as Tool),
  createBrowserVisionTool: () =>
    wrapBrowserVisionToolWithMcpFallback(
      new BrowserVisionTool() as unknown as Tool
    ),
  createPlanTool: () =>
    new PlanTool() as unknown as Tool<unknown, unknown, ToolProgressData>,
  // 2026-10-16：`createProposePlanTool` 已随 `propose_plan` 下线移除（合并到 `ask_user_question` 审批入口）
  // P4b（2026-10-16，P4a 评估 §2.2(3)）：`pdf` 接线（复用其文件内**早已导出**的
  // `createPDFTool()` —— 工厂存在但从未登记，是"实现了没接线"的直接证据）
  createPDFTool: () => getToolOfficeModule().createPDFTool(),
  createToolSearchTool: () => new ToolSearchTool(),
  createTungstenTool: () => new TungstenTool(),
  // ── 通道 / 团队 ──
  createChannelManagerTool: () => new ChannelTool(),
  createBroadcastTool: () => new BroadcastTool(),
  createListPeersTool: () => new ListPeersTool(),
  // ── 工作区 / 项目文件 / VFS ──
  createProjectTool: () => CreateProjectTool.create(),
  createReadProjectFileTool: () => ReadProjectFileTool.create(),
  createWriteProjectFileTool: () => WriteProjectFileTool.create(),
  // 2026-11-23：记忆召回 —— 系统提示词已引用该能力，此前只有实现未注册
  // #2802：注入 app 侧 searchMemory（SessionMemory + transcript），否则 scope=session 恒不可用
  createRecallMemoryTool: () =>
    RecallMemoryTool.create({ searchMemory: searchMemoryWithAppDeps }),
  // #2907：失败会话转最小可复现用例（事件读取由 app 侧 CoreAPI 注入）
  createDistillReproTool: () =>
    DistillReproTool.create({
      loadEvents: async (sessionId) => {
        const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
        const result = await getCoreAPI().getSessionEvents(sessionId, {
          limit: 1_000_000_000,
        });
        return (result?.events ?? []) as Array<{
          type: string;
          seq: number;
          time?: number;
          data?: Record<string, unknown>;
        }>;
      },
    }),
  // ── 媒体 ──
  createImageTool: () => new (getToolMediaModule().ImageTool)(),
  createImageAnalysisTool: () => new (getToolMediaModule().ImageAnalysisTool)(),
  createImageGenerateTool: () => {
    // 2026-12-06：创建时注入应用层 maxPixels 读取器（packages 不得反向依赖 app/src）
    installImagePixelLimitResolver();
    return new (getToolMediaModule().ImageGenerateTool)();
  },
  createImageSvgTool: () => new (getToolMediaModule().ImageSvgTool)(),
  createImageDisplayTool: () => new (getToolMediaModule().ImageDisplayTool)(),
  createVideoTool: () => new (getToolMediaModule().VideoTool)(),
  createVideoAnalysisTool: () => new (getToolMediaModule().VideoAnalysisTool)(),
  createVideoGenerateTool: () => new (getToolMediaModule().VideoGenerateTool)(),
  createVideoDisplayTool: () => new (getToolMediaModule().VideoDisplayTool)(),
  createAudioPlayTool: () => new (getToolMediaModule().AudioPlayTool)(),
  createMusicTool: () => new (getToolMediaModule().MusicTool)(),
  createTTSTool: () => getToolMediaModule().createTTSTool(),
  // 2026-12-16：语音输入装配（原实现与 UI 均在但从未注册到模型工具面）
  createVoiceInputTool: () => new (getToolMediaModule().VoiceInputTool)(),
  // 2026-12-16：摄像头采集工具（外部敏感操作 ⇒ riskClass=external 走审批）
  createCameraTool: () => new (getToolMediaModule().CameraTool)(),
  createCanvasTool: () => new (getToolMediaModule().CanvasTool)(),
  // ── MCP ──
  /** 原实现直返模块绑定（**无 `new`**）—— 逐字保留 */
  createMCPTool: () => MCPTool,
  createMCPResourceTool: () => new MCPResourceTool(),
  createMcpAuthTool: () => new McpAuthTool(),
  // ── KAIROS 委托（实现见 `kairosNotificationFactories`） ──
  createPushNotificationTool: buildPushNotificationTool,
  createSubscribePRTool: buildSubscribePRTool,
} as const satisfies Record<string, () => Tool | null>;

/** 注册表键（编译期字面量联合；拼错 ⇒ `typecheck` 失败） */
export type BuiltinToolFactoryKey = keyof typeof BUILTIN_TOOL_FACTORIES;

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * toolCreationGuard — 工厂方法**统一的"构造 + 失败留痕"守卫**（G18，2026-10-11）
 *
 * 背景：`ToolFactory` 内约 7 处逐字重复的模板 ——
 * `try { return new X(); } catch (e) { void handleError(e, { module: 'tools:factory', action }); return null; }`。
 * 抽出为单一实现（**行为逐字保持**：同 `handleError` 参数、同返回 `null`），用于缩小上帝对象并消除重复。
 *
 * 注意：**不**纳入 `isToolEnabled(...)` 之类的**门控**（那是"静默不注册"语义，非构造失败，
 * 必须留在调用方，以免把"开关关闭"误记为错误）。
 */

/**
 * 执行工具构造；失败 ⇒ 记录（`tools:factory` + `action`）并返回 `null`。
 *
 * @param action 留痕用的动作名（沿用原 `handleError` 的 `action` 值，保持日志可追溯）
 * @param build 构造闭包（通常 `() => new XxxTool()`）
 */
export function guardToolCreation(
  action: string,
  build: () => Tool
): Tool | null {
  try {
    return build();
  } catch (error) {
    void handleError(error, { module: 'tools:factory', action });
    return null;
  }
}
