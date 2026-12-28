/**
 * 工具分类与按任务裁剪配置（Step 1 + Step 2）
 *
 * 背景：streamMessageFlow 当前把全部注册工具（约 50-60 个，~10K tokens）发给模型，
 * 小上下文（如 llama.cpp 8K）下工具定义放不进，preSendContextProtection 只能整体移除
 * → 模型无工具可用。本配置提供「工具 → 类别」与「任务 → 类别」两张静态映射，
 * 供裁剪注入点（streamMessageFlow）按任务只注入相关子集（Step 3）。
 *
 * 设计约束：
 *  - 映射以**工具名**为 key（ToolRegistry.getToolSchemas 的 schema.name），
 *    不改工具注册结构，纯静态常量，零侵入。
 *  - 未列出的工具默认归 `misc`；⚠️ `misc` **不在任何任务白名单 ⇒ 会被裁剪**
 *    （2026-10-05 订正：本行原写"保留在默认集"，与实现相悖，见 N-44/N-45）。
 *  - 类别为英文内部 key；任务类型对齐 modelRouter.ts 的 TaskType。
 */

import { toWireToolName } from '@openliri/tool-agent/toolNameCodec';
// X2.1（2026-12-17）：评测领域工具可见性门（与权限放行口同一份名单 env）
import { configManager } from '@openliri/infra/config';
import {
  EVAL_DOMAIN_TOOLS_ENV,
  parseEvalDomainToolAllowlist,
} from '@openliri/infra/permission/evalDomainAllowlist';
// 2026-11-21：受功能开关约束的工具（browser / computer_use）在"默认披露面"处按开关动态判定
import {
  isToolEnabledByGate,
  resolveToolFeatureGate,
} from '@openliri/tool-runtime';
import type {
  LegacyAliasToolName,
  ToolNameConstant,
} from './toolNameConstants';
import { getLogger } from '@openliri/infra/monitoring';
import { feature } from '@openliri/kernel';
// C3（2026-11-21）：运行期工具元数据（插件 / 模块工具）—— 类别与已知名判定
import { getRuntimeToolMeta } from './runtimeToolMeta';
import type { FeatureFlag } from '@openliri/kernel';
// 2026-11-16：用户可配门控（设置页可关）—— 只取叶子模块，不拉整个 query barrel
import { resolveFeatureGate } from '@modules/query/featureGate';
// P1-2（#1820）：lean 工具面常驻名单（与工具栏/计量的单一事实源）
import { isLeanResidentTool } from './toolSurfaceProfile';

const logger = getLogger('tools:categories');

// ============================================================
// Step 1: 工具类别定义
// ============================================================

// 2026-11-21：词表下沉到叶子模块（断开 `toolCategories ↔ runtimeToolMeta` 的 madge 环）；
// 本文件**原址再导出**，既有引用零改动。
export type { ToolCategory } from './toolCategoryTypes';
import type { ToolCategory } from './toolCategoryTypes';

/** 工具名 → 类别映射（覆盖运行时内置 + 模块注册工具；字面量键用于编译期完整性校验） */
const TOOL_CATEGORY_ENTRIES = {
  // ── file_read 文件只读（本地模型轻量集可用） ──
  file_read: 'file_read',
  glob: 'file_read',
  read_project_file: 'file_read',
  // ── file 文件写入/转换 ──
  file_write: 'file',
  file_edit: 'file',
  file_convert: 'file',
  write_project_file: 'file',
  // P1（2026-10-30）：VFS 四件合并为 `vfs`（op=read|list|stat|write）。
  // 归类 `file`（写类档）—— 它含 write op，与 `file_write` 同档；只读 op 的细粒度风险
  // 由工具自身 `riskClassFor(input)` / `isReadOnly(input)` 按 op 分档（权限面不受影响）。
  // 注册门控沿用 `VFS_ENABLED`（见 ToolManagerUtils 注释）。
  vfs: 'file',

  // ── shell 终端 ──
  bash: 'shell',
  powershell: 'shell',
  // 2026-10-08（工具可见性全面排查，守卫实测抓出）：`tungsten`（TungstenTool，交互式终端会话管理，
  // aliases 含 terminal/session）此前**完全未登记** ⇒ 落 misc ⇒ 一旦其条件启用即被静默裁剪。
  tungsten: 'shell',

  // ── code 代码 ──
  lsp: 'code',
  create_project: 'code',
  // 2026-10-08（同上）：`code_run`（CodeRunnerTool，多语言代码执行）此前未登记 ⇒ 同风险。
  code_run: 'code',
  // 2026-11-23：`code_analysis` 接线（只读静态分析，默认关；类别与能力包同 `code`）
  code_analysis: 'code',
  // P2（2026-12-08）：可执行技能包（沙箱内执行入口脚本，默认关）
  skill_run: 'code',

  // ── search 搜索（含技能发现/加载：tool_search 同链） ──
  grep: 'search',
  web_search: 'search',
  tool_search: 'search',
  // C5（2026-11-21，CD01–CD04 取证）：`search_codebase` 是**死键** —— 不在
  // `TOOL_NAME_CONSTANTS`、无 Tool 实现、无任何注册点（仅剩 ACP 放行表的同名残留，已同批清除）。
  // 原登记只会让类别表出现"永不命中的名字"，易被误读为"有该工具但被裁"。
  // P1（2026-10-30）：`skill` / `skill_view` / `skills_list` 合并为 `skill`（op=run|view|list）
  // ⇒ 只登记真名；旧名是 alias（不进类别表，否则 `getRealToolNamesForTask` 会算出未注册名）。
  skill: 'search',

  // ── network 网络 ──
  web_fetch: 'network',
  // P0（2026-12-07）：本机/开发 HTTP 探测（替代被拦截的 curl）
  http_probe: 'network',

  // ── image 图像 ──
  image: 'image',
  image_analysis: 'image',
  image_generate: 'image',
  image_svg_generate: 'image',
  image_display: 'image',
  media_image_convert: 'image',
  media_image_resize: 'image',
  media_image_crop: 'image',
  media_image_rotate: 'image',
  media_image_watermark: 'image',
  media_image_adjust: 'image',

  // ── video 视频 ──
  video: 'video',
  video_analysis: 'video',
  video_generate: 'video',
  video_display: 'video',
  browser_vision: 'video',
  media_video_compress: 'video',
  // 2026-10-06 订正：原键写作连字符形态（`media_video_extract-audio` / `-thumbnail`），
  // 与工具**真名**（下划线，见 `VideoExtractAudioTool.ts:18`）不一致，且 `toWireToolName()`
  // 视 `-` 为 wire-safe ⇒ 不会归一 ⇒ 真名两路都查不到该类目 ⇒ 落 `misc` ⇒ 被任务裁剪
  // （同族 `media_video_compress` 正常）。现改为与 `tool.name` 一致的形态。
  media_video_extract_audio: 'video',
  media_video_extract_thumbnail: 'video',

  // ── media 其他媒体 ──
  audio_play: 'media',
  music: 'media',
  media_info: 'media',
  media_delete: 'media',
  media_deleteBatch: 'media',
  media_qr_generate: 'media',
  media_qr_decode: 'media',
  // 2026-12-13（方案C）：PDF 抽取（文本层 / 本地 OCR / 云端视觉）是**只读读文件**能力，
  // 归只读子类 `media_read` ⇒ 通用任务面可见；`media` 仍只含写/删类工具。
  media_pdf_extract: 'media_read',
  // 2026-12-13（方案 §8 第 6 步）：任意文档的第一跳（只读概览）。同为纯读能力 ⇒ 同子类；
  // 不登记会落 `misc` ⇒ 被任何任务白名单裁掉（"注册了但模型看不见"，N-44 同族）。
  doc_inspect: 'media_read',
  document_render: 'media_read',

  // ── task 任务/todo/cron ──
  todo_write: 'task',
  // 2026-12-28（P0-2 / issue #1817）：模型主动压缩（任务域；默认披露白名单不收，按需 tool_search 发现）
  context_compact: 'task',
  task_stop: 'task',
  // P1（2026-10-30）：长任务清单三件合并为 `task_list`（op=create|get|update）
  task_list: 'task',
  // P4b（2026-10-16，方案 `dev_docs/20261016/工具可见性治理-P4a-影子工具评估.md` §2.2(1)）：
  // `task_output` 原为「声明面有名、零 loader、零类别登记」的影子工具 ⇒ 即使注册也会落
  // `misc` 被裁。它读的是 `taskRegistry` 的任务输出（真实现），且 `AgentTool` 提示词已
  // 引导模型"通过 TaskOutput 工具获取后台任务结果" ⇒ 不登记即留悬空承诺。归 `task`
  // （与 `get_task_list` 同族；该类别属 coding/agent 白名单 ⇒ 与"后台任务"场景一致）。
  task_output: 'task',
  // P1（2026-10-30）：cron 四件合并为 `cron`（op=create|list|stop|delete）
  cron: 'task',

  // ── session 会话 ──
  save_conversation: 'session',
  sessions: 'session',
  // N-44（2026-09-20，用户决策）：yield 让出工具补登记 —— 原先未登记 ⇒ 落 misc ⇒
  // 在任何任务下都被裁（实测 default 裁剪日志 removedNames 含 sessions_yield）。
  sessions_yield: 'session',

  // ── agent 代理 ──
  agent: 'agent',
  // D1 接线（2026-10-11）：coding 变体下 `team_create`/`team_delete` 成为**生效工具** ⇒ 必须显式
  // 登记类别（否则落 misc ⇒ 被裁剪，N-44 同族）。键名订正为**真工具名**（snake_case）；原
  // `TeamCreate`/`TeamDelete`（PascalCase）与真实注册名不符，属**死键**，一并订正。
  team_create: 'agent',
  team_delete: 'agent',

  // ── system 系统 ──
  monitor: 'system',
  trace_recording: 'system',
  time: 'system',
  // P1（2026-10-30）：`sleep` / `sleep_for` / `sleep_until` 合并为 `sleep`（mode 分派）
  // —— 真名仍是 `sleep`，类别口径不变（自唤醒两分支不再是独立工具名）。
  sleep: 'system',
  config: 'system',
  repl: 'system',
  notebook: 'system',
  // P1（2026-10-30）：`enter_worktree` / `exit_worktree` 合并为 `worktree`（op=enter|exit）
  worktree: 'system',

  // ── interaction 交互 ──
  ask_user_question: 'interaction',
  brief: 'interaction',
  // 2026-10-16：`propose_plan` 已下线（审批入口合并到 `ask_user_question`）⇒ 移除其类别登记；
  // 曾于 P4b 归入本类别（`interaction`，与 `ask_user_question` 同档）。

  // ── doc 文档 ──
  doc_generate: 'doc',
  // P4b（2026-10-16，P4a 评估 §2.2(3)）：`pdf` 原为影子工具。它是**唯一** PDF 生成器
  // （`media_pdf_extract` 只做抽取、`file_convert` 做格式转换），且 prompt 的
  // 「交付物落点口径」（`builtinSections.ts:683`）已把 `pdf` 列为生成类工具 ⇒ 归 `doc`
  // （该类别在 chat/default/coding/agent 四个主任务白名单内 ⇒ 与"通用生成"语义一致）。
  // ⚠️ 接线同时收口了 `extract`/`info` 两个假成功分支（见 PDFTool.ts 内注释）。
  pdf: 'doc',

  // ── notify 消息/通知 ──
  send_message: 'notify',
  push_notification: 'notify',
  subscribe_pr: 'notify',

  // ── channel 通道 ──
  channel: 'channel',
  broadcast: 'channel',
  list_peers: 'channel',

  // ── knowledge 知识库（保存/搜索/管理） ──
  // 2026-12-13：7 件恢复接线后**全部为内置工具**（进 `TOOL_NAME_CONSTANTS` 与生成物），
  // 故类别从 `RUNTIME_TOOL_CATEGORIES` 迁回本表（`MissingBuiltinToolCategory` 编译期强制）。
  knowledge_save: 'knowledge',
  knowledge_search: 'knowledge',
  knowledge_write: 'knowledge',
  knowledge_delete: 'knowledge',
  knowledge_import: 'knowledge',
  knowledge_export: 'knowledge',
  knowledge_restore: 'knowledge',
  knowledge_snapshots: 'knowledge',
  // 2026-11-23：`recall_memory` 接线（只读召回；与 knowledge_save 同域）
  recall_memory: 'knowledge',

  // ── mcp 三方 MCP 工具 ──
  // N-44：静态名归入 'mcp'；**动态名**（`McpToolWrapper` 的 `${server}__${tool}`）由
  // `getToolCategory` 的双下划线判据兜住（见该函数注释）。
  mcp_tool: 'mcp',
  mcp_resource: 'mcp',

  // ── assist 通用协作助手 ──
  // N-44（2026-09-20，用户决策）：plan / clipboard / canvas 从 misc 迁出 ——
  // 三者均为"任何对话都可能用到"的协作能力，此前因 misc 不被任何白名单收录而全程不可见。
  plan: 'assist',
  clipboard: 'assist',
  canvas: 'assist',
  // 2026-12-16：语音输入归 assist（chat/default/coding/agent 四个任务面均收录）
  voice_input: 'assist',
  // 2026-12-16：摄像头采集归 media（敏感外部操作，由风险档 external 走审批）
  camera: 'media',

  // ── 编译期完整性补齐（I-1，2026-10-18）──
  // 这些名字在 `TOOL_NAME_CONSTANTS` 中但此前未登记类别（落 misc ⇒ 被裁剪）。
  // 归类只影响「未来接线后的可见面」；当前它们均不在生成物 `TOOL_NAMES` ⇒
  // `conditional` 仍会使其不可见（零行为变更）。
  // 2026-10-23（Q-18）：原「下线类」6 个已摘除声明，故其类别登记一并移除。
  agents_list: 'agent',
  kanban: 'task',
  mcp_auth: 'mcp',
  music_generate: 'media',
  // 2026-12-16（U4）：tts 与 voice_input 同源归 assist —— 普通对话（chat/default）可见；
  // 原归 media ⇒ chat/default 类别白名单不含 media ⇒ 模型永远看不到"嘴巴"能力。
  tts: 'assist',

  // ── misc 其他（⚠️ 不会被任何任务白名单保留 —— 仅作"已知但不默认开放"的归档） ──
  // 2026-11-21（browser-use-and-computer-use-completion P1/P2）：两个工具已**解除归档** ——
  // browser 归入既有 `network`（只读网络抓取），computer_use 归入新 `desktop`；
  // 默认可见性由功能开关（`BROWSER` / `COMPUTER_USE`，默认 false）控制，不再靠 misc 类别静默裁剪。
  browser: 'network',
  computer_use: 'desktop',
} as const satisfies Record<string, ToolCategory>;

/**
 * **运行期注册工具**的类别表（I-2，2026-10-18）。
 *
 * 与内置表分离的原因：`TOOL_NAME_CONSTANTS` 只收标识符安全的内置名；
 * 冒号命名空间 / 模块运行期注册的名字无法进入该常量表，故单独登记并由
 * `scripts/../tests/tools/runtimeToolCategories.test.ts` 断言「已知运行期名字均已登记」。
 *
 * ⚠️ N-44/N-45：**不登记 ⇒ 落 misc ⇒ 不在任何任务白名单 ⇒ 被静默裁剪**。
 * wire 形态（如 `workflow_run-template`）由 `WIRE_KEYED_CATEGORIES` 自动派生，无需另登记。
 */
const RUNTIME_TOOL_CATEGORIES = {
  'office:workflow': 'doc',
  // N-45（2026-10-05）：懒加载注册的编排工具此前**完全未登记** ⇒ misc ⇒ 被裁剪
  'office:doc-pipeline': 'doc',
  'office:edit': 'doc',
  'calendar:add': 'calendar',
  'calendar:list': 'calendar',
  'calendar:update': 'calendar',
  'calendar:delete': 'calendar',
  'mail:send': 'mail',
  // 2026-12-13：`knowledge_*` 7 件已恢复为**内置注册**，类别迁至 `TOOL_CATEGORY_ENTRIES`。
  // P0-2 续（2026-10-08）：用户工作流模板工具（运行期注册，tools 域外）。
  'workflow:run-template': 'assist',
  // Phase 1 Task 1-4（2026-12-26）：模板管理/校验工具
  'workflow:manage-template': 'assist',
  // Phase 2 Task 2-2（2026-12-26）：子代理控制面（运行期注册）
  wait_agent: 'agent',
  interrupt_agent: 'agent',
  followup_task: 'agent',
  resume_agent: 'agent',
  close_agent: 'agent',
  list_agents: 'agent',
} as const satisfies Record<string, ToolCategory>;

/**
 * 对外只读视图（保留 `Record<string, ...>` 索引签名，供按动态工具名查找）。
 *
 * I-1：真正的字面量键在 `TOOL_CATEGORY_ENTRIES`，下方 `ALL_BUILTIN_TOOLS_CATEGORIZED`
 * 在**编译期**强制「`TOOL_NAME_CONSTANTS` 的每个内置工具都必须登记类别」——
 * 漏登记会让该常量类型不再是 `true` ⇒ `tsc` 直接报错。
 */
export const TOOL_CATEGORIES: Record<string, ToolCategory> = {
  ...TOOL_CATEGORY_ENTRIES,
  ...RUNTIME_TOOL_CATEGORIES,
};

type MissingBuiltinToolCategory = Exclude<
  // P1（2026-10-30）：合并后**只作 alias 保留**的旧名不要求登记类别（它们已不是注册面的工具名）
  Exclude<ToolNameConstant, LegacyAliasToolName>,
  keyof typeof TOOL_CATEGORY_ENTRIES
>;

/** 编译期断言：漏登记内置工具类别 ⇒ 本行类型错误（不是运行时告警）。 */
export const ALL_BUILTIN_TOOLS_CATEGORIZED: MissingBuiltinToolCategory extends never
  ? true
  : MissingBuiltinToolCategory = true;

/**
 * **有意归档**的工具（归类 `'misc'` ⇒ 不在任何任务白名单 ⇒ 对模型永久不可见）。
 *
 * 唯一事实源：`ARCHIVED_MISC_TOOLS`（守卫 `tests/tools/toolNameLists.test.ts` 据此断言
 * "misc 集合 == 本集合"，防止新工具被顺手扔进 `misc` 而静默消失）。
 * 新增到此集合必须有明确理由。
 *
 * 2026-11-21：`browser` / `computer_use` **已解除归档**（改为功能开关控制可见性，
 * 见 browser-use-and-computer-use-completion.md P1/P2）⇒ 当前为空集；保留机制本身，
 * 供未来需要"永久不可见"的工具使用。
 *
 * 2026-11-23（复查）：**空集不是缺陷**，机制由两处守卫覆盖 ——
 * ① `tests/tools/toolNameLists.test.ts`：`misc` 类工具集合必须**恰好**等于本集合（防新工具
 *   被顺手扔进 misc 而静默消失）；② `tests/tools/toolSearchCoverage.test.ts`：临时注入归档名
 * 验证"检索面排除归档项"仍生效（防机制空转）。新增条目必须有明确理由。
 */
export const ARCHIVED_MISC_TOOLS: ReadonlySet<string> = new Set([]);

/**
 * 未登记告警去重集（运行期兜底）。
 *
 * 为什么需要：**测试只能枚举"内置面"（`TOOL_NAMES`）**，而 `office:*` / `calendar:*` /
 * `mail:*` / `workflow:*` 等由**模块在运行期注册** ⇒ 测试看不见它们，漏登记**不会被 CI 发现**
 * （历史三次现场：`sessions_yield`、`office:doc-pipeline`、`workflow:run-template`）。
 * 注：`knowledge_*` 已于 2026-12-13 **恢复为内置注册**（见 `TOOL_CATEGORY_ENTRIES`），不再属此列。
 * 故在裁剪点对"落 `misc` 且非归档"的工具**首次出现即 WARN**，让该缺陷当场可观测。
 */
const warnedUnregisteredTools = new Set<string>();

/**
 * **wire 名 → 类别** 索引（N-45，2026-10-05）。
 *
 * 为什么必需：**出站工具定义用 wire 安全名**（`ChatRequestPrep.buildToolDefinitions`
 * 经 `toWireToolName()`：`office:workflow` → `office_workflow`），而按任务裁剪
 * （`filterToolsByTask`）读的正是定义里的名字。若只按真名建表，**冒号命名空间工具
 * 会全部查不到类别** ⇒ 落 `'misc'` ⇒ 被裁剪 ⇒ 模型函数清单里根本没有该工具。
 *
 * 实测（2026-10-05，探针核对运行期 77 个工具）：`office:workflow` 真名判为 `doc`
 * （default/chat 白名单内），wire 名却判为 `misc` ⇒ **被静默裁剪**，
 * 与"模型称该工具不存在 / `tool_search` 返回空"的现场一致。
 * 同机制适用于 `calendar:*`（4 个）与 `mail:send`（未在本实例注册，故未实测）。
 */
const WIRE_KEYED_CATEGORIES: Record<string, ToolCategory> = {};
for (const [name, category] of Object.entries(TOOL_CATEGORIES)) {
  const wire = toWireToolName(name);
  // 真名优先（下方查找顺序）；此处仅补 wire 形态，冲突时首个登记者胜出
  if (WIRE_KEYED_CATEGORIES[wire] === undefined) {
    WIRE_KEYED_CATEGORIES[wire] = category;
  }
}

/**
 * 获取工具类别（真名与 wire 名两种形态均可解析）。
 *
 * N-44（2026-09-20）两处更正：
 * 1. **未命中 → `'misc'`，而 `'misc'` 不在任何任务白名单 ⇒ 会被裁剪** ——
 *    原注释写"保底保留"与实现相悖，已更正。⇒ **新增工具必须显式登记类别**，
 *    否则即便已注册进 toolRegistry，对模型仍**永久不可见**（N-27 / N-37 / N-41 同族）。
 * 2. **MCP 动态工具**：`McpToolWrapper` 将其命名为 `${server}__${tool}`，无法预先登记 ⇒
 *    按双下划线判据归类为 `'mcp'`（实测现有内置工具名**均不含 `__`** ⇒ 判据无碰撞）。
 *
 * N-45（2026-10-05）补第 3 点：
 * 3. **形态陷阱**：登记用真名、裁剪用 wire 名 ⇒ 冒号工具全部落 misc 被裁。
 *    现按"真名 → wire 名 → misc"三级解析（见 `WIRE_KEYED_CATEGORIES`）。
 *    ⚠️ 回归警示：原测试用**真名**断言 `filterToolsByTask`，与生产（wire 名）不一致，
 *    故该缺陷长期漏检；测试须用 `function.name`（wire 形态）覆盖。
 */
export function getToolCategory(toolName: string): ToolCategory {
  if (isDynamicToolName(toolName)) return 'mcp';
  // C3（2026-11-21）：运行期登记（插件 / 模块工具）优先 —— 它们不在编译期表内，
  // 不查这里会落 `misc` ⇒ 被任何任务白名单裁剪（"注册了但模型看不见"）。
  const runtime = getRuntimeToolMeta(toolName);
  if (runtime) return runtime.category;
  return TOOL_CATEGORIES[toolName] ?? WIRE_KEYED_CATEGORIES[toolName] ?? 'misc';
}

/**
 * **动态工具名**判据（唯一入口）：MCP `McpToolWrapper` 的 `${server}__${tool}`。
 *
 * 为什么单独抽成函数（CS01）：该判据有两处消费者 —— ① 类别归类（{@link getToolCategory}）；
 * ② 严格披露预算的保留分级（{@link trimNamesToDisclosureBudget}）。两处若各写一份
 * `includes('__')`，一旦判据演进就会出现"归类算 mcp、预算算静态"的第二套口径。
 *
 * 实测现有内置工具名**均不含 `__`** ⇒ 判据无碰撞（见 {@link getToolCategory} 注释）。
 */
export function isDynamicToolName(toolName: string): boolean {
  return toolName.includes('__');
}

// ============================================================
// Step 2: 任务 → 工具类别映射
// 任务类型对齐 modelRouter.ts 的 TaskType
// ============================================================

/**
 * 各任务的工具类别白名单。裁剪时只保留命中这些类别的工具。
 * 未列出的任务类型 → 回退 `default` 保底集。
 */
export const TASK_TOOL_CATEGORIES: Record<string, ToolCategory[]> = {
  // 日常对话：轻量只读为主（文件读、搜索、网络、交互、会话、知识库、系统）
  // N-44（2026-09-20，用户决策）：补入 doc / channel / calendar / mail / mcp / assist ——
  // 这四类此前不在任何白名单内 ⇒ 其工具（doc_generate / channel / broadcast /
  // calendar:* / mail:send 等）对模型全程不可见；mcp 见 getToolCategory 判据；
  // assist = plan / clipboard / canvas。
  // 2026-10-11（真机事故修复）：补入 `shell` —— 原 chat/default 集**不含 shell** ⇒
  // `bash`/`powershell` 对模型不可见（运行日志实证：`taskType:"default"` 裁剪
  // 79→40，removedNames 含 bash/powershell）⇒ **普通（非项目）会话里的执行类任务
  // 无法跑命令**（模型只好自述"环境无 shell 工具"）。shell 是通用执行能力，
  // 小上下文场景已由独立的 `local` 轻量集兜底 ⇒ 不应再从通用集里剔除。
  // ⚠️ 可见性 ≠ 授权：命令执行仍走审批放行（BashTool / ApprovedCommandRegistry）。
  chat: [
    'file',
    'file_read',
    'shell',
    'search',
    'network',
    'interaction',
    'session',
    'knowledge',
    'system',
    'doc',
    'channel',
    'calendar',
    'mail',
    'mcp',
    'assist',
    // 2026-12-13（方案C）：只读 PDF 抽取（文本/OCR/视觉）——通用对话里读论文/白皮书是常态；
    // 只放只读子类，`media`（含删除/压缩）仍不放开。
    'media_read',
    // 2026-11-21：桌面自动化（computer_use）—— 仅"可见"，仍受 COMPUTER_USE 开关约束
    'desktop',
    // C3（2026-11-21）：第三方插件工具（未声明类别时的安全默认；用户装插件即为显式意图）
    'plugin',
  ],
  // 通用兜底（与 chat 一致，避免裁剪后无工具；含 shell，同 chat 的 2026-10-11 结论）
  default: [
    'file',
    'file_read',
    'shell',
    'search',
    'network',
    'interaction',
    'session',
    'knowledge',
    'system',
    'doc',
    'channel',
    'calendar',
    'mail',
    'mcp',
    'assist',
    // 2026-12-13（方案C）：同 chat（只读 PDF 抽取）
    'media_read',
    'desktop',
    // C3（2026-11-21）：第三方插件工具（与 chat 同口径）
    'plugin',
  ],
  // G-2（2026-10-18）：**远程 IM / Webhook 通道的最小工具面**（PoLP）。
  // 刻意**不含** `shell`（bash / powershell）与 `file`（file_write / file_edit / 写类）：
  // 远程消息来源不可信，执行命令 / 写盘必须由用户在本机会话内发起。
  // 保留只读与交互能力（读文件、搜索、网络、会话、知识库、系统、通道出站）。
  messaging: [
    'file_read',
    'search',
    'network',
    'interaction',
    'session',
    'knowledge',
    'system',
    'channel',
  ],
  // U-02（2026-10-20）：AlwaysOn **发现阶段**的最小工具面（只读 + 搜索）。
  // 刻意**不含**：`shell`（命令执行）、`file`（写/改）、`session`（派生/删除会话）、
  // `channel`（出站）、`network`（web_fetch / browser —— 可产生外部副作用）。
  // ⚠️ 生效恒集（`getMandatoryTools()`：能力开启时为 `todo_write` / `agent`）仍会被强制保留 ——
  //    这是全仓统一约定，本任务类型不单独例外；因此这里保证的是"**不含写盘/执行/会话/出站类**"，
  //    不是数学意义上的严格只读。
  alwayson_discovery: ['file_read', 'search'],
  // 简单问答/摘要：最轻量
  quick: ['search', 'network', 'system'],
  // 翻译润色：文件读 + 轻量
  translation: ['file', 'file_read', 'search', 'system'],
  // 编码：文件 + 终端 + 代码 + 搜索 + 网络 + 知识库 + 任务 + 系统 + MCP
  // N-44 扩展（2026-09-20，用户决策）：补 'mcp' —— 项目/编码会话是 MCP（GitHub/DB 等）
  // 最典型的使用场景，此前未加 ⇒ 该任务类型下 MCP 工具仍被裁。
  coding: [
    'file',
    'file_read',
    'shell',
    'code',
    'search',
    'network',
    'knowledge',
    'task',
    'system',
    'mcp',
    // 2026-10-08（用户裁定）：补 'assist' —— 用户工作流模板工具 `workflow:run-template`
    // 在**编码/代理**任务下同样适用（模板多为开发/运维流程），此前只在 chat/default 可见。
    // ⚠️ 副作用（如实）：同类的 plan / clipboard / canvas 也随之在这些任务下可见。
    'assist',
    // 2026-12-13（方案C）：编码会话读 PDF 规格/白皮书同样常见（只读抽取）
    'media_read',
    // C3（2026-11-21）：第三方插件工具（编码/代理场景同样是主要使用场景）
    'plugin',
  ],
  // 自主代理：编码全集 + 代理 + 会话 + MCP
  agent: [
    'file',
    'file_read',
    'shell',
    'code',
    'search',
    'network',
    'knowledge',
    'task',
    'agent',
    'session',
    'system',
    'mcp',
    // 2026-10-08（用户裁定）：同 coding（见上）。
    'assist',
    // 2026-12-13（方案C）：同 coding（只读 PDF 抽取）
    'media_read',
    // 2026-11-21：桌面自动化（受 COMPUTER_USE 开关约束）
    'desktop',
    // C3（2026-11-21）：第三方插件工具（与 coding 同口径）
    'plugin',
  ],
  // 定时任务：任务管理 + 通知 + 系统
  scheduled: ['task', 'notify', 'system'],
  // 图片生成/分析
  image: ['image', 'file', 'file_read', 'search', 'system'],
  vision: ['image', 'file', 'file_read', 'system'],
  ocr: ['image', 'file', 'file_read', 'system'],
  // 视频
  video: ['video', 'file', 'file_read', 'media', 'system'],
  text_to_video: ['video', 'file', 'file_read', 'media', 'system'],
  image_to_video: ['video', 'image', 'file', 'file_read', 'media', 'system'],
  // 语音（2026-12-16 U4：tts 类别改为 assist，任务白名单保留 media 并补 assist）
  tts: ['media', 'system', 'assist'],
  stt: ['media', 'system'],
  // 本地模型（Ollama/llama.cpp）：工具能力弱 + 上下文小，只保留最小只读集 + 提问交互。
  // 9 个工具（file_read 3 + search 4 + interaction 2），工具定义 ~1.4K tokens，
  // 使 8K 窗口下工具定义能真正发送（此前 19 个 ~2.9K tokens 超预算被整体移除 → 模型无工具）。
  local: ['file_read', 'search', 'interaction'],
  // 向量化/知识库：无工具需求（非对话任务）
  embedding: [],
  reranking: [],
  knowledge_compile: [],
};

/** 任务类型裁剪时默认回退的任务 key（保底，避免裁剪后工具集为空） */
export const DEFAULT_TASK_KEY = 'default';

/**
 * P3 修复（2026-09-17）：恒保留工具，不受任务类别裁剪影响。
 * todo_write 类别为 'task'，而 chat/default 白名单不含 'task'
 * → 普通对话中 todo_write 被裁剪 → 模型永不调用 → TaskCard 永不出现。
 * 任务/进度卡是通用协作能力，任何对话都须可用，故列为 mandatory 恒保留。
 *
 * N-41（2026-09-20）：`agent` 同理恒保留。实测 `taskType:"default"` 裁剪日志
 * （`streamMessageFlow` 的「按任务裁剪工具集」，before:60 → after:26）中 `agent`
 * 与 `sessions_yield` 均在 `removedNames` 内 ⇒ 普通对话里模型**看不到** agent，
 * 只能靠"越清单直接调用"（provider 不校验工具名是否在清单内、后端按注册表解析）
 * 侥幸可用 —— 表现即"时好时坏 / 模型自述该工具不可用"。并行子代理是通用协作能力，
 * 故纳入 mandatory（模型当轮即可派发并拿到结果，不依赖 yield）。
 *
 * 注：`sessions_yield` **未**纳入（用户 2026-09-20 决策）—— 其唯一用途是"让出轮次
 * 等子代理结算"，属长流程；若模型登记了却无人结算，会话会停在 running 等待态。
 * 它仍留在全量注册表（`sessions_yield` 可被越清单调用，恢复通路已装配）。
 *
 * ⚠️ 本集是**名义集**（不区分变体）；实际过滤一律走 `getMandatoryTools()`（见下）。
 */
export const MANDATORY_TOOLS: ReadonlySet<string> = new Set([
  'todo_write',
  'agent',
]);

/**
 * mandatory 工具的**能力前置**（变体收敛，2026-10-20）：
 * 只有对应能力开关开启时，该工具才允许被"恒保留"。
 *
 * 背景：`core` 变体在 `excludeFeatures` 里排除了 `AGENT`，但恒集写死 `agent`
 * ⇒ "变体裁掉了 agent，mandatory 又把它强制可见"的自相矛盾；P1 计划移除
 * `todo_write` 时会再撞一次。故恒集改为**由能力开关过滤**，不再无条件生效。
 */
export const MANDATORY_TOOL_REQUIRES: Readonly<Record<string, FeatureFlag>> = {
  todo_write: 'TODO',
  agent: 'AGENT',
};

/**
 * 当前**生效**的恒集：能力开关关闭的工具被剔除。
 *
 * - `coding` / `personal` / `enterprise`（AGENT + TODO 皆开）⇒ `{ todo_write, agent }`（与旧行为一致）；
 * - `core`（AGENT 关）⇒ `{ todo_write }`；
 * - `core` 若再移除 `TODO` ⇒ `{}`。
 *
 * ⚠️ 判定口径只此一处；**禁止**再用 `MANDATORY_TOOLS.has()` 做过滤（那会绕开变体收敛）。
 */
export function getMandatoryTools(): ReadonlySet<string> {
  const enabled = Object.keys(MANDATORY_TOOL_REQUIRES).filter((name) =>
    feature(MANDATORY_TOOL_REQUIRES[name]!)
  );
  if (enabled.length === MANDATORY_TOOLS.size) return MANDATORY_TOOLS;
  return new Set(enabled);
}

/** 该工具在当前变体下是否为**生效**的恒保留工具 */
export function isMandatoryTool(toolName: string): boolean {
  return getMandatoryTools().has(toolName);
}

/**
 * **默认披露面白名单**（AC-16，P4，2026-10-28）—— 方案 §9「默认披露集 ≤12」的落地口径。
 *
 * ## 是什么 / 不是什么
 * - **是**：`default` / `chat`（以及未指定任务时的回退集）下，**下发给模型**的工具白名单；
 * - **不是**删除：注册面（82）、执行面、`tool_search` 检索面、`coding` / `agent` 等任务类型
 *   一律不受影响 —— 未列入者仍**注册可调用**，模型可经 `tool_search` 检索到名字后直接调用
 *   （provider 不校验工具名，后端按注册表解析）。
 *
 * ## 为什么这 12 个（取舍依据）
 * - `tool_search` **必须在列**：否则被隐藏的 38 个工具对模型**永久不可达**（检索入口本身被藏
 *   = 功能缺失，不是预算决策）；
 * - 编码/执行核心：`file_read` / `file_write` / `file_edit` / `bash` / `grep`；
 * - 协作与规划：`agent`（并行子代理）/ `todo_write`（任务卡）；
 * - 外部信息：`web_fetch` / `web_search`；
 * - 交互与扩展：`ask_user_question` / `mcp_tool`（MCP 三方工具入口）。
 *
 * ## 与"同族合并"的关系（实测结论，见方案附录 D.5）
 * 合族（`fs_query`/`fs_mutate`/…）会让**工具总数 82 → 88**（违反 AC-16「只减不增」），且
 * schema 参数面**并集不减少**（两族下界即 1,486 token，超整个 1.5k 预算）⇒ 本仓采用
 * **披露面收口**：不新增、不删除，只收窄默认可见面。
 *
 * ## 改动方式
 * 想让某个工具重新可见：把它加进本集合（会触发 `toolDisclosureBudget` 门禁的红灯，
 * 必须同步下调基线 —— 这正是"显式评审"的入口）。
 */
export const DEFAULT_DISCLOSURE_TOOLS: ReadonlySet<string> = new Set([
  'file_read',
  'file_write',
  'file_edit',
  'bash',
  'grep',
  'agent',
  'todo_write',
  'web_fetch',
  'web_search',
  'ask_user_question',
  'mcp_tool',
  'tool_search',
  // 2026-12-16：voice_input 装配接线 —— 普通对话（chat/default）直接可见，
  // 否则会被默认披露白名单静默裁剪（显式评审：披露数 +1，基线经 measure:tool-disclosure --update 同步）。
  'voice_input',
  // 2026-12-16（U4）：tts 可见性修复 —— 与 voice_input 同源纳入默认披露面（普通对话可见），
  // 仍受 media_audio 能力包开关约束（显式评审：披露数 +1，基线同步）。
  'tts',
]);

/**
 * **平台专属**的默认披露工具（2026-11-07，方案 §6.4）。
 *
 * 为什么需要：`bash` 在 Windows 上走 cmd.exe（基命令白名单），`Get-ChildItem` 这类 cmd 不可执行的
 * 命令只能走 `powershell`；而它原先不在默认披露面 ⇒ chat 会话里模型看不到该工具，
 * 只能绕成 `bash` + `powershell -Command`（多一层包裹、引号易错，还要重复过两道安全链）。
 *
 * AC-16 例外（显式评审）：`default`/`chat` 面在 **Windows 上为 13 个**（其余平台仍 12），
 * 基线由 `bun run measure:tool-disclosure --update` 写入；该工具无平台无关实现
 * （`pwsh` 在 Linux/macOS 通常不存在）⇒ 不在非 Windows 面占 schema 预算。
 *
 * 平台专属披露项的**唯一事实源**（按平台索引）。
 *
 * 2026-11-08（CI 真机，ubuntu/macos 红）：此前这里是"按**宿主**平台算一次的 Set"，
 * 而 `isInDefaultDisclosure(name, platform)` 又暴露了 `platform` 形参 ⇒ 在非 Windows 宿主上
 * `isInDefaultDisclosure('powershell','win32')` 恒为 false（形参与事实源不一致，等于该形参**说谎**）。
 * 现改为平台表：判定只看**调用方给的平台**（缺省 `process.platform`，运行期行为不变）。
 */
const PLATFORM_DISCLOSURE_BY_PLATFORM: Readonly<
  Partial<Record<NodeJS.Platform, ReadonlySet<string>>>
> = {
  win32: new Set(['powershell']),
};

/**
 * 当前**宿主平台**上叠加的默认披露工具（供可见性报表/测试读取"本机实际面"）。
 *
 * 判定请统一走 `isInDefaultDisclosure(name, platform)`；本常量只表达"本机叠加项"。
 */
export const PLATFORM_DISCLOSURE_TOOLS: ReadonlySet<string> =
  PLATFORM_DISCLOSURE_BY_PLATFORM[process.platform] ?? new Set<string>();

/**
 * 该工具是否在**默认披露面**内（唯一判定；含平台专属项）。
 *
 * ⚠️ 所有"是否披露"的判定都必须走这里 —— 直接用 `DEFAULT_DISCLOSURE_TOOLS.has()` 会把
 * 平台专属项判成"未披露"（`filterToolsByTask` / `getRealToolNamesForTask` 两处曾各写一份）。
 */
export function isInDefaultDisclosure(
  toolName: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  // 2026-11-21：受功能开关约束的工具（browser / computer_use）属"**用户显式开启**才披露"。
  // 开关关闭 ⇒ 不计入默认披露面（披露预算基线不变）；打开 ⇒ 下一轮直接进入默认面。
  if (resolveToolFeatureGate(toolName)) return isToolEnabledByGate(toolName);
  // C3（2026-11-21）：运行期登记的工具（插件 / 模块）属**用户显式安装**的显式能力声明
  // ⇒ 不受"默认披露面白名单"收窄（与 `extraCategories` 同口径），否则装好的插件在 chat 下不可见。
  if (getRuntimeToolMeta(toolName)) return true;
  if (DEFAULT_DISCLOSURE_TOOLS.has(toolName)) return true;
  return PLATFORM_DISCLOSURE_BY_PLATFORM[platform]?.has(toolName) ?? false;
}

/** 该任务类型是否套用**默认披露面白名单**（`default` / `chat` / 未指定） */
function usesDefaultDisclosure(taskType: string | undefined): boolean {
  return (
    taskType === undefined ||
    taskType === DEFAULT_TASK_KEY ||
    taskType === 'chat'
  );
}

/**
 * 该工具是否**因默认披露面白名单**而不可见（唯一判定；`filterToolsByTask` 与可见性报表同源）。
 *
 * `extraCategories` 是**显式能力声明**（带图消息的 `image`、会话 profile 的 `media`/`coding`…）
 * ⇒ 命中即**放开**白名单：否则 TG-4 / D7-L2 的"按需追加能力"会被白名单静默吃掉
 * （2026-10-28 实测：带图会话看不到 `image_analysis`、profile 声明 `coding` 也加不进 `code` 类）。
 */
export function isOutsideDefaultDisclosure(
  toolName: string,
  taskType: string | undefined,
  extraCategories: readonly ToolCategory[] = []
): boolean {
  if (!usesDefaultDisclosure(taskType)) return false;
  if (isInDefaultDisclosure(toolName)) return false;
  if (isEvalVisibleTool(toolName)) return false;
  return !extraCategories.includes(getToolCategory(toolName));
}

/**
 * X2.1（2026-12-17）：**评测领域工具可见性门**（`LIRI_EVAL_DOMAIN_TOOLS`）。
 *
 * 为什么需要：动态 MCP 工具名（`${server}__${tool}`）既不在 `DEFAULT_DISCLOSURE_TOOLS`
 * 静态白名单、也不在运行期登记表 ⇒ `isOutsideDefaultDisclosure` 会把它们从 chat/default
 * 面的**模型可见面**里裁掉（`/v1/tools` 里注册成功，模型却看不见）。评测沙箱注入的领域工具
 * （`evaldomain__*`）因此无法被模型调用。
 *
 * 边界（与权限放行口**同一份名单、同一条 env**；只有评测沙箱会设置它）：
 * - 仅当 env 存在、合法（`parseEvalDomainToolAllowlist` 三态）且工具名在名单内才返回 true；
 * - 未设 env / 非法 / 名字不在名单 ⇒ false ⇒ 行为逐字不变；
 * - **只管可见性**：授权仍由 `PermissionChecker._resolveEvalDomainAllow` 判定。
 *
 * 按 env 原值记忆解析结果（每条工具调用一次 `JSON.parse` 是浪费；改 env 即失效）。
 */
let evalAllowMemo: {
  raw: string | undefined;
  names: ReadonlySet<string>;
} | null = null;

function isEvalVisibleTool(toolName: string): boolean {
  const raw = configManager.env(EVAL_DOMAIN_TOOLS_ENV);
  if (evalAllowMemo === null || evalAllowMemo.raw !== raw) {
    const parsed = parseEvalDomainToolAllowlist(raw);
    evalAllowMemo = {
      raw,
      names: parsed.kind === 'ready' ? parsed.names : new Set<string>(),
    };
  }
  return evalAllowMemo.names.has(toolName);
}

/**
 * P1-2（#1820）：`lean` 工具面基线可见性（与 `selectToolsForTurn` 的 lean 分支同源）。
 *
 * 规则：常驻名单（`getLeanToolNames()`，受能力包 kill-switch 约束）∪ 显式能力类别
 * （带图/生图/profile 的 `extraCategories`）∪ 评测领域放行（`LIRI_EVAL_DOMAIN_TOOLS`）。
 * 其余（office / media / knowledge_ 系 / team_ 系 / channel / web 等长尾）不常驻，可经 `tool_search` 发现；
 * 用户 `on` 覆写与重放路径在调用方叠加（本函数不读覆写）。
 */
export function isLeanSurfaceIncluded(
  toolName: string,
  extraCategories: readonly ToolCategory[] = [],
  platform: NodeJS.Platform = process.platform
): boolean {
  if (extraCategories.includes(getToolCategory(toolName))) return true;
  if (isLeanResidentTool(toolName, platform)) {
    return !isToolInDisabledCapabilityPack(toolName);
  }
  return isEvalVisibleTool(toolName);
}

// ============================================================
// 能力包（P0-2，2026-10-30）：可选能力**默认不披露**
//
// 背景：`DEFAULT_DISCLOSURE_TOOLS` 只收窄 `default`/`chat`；`coding`/`agent` 面按类别放行
// ⇒ 单轮仍下发 53/59 个工具。29 会话 32 127 次调用只用到 27/82 个工具 ⇒ 把"可选能力"
// 按包**默认关闭**（见治理方案 §4.3）。
//
// 与 AC-16 / P0-1 同口径：**只收窄下发面**，不是删除、不是注销 ——
//   · 工具仍注册、仍可执行；
//   · `tool_search` 的检索面是**全量已注册**（`ToolSearchTool`），故仍可检索到名字后按名调用；
//   · `settings.tools` 的 `on` 覆写切在 `filterToolsByTask` **之后**（`selectToolsForTurn`）
//     ⇒ 用户逐个放开优先于本层；
//   · `extraCategories`（带图消息的 `image`、会话 profile 的 `media` …）是**显式能力声明**
//     ⇒ 命中即放开（与 `isOutsideDefaultDisclosure` 同规则）。
//
// ⚠️ 只对**通用任务面**生效（`PACK_GATED_TASK_TYPES`）：`image` / `video` / `tts` 等任务类型的
// 类别白名单本身即"显式声明要这块能力"，若再被包裁掉就成了自相矛盾。
// ============================================================

/** 能力包 id（与 `FEATURE_FLAGS.TOOL_PACK_*` 一一对应） */
export type CapabilityPack =
  | 'media_image'
  | 'media_video'
  | 'media_audio'
  | 'doc_extra'
  | 'collab'
  | 'schedule'
  | 'workspace'
  | 'system_extra'
  // C1（2026-11-21，治理方案 v3 §14.2）：新增四包，**默认只在 full**（声明性，不改现状可见面）
  | 'desktop'
  | 'knowledge'
  | 'web'
  | 'code';

/** 工具面 profile（包元数据的声明维度；运行时读取见 `tools/toolSurfaceProfile.ts`） */
export type ToolPackProfile = 'minimal' | 'standard' | 'full';

interface CapabilityPackSpec {
  /** 用户/灰度的**总开关**（`feature()`）。默认开 ⇒ 是否下发仍由任务类别 + 下方元数据决定 */
  flag: FeatureFlag;
  /** 包内工具名（**真名**，非 wire 名；本包内均为无命名空间的内置名） */
  tools: readonly string[];
  /** 一句话说明（供日志 / 文档引用） */
  summary: string;
  /**
   * 该包在哪些 **profile** 下默认启用（声明性元数据，C1 只落数据、不接运行时判定）。
   *
   * ⚠️ 与 `flag` 是两个维度：`flag` 是"整包 kill-switch"，`defaultIn` 是"profile 默认成员"。
   * 现有 8 包装机时全开（2026-11-05 起 `TOOL_PACK_*` 默认 true）⇒ `defaultIn` 只是台账口径。
   */
  defaultIn: readonly ToolPackProfile[];
  /** 依赖包（被依赖包未开 ⇒ 本包内工具同样不应期望可用；C1 仅声明） */
  requires?: readonly CapabilityPack[];
  /** 平台专属包（`NodeJS.Platform`）。缺省 = 全平台 */
  platform?: NodeJS.Platform;
  /** 包级风险（设置页展示 / 默认开关建议；取包内**最高**风险的档） */
  risk: 'high' | 'write' | 'read';
  /** P4 物理拆包后的包名（当前全部为逻辑包 ⇒ 留空） */
  physicalPackage?: string;
}

/**
 * 能力包 → 工具清单（**唯一映射表**）。
 *
 * 取舍依据（`dev_docs/20261030/Liri-工具与命令治理方案-20261030.md` §4.3 + 附录 B）：
 * 只收"0 调用 + 可选能力"者；**实测有调用**的工具**不入包**（`channel` `config` `monitor`
 * `pdf` `file_convert` `notebook` `trace_recording` `stat_vfs` …）—— 样本只有 1 个用户，
 * 0 调用 ≠ 无需求，故"入包"只用于**默认不可见、可一键开**者。
 */
export const CAPABILITY_PACKS: Readonly<
  Record<CapabilityPack, CapabilityPackSpec>
> = {
  media_image: {
    flag: 'TOOL_PACK_MEDIA_IMAGE',
    summary: '图像生成/分析/展示/SVG',
    defaultIn: ['standard', 'full'],
    risk: 'write',
    tools: [
      'image',
      'image_analysis',
      'image_display',
      'image_generate',
      'image_svg_generate',
    ],
  },
  media_video: {
    flag: 'TOOL_PACK_MEDIA_VIDEO',
    summary: '视频生成/分析/展示（浏览器视觉已归 `desktop` 包）',
    defaultIn: ['standard', 'full'],
    risk: 'write',
    tools: [
      'video',
      'video_analysis',
      'video_display',
      'video_generate',
      'camera',
    ],
  },
  media_audio: {
    flag: 'TOOL_PACK_MEDIA_AUDIO',
    summary: '音频播放 / 音乐 / TTS',
    defaultIn: ['standard', 'full'],
    risk: 'write',
    tools: ['audio_play', 'music', 'tts'],
  },
  doc_extra: {
    flag: 'TOOL_PACK_DOC_EXTRA',
    summary: '文档生成（pdf / file_convert 因有实测调用不在包内）',
    defaultIn: ['standard', 'full'],
    risk: 'write',
    tools: ['doc_generate'],
  },
  collab: {
    flag: 'TOOL_PACK_COLLAB',
    summary: '团队 / 消息 / 广播（channel 因有实测调用不在包内）',
    defaultIn: ['standard', 'full'],
    risk: 'write',
    tools: [
      'team_create',
      'team_delete',
      'list_peers',
      'send_message',
      'broadcast',
    ],
  },
  schedule: {
    flag: 'TOOL_PACK_SCHEDULE',
    summary: '定时任务 / 睡眠 / 让出轮次（P1 后为合并名 cron / sleep）',
    defaultIn: ['standard', 'full'],
    risk: 'write',
    tools: ['cron', 'sleep', 'sessions_yield'],
  },
  workspace: {
    flag: 'TOOL_PACK_WORKSPACE',
    summary: '工作树 / 看板 / 建项目 / 存会话（P1 后 worktree 为合并名）',
    defaultIn: ['standard', 'full'],
    risk: 'write',
    tools: ['worktree', 'kanban', 'create_project', 'save_conversation'],
  },
  system_extra: {
    flag: 'TOOL_PACK_SYSTEM_EXTRA',
    summary:
      '剪贴板 / 简报 / 代理清单 / MCP 认证与资源（知识写入已归 `knowledge` 包）',
    defaultIn: ['standard', 'full'],
    risk: 'write',
    tools: ['clipboard', 'brief', 'agents_list', 'mcp_auth', 'mcp_resource'],
  },
  // ───── 新增四包（C1，2026-11-21）：声明性元数据 ─────
  // 四包开关默认开 ⇒ 包内工具是否下发仍由**任务类别白名单**决定（现状不变）；
  // `defaultIn: ['full']`（`web` 除外）表示"只有全量 profile 才把它们计入默认面"，
  // 供 C2 的 profile 选择器与设置页分组使用。
  desktop: {
    flag: 'TOOL_PACK_DESKTOP',
    summary: '桌面自动化 / 浏览器（受 COMPUTER_USE / BROWSER 开关二次约束）',
    defaultIn: ['full'],
    // computer_use 三平台适配（win32 PowerShell / darwin osascript / linux xdotool）⇒ 无平台限制
    risk: 'high',
    tools: ['computer_use', 'browser', 'browser_vision'],
  },
  knowledge: {
    flag: 'TOOL_PACK_KNOWLEDGE',
    // 2026-12-13：`knowledge_*` 7 件恢复内置注册 ⇒ 可在此静态枚举（此前注释称"运行期注册无法枚举"）
    summary: '知识库保存 / 检索 / 管理 / 版本 / 迁移 / 记忆召回',
    defaultIn: ['full'],
    risk: 'write',
    tools: [
      'knowledge_save',
      'knowledge_search',
      'knowledge_write',
      'knowledge_delete',
      'knowledge_import',
      'knowledge_export',
      'knowledge_restore',
      'knowledge_snapshots',
      'recall_memory',
    ],
  },
  web: {
    flag: 'TOOL_PACK_WEB',
    summary: '网络抓取 / 搜索（当前默认披露面成员，故 `standard` 也算默认）',
    defaultIn: ['standard', 'full'],
    risk: 'read',
    tools: ['web_fetch', 'web_search', 'http_probe'],
  },
  code: {
    flag: 'TOOL_PACK_CODE',
    summary: '代码智能 / 交互式 REPL / 多语言执行',
    defaultIn: ['full'],
    risk: 'high',
    tools: ['lsp', 'repl', 'code_run', 'code_analysis'],
  },
};

/** 工具名 → 能力包（`CAPABILITY_PACKS` 的派生索引；同族重复登记 ⇒ 首次求值即告警） */
const TOOL_PACK_INDEX: ReadonlyMap<string, CapabilityPack> = (() => {
  const index = new Map<string, CapabilityPack>();
  const duplicated: string[] = [];
  for (const [pack, spec] of Object.entries(CAPABILITY_PACKS) as [
    CapabilityPack,
    CapabilityPackSpec,
  ][]) {
    for (const toolName of spec.tools) {
      if (index.has(toolName)) {
        duplicated.push(`${toolName}（${index.get(toolName)} / ${pack}）`);
        continue;
      }
      index.set(toolName, pack);
    }
  }
  if (duplicated.length > 0) {
    logger.warn(
      '工具被登记到多个能力包 ⇒ 仅首个生效，请修正 CAPABILITY_PACKS',
      {
        duplicated,
      }
    );
  }
  return index;
})();

/** 该工具所属能力包（不在任何包内 ⇒ `undefined`） */
export function getCapabilityPackOf(
  toolName: string
): CapabilityPack | undefined {
  return TOOL_PACK_INDEX.get(toolName);
}

/**
 * 该能力包当前是否开启（每次现读）。
 *
 * P2（2026-11-21）：解析改为 `resolveFeatureGate` —— 优先级 env > **用户设置**
 * （`config.features.toolPack*`）> `feature()`。此前只读 `feature()` ⇒ 设置页的包开关
 * 即使写进配置也**永不生效**（假开关）。未配置用户值 ⇒ 逐字等于 `feature()`（零行为变更）。
 */
export function isCapabilityPackEnabled(pack: CapabilityPack): boolean {
  return resolveFeatureGate(CAPABILITY_PACKS[pack].flag);
}

/**
 * 该工具是否**因所属能力包未开**而不应下发给模型。
 *
 * 纯判定（不读 taskType / extraCategories —— 由调用方叠加，见 `filterToolsByTask`）。
 */
export function isToolInDisabledCapabilityPack(toolName: string): boolean {
  const pack = TOOL_PACK_INDEX.get(toolName);
  return pack !== undefined && !isCapabilityPackEnabled(pack);
}

/**
 * 套用能力包门控的**通用任务面**（其余任务类型 = 显式声明能力 ⇒ 不裁）。
 *
 * `undefined` 视作 `default`（与 `usesDefaultDisclosure` 同口径）。
 */
export const PACK_GATED_TASK_TYPES: ReadonlySet<string> = new Set([
  'default',
  'chat',
  'coding',
  'agent',
]);

/**
 * 合法类别集（**派生**自 `TASK_TOOL_CATEGORIES` 的全部取值，不手写清单）。
 *
 * C3（2026-11-21）：由 `toolVisibilityReport` 迁入本模块 —— 插件工具的 `category`
 * 校验（`plugins/utils/toolRegistration.ts`）也用它，避免为此拖入报表模块。
 */
const KNOWN_TOOL_CATEGORIES: ReadonlySet<string> = new Set<string>(
  Object.values(TASK_TOOL_CATEGORIES).flat()
);

/**
 * 把任意字符串校验为合法 `ToolCategory`（HTTP 入参 / 插件声明用）。
 *
 * ⚠️ `plugin` 也在合法集内（它被显式列入 chat/default/coding/agent 白名单）。
 */
export function isKnownToolCategory(value: string): value is ToolCategory {
  return KNOWN_TOOL_CATEGORIES.has(value);
}

/** 该任务面是否套用能力包门控 */
function usesPackageGating(taskType: string | undefined): boolean {
  return taskType === undefined || PACK_GATED_TASK_TYPES.has(taskType);
}

/** 已告警的组合（每个 taskType 只报一次，避免每轮刷屏） */
const warnedPackTaps = new Set<string>();

/**
 * 获取任务的工具类别白名单；未配置的任务回退 default 保底集。
 */
export function getTaskToolCategories(
  taskType: string | undefined
): ToolCategory[] {
  const categories = taskType ? TASK_TOOL_CATEGORIES[taskType] : undefined;
  return categories ?? TASK_TOOL_CATEGORIES[DEFAULT_TASK_KEY];
}

/**
 * 按任务过滤工具定义（Step 3 裁剪注入点使用）。
 * 兼容 OpenAI 兼容结构（name 在顶层或 function.name）。
 * @param toolDefinitions 待过滤的工具定义列表
 * @param taskType 当前任务类型
 * @param extraCategories 额外保留的类别（如带图消息注入 'image'，使 image_analysis 对模型可见）
 * @param options.skipDefaultDisclosure `true` ⇒ **忽略默认披露白名单**（仅 `full` 工具面使用；
 *   任务类别白名单与严格披露预算**仍然生效**）。缺省 `false` ⇒ 逐字等价既有行为。
 * @returns 仅包含任务类别白名单内工具的列表
 */
export function filterToolsByTask<
  T extends { name?: string; function?: { name?: string } },
>(
  toolDefinitions: T[],
  taskType: string | undefined,
  extraCategories: ToolCategory[] = [],
  options: { skipDefaultDisclosure?: boolean } = {}
): T[] {
  const allowed = new Set(getTaskToolCategories(taskType));
  for (const c of extraCategories) allowed.add(c);
  // 变体收敛（2026-10-20）：恒保留集由能力开关过滤（如 core 不含 AGENT ⇒ agent 不再恒保留）
  const mandatory = getMandatoryTools();
  // AC-16（P4，2026-10-28）：默认披露面白名单 —— 只收窄 `default`/`chat` 的**可见面**
  /** 本次新发现（且非归档）的"未登记类别"工具 —— 用于首次告警（去重由 warnedUnregisteredTools 承担） */
  const newlyUnregistered: string[] = [];
  /** 本次首次因能力包未开而被裁的工具（去重由 warnedPackTaps 承担） */
  const newlyPackTapped: string[] = [];
  const kept = toolDefinitions.filter((t) => {
    const toolName = t.name ?? t.function?.name ?? '';
    if (mandatory.has(toolName)) return true;
    if (
      !options.skipDefaultDisclosure &&
      isOutsideDefaultDisclosure(toolName, taskType, extraCategories)
    )
      return false;
    const category = getToolCategory(toolName);
    if (category === 'misc' && !ARCHIVED_MISC_TOOLS.has(toolName)) {
      if (!warnedUnregisteredTools.has(toolName)) {
        warnedUnregisteredTools.add(toolName);
        newlyUnregistered.push(toolName);
      }
    }
    const categoryAllowed = allowed.has(category);
    // P0-2（2026-10-30）：能力包未开 ⇒ 不下发（仍注册可执行，可经 tool_search 检索）。
    // `extraCategories` 是**显式能力声明**（带图消息的 `image`、会话 profile 的 `media`）⇒
    // 命中即放开（与 `isOutsideDefaultDisclosure` 同规则；不能只看 `allowed` —— 任务类别
    // 白名单也在其中，无法区分"任务允许"与"显式声明"）。
    if (
      categoryAllowed &&
      usesPackageGating(taskType) &&
      !extraCategories.includes(category) &&
      isToolInDisabledCapabilityPack(toolName)
    ) {
      if (!warnedPackTaps.has(toolName)) {
        warnedPackTaps.add(toolName);
        newlyPackTapped.push(toolName);
      }
      return false;
    }
    return categoryAllowed;
  });
  if (newlyPackTapped.length > 0) {
    logger.info(
      '能力包未开 ⇒ 工具本轮不下发（仍注册可调用，可经 tool_search 检索；' +
        '开关：FEATURE_TOOL_PACK_*=true）',
      { taskType: taskType ?? DEFAULT_TASK_KEY, tools: newlyPackTapped }
    );
  }
  if (newlyUnregistered.length > 0) {
    logger.warn(
      '工具未登记类别 ⇒ 落 misc ⇒ 不在任何任务白名单 ⇒ 被静默裁剪（模型永远看不到）；' +
        '请在 TOOL_CATEGORIES 显式登记（未登记的运行期工具只有此处可观测）',
      { taskType: taskType ?? DEFAULT_TASK_KEY, tools: newlyUnregistered }
    );
  }

  // P0-1（2026-10-30）：严格披露预算（`coding` / `agent` 面）—— 只收窄**下发面**，
  // 未列入者仍注册可调用（经 `tool_search` 检索），与 AC-16 的"披露 ≠ 删除"同口径。
  const budget = resolveDisclosureBudget(taskType);
  if (budget === undefined || kept.length <= budget) return kept;

  const nameOf = (t: T): string => t.name ?? t.function?.name ?? '';
  const { kept: keptNames, dropped } = trimNamesToDisclosureBudget(
    kept.map(nameOf),
    budget
  );
  if (dropped.length === 0) return kept;
  const keptSet = new Set(keptNames);
  logger.info(
    '严格披露预算：按优先级截断工具面（未列入者仍可经 tool_search 检索）',
    {
      taskType: taskType ?? DEFAULT_TASK_KEY,
      budget,
      before: kept.length,
      after: keptNames.length,
      droppedNames: dropped,
    }
  );
  return kept.filter((t) => keptSet.has(nameOf(t)));
}

/**
 * 任务类型 → **真实工具名**列表（与 `filterToolsByTask` 同口径，含 `getMandatoryTools()`）。
 *
 * 用途：需要"名字清单"而非"定义过滤"的调用方 —— 目前为 **LRTO 角色工具范围**
 * （`tasks/lro/contracts.ts` 的 `RoleConfig.taskType`）。
 *
 * ⚠️ **禁止手写工具名清单**：本仓真实注册名是 `bash` / `code_run` / `file_read` /
 * `file_write` / `file_edit` / `web_fetch` / `browser`…；历史上多处清单抄的是
 * hermes / Claude Code 的名字（`read_file` / `bash_exec` / `execute_code` / `web_extract`…）
 * ⇒ 对真实工具**永不命中**，功能静默失效（2026-10-08：LRTO 步骤工具范围即因此全错名）。
 * 派生自 `TOOL_CATEGORIES` 是唯一入口；守卫见 `tests/tools/toolNameLists.test.ts`。
 */
export function getRealToolNamesForTask(
  taskType: string | undefined
): string[] {
  const allowed = new Set(getTaskToolCategories(taskType));
  const derived = Object.entries(TOOL_CATEGORIES)
    .filter(([, category]) => allowed.has(category))
    .map(([name]) => name);
  const names = new Set([...derived, ...getMandatoryTools()]);
  // AC-16（P4）：与 `filterToolsByTask` 同源 —— 默认披露面白名单同样收窄本清单
  // （否则 LRTO 角色工具范围会比模型真实可见面更宽，形成第二套口径）。
  if (usesDefaultDisclosure(taskType)) {
    for (const name of names) {
      if (!isInDefaultDisclosure(name)) names.delete(name);
    }
  }
  // P0-2（2026-10-30）：能力包未开的工具同样从本清单剔除（同一判据，避免第二套口径）。
  if (usesPackageGating(taskType)) {
    for (const name of names) {
      if (isToolInDisabledCapabilityPack(name)) names.delete(name);
    }
  }
  // P0-1（2026-10-30）：严格披露预算同样收窄本清单（同一判据，避免第二套口径）
  const budget = resolveDisclosureBudget(taskType);
  if (budget === undefined) return [...names];
  return trimNamesToDisclosureBudget([...names], budget).kept;
}

// ============================================================
// 严格披露预算（P0-1，2026-10-30；`FEATURE_TOOL_DISCLOSURE_STRICT`，**2026-11-16 起默认开**）
//
// 背景（实测）：AC-16 的门禁只覆盖 `default`/`chat`；`coding` / `agent` 面没有上限，
// 真机单轮 68 个工具 / 105.2 KB schema（≈30k–42k token），而 29 个会话 32 127 次调用
// 只用到 27 个工具、前 5 个占 94%。本预算对这两类任务做**优先级截断**：
//   - 恒集（`getMandatoryTools()`）永远保留；
//   - 其余按 `STRICT_DISCLOSURE_PRIORITY` 顺序取到预算为止；
//   - 未列入者**仍注册可调用**（模型可经 `tool_search` 检索），不是删除。
// 回退：`FEATURE_TOOL_DISCLOSURE_STRICT=false`（env）⇒ 与本预算引入前逐字一致。
// ============================================================

/** 严格披露预算：任务类型 → 最多可见工具数（只对**开启开关**时生效） */
export const STRICT_DISCLOSURE_BUDGETS: Readonly<Record<string, number>> = {
  coding: 25,
  agent: 25,
};

/**
 * 严格披露下的**保留优先级**（越靠前越先保留）。
 *
 * 排序依据（实测，见 `dev_docs/20261030/Liri-工具与命令治理方案-20261030.md` §1.2）：
 * 前 12 个与 `DEFAULT_DISCLOSURE_TOOLS` 同源；其后是编码/代理场景的高频与结构性必需
 * （`glob` 21.2% / `powershell` 3.8% / `read_project_file` 1.9% / `tool_search` 0.8% …）。
 * 未列入者一律排在最后 —— 预算吃紧时先被截断，仍可经 `tool_search` 检索到。
 */
export const STRICT_DISCLOSURE_PRIORITY: readonly string[] = [
  // 2026-12-16（U4）：tts 仅需在 chat/default 默认面可见（无严格预算）；
  // 不放进严格优先级前缀，避免挤占 coding/agent 既有 25 项预算。
  ...[...DEFAULT_DISCLOSURE_TOOLS].filter((name) => name !== 'tts'),
  'glob',
  'powershell',
  'read_project_file',
  'write_project_file',
  'file_convert',
  'sessions',
  'sessions_yield',
  'vfs',
  'notebook',
  'skill',
  'plan',
  'clipboard',
  'brief',
  'lsp',
  'code_run',
  'create_project',
  'config',
  'monitor',
  // 2026-12-16（U4）：排在严格预算末尾（超预算时先被截断，仍可经 tool_search 检索）
  'tts',
];

/**
 * 当前任务类型下的严格披露预算（未开开关 / 该任务无预算 ⇒ `undefined`）。
 *
 * 单一判定入口：`filterToolsByTask` 与 `getRealToolNamesForTask` 都走这里。
 * 2026-11-16：改用用户可配门控（设置页「工具披露预算」；env `FEATURE_TOOL_DISCLOSURE_STRICT` 优先）。
 */
export function resolveDisclosureBudget(
  taskType: string | undefined
): number | undefined {
  if (!resolveFeatureGate('TOOL_DISCLOSURE_STRICT')) return undefined;
  return STRICT_DISCLOSURE_BUDGETS[taskType ?? DEFAULT_TASK_KEY];
}

/**
 * 按预算裁剪**工具名**（纯函数，单测直接打这里）。
 *
 * 规则：
 * - 数量未超预算 ⇒ 原样返回（`dropped` 为空）；
 * - 超预算 ⇒ **分级**保留：恒集 → **动态工具**（MCP `${server}__${tool}`）→ 其余按 `priority` 排名；
 * - 恒集数量本身超预算 ⇒ **恒集全留**（预算是软上限，恒集不可裁）；
 * - 返回值保持**原顺序**（provider 侧输出稳定）。
 *
 * 为什么动态工具排在静态优先级**之前**（2026-10-30，Google 建议 #2 落地）：
 * 它们的名字**无法预先登记**进 `STRICT_DISCLOSURE_PRIORITY` ⇒ 若一律排在最后，开关一开就会把
 * 用户**主动安装**的 MCP/三方工具全部静默隐藏（只剩 `mcp_tool` 通用入口），与"安装即可用"相悖。
 * 预算仍是硬开销：动态工具**占名额**，被挤掉的是静态工具（仍注册、可经 `tool_search` 检索）。
 */
export function trimNamesToDisclosureBudget(
  names: readonly string[],
  budget: number,
  options: {
    mandatory?: ReadonlySet<string>;
    priority?: readonly string[];
  } = {}
): { kept: string[]; dropped: string[] } {
  const unique = [...new Set(names)];
  if (unique.length <= budget) return { kept: unique, dropped: [] };

  const mandatory = options.mandatory ?? getMandatoryTools();
  const priority = options.priority ?? STRICT_DISCLOSURE_PRIORITY;
  const rankOf = new Map<string, number>();
  priority.forEach((n, i) => {
    if (!rankOf.has(n)) rankOf.set(n, i);
  });

  const ordered = unique
    .map((name, index) => ({
      name,
      index,
      // 分级：0 = 恒集（不可裁）｜1 = 动态工具（安装即应可见）｜2 = 静态工具（按优先级）
      tier: mandatory.has(name) ? 0 : isDynamicToolName(name) ? 1 : 2,
      rank: rankOf.get(name) ?? Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => a.tier - b.tier || a.rank - b.rank || a.index - b.index);

  const mustKeepCount = unique.filter((n) => mandatory.has(n)).length;
  const keepCount = Math.max(budget, mustKeepCount);
  const keptSet = new Set(ordered.slice(0, keepCount).map((x) => x.name));

  return {
    kept: unique.filter((n) => keptSet.has(n)),
    dropped: unique.filter((n) => !keptSet.has(n)).sort(),
  };
}
