// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 模块工具治理声明（2026-11-28，11-26 盘点 §7.5）
 *
 * ## 背景
 * `media_*` 由 `MediaModule.onReady()` 在**运行期**注册，既不在 `TOOL_NAME_CONSTANTS`
 * 也不在 `TOOL_EFFECTS`（后者是 `Record<ToolName,…>`，只覆盖内建工具）⇒
 * 可见性报表里风险恒为 `unknown`、治理矩阵完全看不到它们。
 *
 * ## 设计（单源 + 三处消费，CS01）
 * - 本表是**模块工具的治理事实源**（风险 / 只读 / 副作用）；
 * - `MediaModule` 注册工具时用 `registerRuntimeToolMeta` 广播（可见性报表据此给风险档）；
 * - `gen-tool-governance` 用它追加矩阵行（**静态声明驱动，不实例化模块**，避免 DocModule 连 MCP）；
 * - `moduleToolLedger.test.ts` 用它的名字集合核对「声明 == 运行期注册」。
 *
 * ## 覆盖范围（2026-12-13 补齐）
 * - `media`（16）/ `calendar`（4）/ `mail`（1）/ `office`（2）四族模块工具；
 * - `chat`（3）：`session_lookup` / `get_tool_result` / `list_tool_calls` —— 执行入口**短路**返回、
 *   不注册进 `ToolRegistry`，但同样需要风险声明（`LOCAL_QUERY_TOOL_GOVERNANCE`）；
 * - `office:*` 由 `DocModule` 注册（依赖 MCP officecli）⇒ 本表是**静态声明**，运行期接线在
 *   `DocModule.setupOrchestrator()`；矩阵生成器只读本表，不实例化模块。
 * - 声明风险**已进入审批判定**：`registerRuntimeToolMeta` 登记后经
 *   `runtimeToolRiskBridge` 注入 `resolveRiskClass()` —— `read` ⇒ 免问、`write` / `external` ⇒ 仍询问。
 *   缺这条接线时模块工具一律落 `undeclared` ⇒ 只读工具每次调用都进 Inbox（真机实证）。
 */

import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';
import type { ToolCategory } from './toolCategoryTypes';

/** 模块工具的治理声明（模块来源 + 风险 + 副作用） */
export interface ModuleToolGovernance {
  /** 运行期工具真名（与 `globalToolManager.registerTool` 一致） */
  name: string;
  /** 来源模块（同族可整体追溯） */
  module: 'media' | 'workspace' | 'chat' | 'calendar' | 'mail' | 'doc';
  /** 归属包（缺省按能力包推导） */
  pack?: string;
  /** 工具类别（缺省按名称查表；内部短路面工具需显式声明） */
  category?: ToolCategory;
  /**
   * 风险类别（`read` / `write` / `external`；不含 `shell` —— 模块工具不执行任意命令）。
   * `external` 用于**外发**（`mail:send` / 跨模块编排）⇒ 与内建同名档同样进 Inbox。
   */
  riskClass: Extract<ToolRiskClass, 'read' | 'write' | 'external'>;
  /** 该工具按 `action`/`op` 分档（矩阵标为动态声明，不把整工具定性为最坏档） */
  riskPerAction?: boolean;
  /** 是否只读（供并发 / 沙箱豁免判定读同一事实） */
  readOnly: boolean;
  /** 副作用声明（与 `TOOL_EFFECTS` 同语义） */
  effect: { idempotent: boolean; sideEffect: 'none' | 'local' | 'external' };
  /** 是否破坏性（删除类；供审计/提示，不直接参与审批） */
  destructive?: boolean;
}

const READ = {
  idempotent: true,
  sideEffect: 'none',
} as const;
const WRITE = {
  idempotent: false,
  sideEffect: 'local',
} as const;

/** media 族运行期工具治理声明（17 个，与 `MediaModule.onReady()` 一一对应） */
export const MEDIA_TOOL_GOVERNANCE: readonly ModuleToolGovernance[] = [
  // 图像处理（写产物）
  {
    name: 'media_image_convert',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  {
    name: 'media_image_resize',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  {
    name: 'media_image_crop',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  {
    name: 'media_image_rotate',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  {
    name: 'media_image_watermark',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  {
    name: 'media_image_adjust',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  // 只读信息 / 抽取 / 解码
  {
    name: 'media_info',
    module: 'media',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
  {
    name: 'media_pdf_extract',
    module: 'media',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
  {
    name: 'media_qr_decode',
    module: 'media',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
  // 2026-12-13（方案 §8 第 6 步）：任意文档的第一跳 —— 纯读概览（格式 / 页数 / 文本覆盖），
  // 不返回正文、不渲染、不发起 OCR ⇒ `read`，与 `media_pdf_extract` 同档。
  {
    name: 'doc_inspect',
    module: 'media',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
  // 2026-12-18（T-11 Phase A）：页面渲染 —— 只读输入，产物写受管 temp；不发起 OCR/上传 ⇒ `read`。
  {
    name: 'document_render',
    module: 'media',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
  // 二维码生成（写产物）
  {
    name: 'media_qr_generate',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  // 视频处理（写产物）
  {
    name: 'media_video_compress',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  {
    name: 'media_video_extract_audio',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  {
    name: 'media_video_extract_thumbnail',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
  },
  // 删除（破坏性；另由工具自身 requireApproval 弹卡）
  {
    name: 'media_delete',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
    destructive: true,
  },
  {
    name: 'media_deleteBatch',
    module: 'media',
    riskClass: 'write',
    readOnly: false,
    effect: WRITE,
    destructive: true,
  },
];

/**
 * calendar 族（4 个，`CalendarModule.onReady()` 注册）
 *
 * `calendar:list` 只读 ⇒ READ 免问；写类仍询问；`calendar:delete` 破坏性 ⇒ 始终询问
 * （`default` 档「无规则即放行」不得把删除类静默放行）。
 */
export const CALENDAR_TOOL_GOVERNANCE: readonly ModuleToolGovernance[] = [
  {
    name: 'calendar:add',
    module: 'calendar',
    pack: 'calendar',
    category: 'calendar',
    riskClass: 'write',
    readOnly: false,
    effect: { idempotent: false, sideEffect: 'local' },
  },
  {
    name: 'calendar:list',
    module: 'calendar',
    pack: 'calendar',
    category: 'calendar',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
  {
    name: 'calendar:update',
    module: 'calendar',
    pack: 'calendar',
    category: 'calendar',
    riskClass: 'write',
    readOnly: false,
    effect: { idempotent: false, sideEffect: 'local' },
  },
  {
    name: 'calendar:delete',
    module: 'calendar',
    pack: 'calendar',
    category: 'calendar',
    riskClass: 'write',
    readOnly: false,
    effect: { idempotent: false, sideEffect: 'local' },
    destructive: true,
  },
];

/** mail 族（1 个，`MailModule.onReady()` 注册）：SMTP 外发 ⇒ `external` */
export const MAIL_TOOL_GOVERNANCE: readonly ModuleToolGovernance[] = [
  {
    name: 'mail:send',
    module: 'mail',
    pack: 'mail',
    category: 'mail',
    riskClass: 'external',
    readOnly: false,
    effect: { idempotent: false, sideEffect: 'external' },
  },
];

/**
 * office 族（3 个，`DocModule.setupOrchestrator()` 注册）
 *
 * - `office:workflow` 会**跨模块编排**（`mail:send` / `calendar:*` / `doc:*`）⇒ 按 `external`
 *   记（最保守；不能因"有时只读文档"而降档）；
 * - `office:doc-pipeline` 只在本机产出文档 ⇒ `write`；
 * - `office:edit` 局部修改既有文档副本并另存到输出目录（原文件不动）⇒ `write`。
 */
export const OFFICE_TOOL_GOVERNANCE: readonly ModuleToolGovernance[] = [
  {
    name: 'office:workflow',
    module: 'doc',
    pack: 'office',
    category: 'doc',
    riskClass: 'external',
    readOnly: false,
    effect: { idempotent: false, sideEffect: 'external' },
  },
  {
    name: 'office:doc-pipeline',
    module: 'doc',
    pack: 'office',
    category: 'doc',
    riskClass: 'write',
    readOnly: false,
    effect: { idempotent: false, sideEffect: 'local' },
  },
  {
    name: 'office:edit',
    module: 'doc',
    pack: 'office',
    category: 'doc',
    riskClass: 'write',
    readOnly: false,
    effect: { idempotent: false, sideEffect: 'local' },
  },
];

/**
 * 本地查询工具（3 个；会话侧**短路**工具，2026-12-03 起声明，2026-12-13 迁入本表）
 *
 * 由执行入口短路返回、**不注册进 `ToolRegistry`** ⇒ `/v1/tools` 与可见性报表看不到它们；
 * 风险仍须登记（`registerLocalQueryToolMeta()` 启动时广播），否则属「模型可见却未治理」。
 * 三者均只读。
 */
export const LOCAL_QUERY_TOOL_GOVERNANCE: readonly ModuleToolGovernance[] = [
  {
    name: 'session_lookup',
    module: 'chat',
    pack: 'context-engine',
    category: 'session',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
  {
    name: 'get_tool_result',
    module: 'chat',
    pack: 'context-engine',
    category: 'session',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
  {
    name: 'list_tool_calls',
    module: 'chat',
    pack: 'context-engine',
    category: 'session',
    riskClass: 'read',
    readOnly: true,
    effect: READ,
  },
];

/** 全部模块工具治理声明（对账 / 矩阵遍历用） */
export const ALL_MODULE_TOOL_GOVERNANCE: readonly ModuleToolGovernance[] = [
  ...MEDIA_TOOL_GOVERNANCE,
  ...CALENDAR_TOOL_GOVERNANCE,
  ...MAIL_TOOL_GOVERNANCE,
  ...OFFICE_TOOL_GOVERNANCE,
  ...LOCAL_QUERY_TOOL_GOVERNANCE,
];

/** 按名查模块工具治理声明（未登记 ⇒ `undefined`） */
export function moduleToolGovernanceOf(
  name: string
): ModuleToolGovernance | undefined {
  return ALL_MODULE_TOOL_GOVERNANCE.find((g) => g.name === name);
}

/** media 族运行期工具名（升序；供台账对账 / 矩阵遍历） */
export const MEDIA_TOOL_NAMES: readonly string[] = [
  ...MEDIA_TOOL_GOVERNANCE.map((g) => g.name),
].sort();

/** calendar 族运行期工具名（升序） */
export const CALENDAR_TOOL_NAMES: readonly string[] = [
  ...CALENDAR_TOOL_GOVERNANCE.map((g) => g.name),
].sort();

/** mail 族运行期工具名（升序） */
export const MAIL_TOOL_NAMES: readonly string[] = [
  ...MAIL_TOOL_GOVERNANCE.map((g) => g.name),
].sort();

/** office 族运行期工具名（升序） */
export const OFFICE_TOOL_NAMES: readonly string[] = [
  ...OFFICE_TOOL_GOVERNANCE.map((g) => g.name),
].sort();
