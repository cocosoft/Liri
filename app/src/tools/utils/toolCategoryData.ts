/**
 * 工具分类/任务白名单/能力包静态数据（P2 切片 44 / issue #1799 自 toolCategories.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';
import type { FeatureFlag } from '@openliri/kernel';
import type { ToolCategory } from '../toolCategoryTypes';

const logger = getLogger('tools:categories');

/** 工具名 → 类别映射（覆盖运行时内置 + 模块注册工具；字面量键用于编译期完整性校验） */
export const TOOL_CATEGORY_ENTRIES = {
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
export const RUNTIME_TOOL_CATEGORIES = {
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

// T2：可选能力包 manifest 类型与三态注册表位于 `tools/packs/`；本表的
// `CAPABILITY_PACKS` 继续作为旧可见性/kill-switch 兼容视图保留。
export type {
  CapabilityPackManifest,
  CapabilityPackState,
} from '../packs/types';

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
export const TOOL_PACK_INDEX: ReadonlyMap<string, CapabilityPack> = (() => {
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
