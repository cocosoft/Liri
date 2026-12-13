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
 * ## 如实边界
 * - 只登记**本机真正常驻注册**的 media 族；`calendar:*` / `mail:send` / `office:*` 依赖各自模块
 *   与外部服务（且 office 需 MCP），本表**不猜**其风险，待对应模块接线时再补。
 * - 声明风险**已进入审批判定**（2026-12-13）：`registerRuntimeToolMeta` 登记后经
 *   `runtimeToolRiskBridge` 注入 `resolveRiskClass()` —— `read` ⇒ 免问、`write` ⇒ 仍询问。
 *   缺这条接线时模块工具一律落 `undeclared` ⇒ 只读工具每次调用都进 Inbox（真机实证）。
 */

import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';
import type { ToolCategory } from './toolCategoryTypes';

/** 模块工具的治理声明（模块来源 + 风险 + 副作用） */
export interface ModuleToolGovernance {
  /** 运行期工具真名（与 `globalToolManager.registerTool` 一致） */
  name: string;
  /** 来源模块（同族可整体追溯） */
  module: 'media' | 'workspace' | 'chat';
  /** 归属包（缺省按能力包推导） */
  pack?: string;
  /** 工具类别（缺省按名称查表；内部短路面工具需显式声明） */
  category?: ToolCategory;
  /** 风险类别（`read` / `write`；不含 `shell` —— 模块工具不执行任意命令） */
  riskClass: Extract<ToolRiskClass, 'read' | 'write'>;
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

/** media 族运行期工具治理声明（15 个，与 `MediaModule.onReady()` 一一对应） */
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

/** 按名查模块工具治理声明（未登记 ⇒ `undefined`） */
export function moduleToolGovernanceOf(
  name: string
): ModuleToolGovernance | undefined {
  return MEDIA_TOOL_GOVERNANCE.find((g) => g.name === name);
}

/** media 族运行期工具名（升序；供台账对账 / 矩阵遍历） */
export const MEDIA_TOOL_NAMES: readonly string[] = [
  ...MEDIA_TOOL_GOVERNANCE.map((g) => g.name),
].sort();
