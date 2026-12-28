/**
 * streamMessageFlow 的「**本轮工具集选择**」——任务类型判定 + 按任务裁剪（P2-1i）。
 *
 * 动因（S3 工具调用 / 上下文预算）：该段此前**内联**在 `runStreamMessage`（约 62 行）：先按
 * 「调用方显式 `metadata.taskType` > 本地 LLM 端点（llama.cpp/ollama）→ `local`」定任务类型，
 * 再叠加 **K4（2026-09-06）项目执行意图提升 coding**、**D7/L2（2026-09-10）带图保留 image 类**，
 * 最后 `filterToolsByTask` 裁剪。判据与两条历史修复的动因全部沉在编排函数里 ⇒ 无法独立测试。
 *
 * 拆分手法（与 P2-1d-3 / P2-1d-4 / P2-1h 一致）：**判据/变换外移、动作留下** ——
 * 本模块给出「最终任务类型 + 裁剪后工具集 + 留痕所需的差集」，**`logger.info` 的实际调用
 * 与 `toolDefinitions` 的原地替换留在编排函数**。
 *
 * 依赖方向：本模块依赖 `@modules/tools`（`filterToolsByTask`）、`../services/ChatHelper`（本地端
 * 点判定）、`../taskIntent`（执行意图判定）—— 均为 chat 编排层既有依赖，无新环。
 */

import {
  filterToolsByTask,
  resolveToolProfileCategories,
  applyToolVisibilityOverrides,
  isBlockedForUntrustedOrigin,
  getCoreToolNames,
  isLeanSurfaceIncluded,
  type ToolCategory,
  type ToolSurfaceProfile,
  type ToolVisibilityOverrides,
} from '@modules/tools';
import type { ToolDefinition } from '@modules/ai';
import { isLocalLlmEndpoint } from '../services/ChatHelper.js';
import {
  isExecutionTaskIntent,
  hasImageArtifactIntent,
} from '../taskIntent.js';

export interface ToolSelectionInput {
  /** 全量工具定义（调用方此前可能已注入 `session_lookup` 等） */
  tools: ToolDefinition[];
  /** 调用方显式指定的任务类型（`options.metadata.taskType`；**非字符串视为未指定**） */
  explicitTaskType: unknown;
  /** 本轮 provider 的 baseUrl（用于本地 LLM 端点判定）；未取到 ⇒ `undefined` */
  baseUrl?: string;
  /** 会话 `metadata.projectId`（仅**项目会话**触发执行意图提升） */
  projectId?: string;
  /** 最后一条用户消息文本（执行意图判定输入） */
  lastUserText: string;
  /** 本轮是否带图片（带图必须保留 image 类工具，D7/L2） */
  hasImages: boolean;
  /**
   * TG-4 / T1-13（2026-10-13）：**会话 profile 能力标签**（`session.metadata.toolProfile`）。
   * 经 `resolveToolProfileCategories` 映射为**追加类别** ⇒ 实现「会话声明能力 → 动态追加可见工具」。
   * 未声明 / 空 ⇒ 零行为变更。
   */
  profile?: readonly string[];
  /**
   * T1-13 / `✅-4` R-A（2026-10-13）：**重放强制可见集**（宿主在会重算工具面的续跑分支注入；
   * 受 `PREPARED_SNAPSHOT_REPLAY`，**默认开**）。提供时**跳过**任务 / profile 裁剪，
   * 取名字命中该集合的工具 ⇒ 重放工具面 = **落盘快照**。未提供 ⇒ 逐字等价现状。
   */
  forcedVisibleTools?: readonly string[];
  /**
   * P2（2026-10-16，方案 `dev_docs/20261016/工具可见性治理方案`）：**用户可见性覆写**（三态）。
   * 由调用方经 `readToolVisibilityOverrides()` 取（`settings.tools`）。**未提供 / 空表 ⇒ 恒等
   * ⇒ 零行为变更**。⚠️ 与 `forcedVisibleTools`（重放）**互斥**：重放路径不得叠加覆写，否则
   * 重放工具面会与落盘快照分叉（方案 R6 / `✅-4`）。
   */
  overrides?: ToolVisibilityOverrides;
  /**
   * 2026-11-07（方案 §6.4 续）：本会话经 `tool_search` **已发现**的工具名。
   *
   * 这些工具已注册、执行也不拦，但不在本轮披露面 ⇒ 模型看不到 schema 就不会调用。
   * 提供时按名从 `tools`（**裁剪前全量**）补回 ⇒ "搜到了就能直接用"。
   * **未提供 / 空 ⇒ 零行为变更**；重放路径（`forcedVisibleTools`）**不叠加**（快照必须可复现）。
   */
  discoveredToolNames?: readonly string[];
  /**
   * T25-07 可见面收敛（2026-11-10）：本会话是否为**渠道入站驱动的不可信来源**。
   *
   * 执行层（`ToolExecutionService`）对这类会话拒绝一切 `sideEffect !== 'none'` 的工具；
   * 若它们仍在披露面，模型会反复尝试 ⇒ `consecutiveInvalidTurns` 撞断路器 ⇒ 整轮判失败
   * （真机实证：QQ 发消息必回「⚠️ 消息处理失败，请稍后重发重试。」）。
   * 置 `true` ⇒ 按**同一判据**（`isBlockedForUntrustedOrigin`）把它们移出可见面，
   * 使「可见 == 可执行」。缺省 / `false` ⇒ 零行为变更。
   */
  untrustedOrigin?: boolean;
  /** 2026-12-26（DSH sidechat）：侧会话只读工具面 */
  sideChat?: boolean;
  /**
   * C2（2026-11-21，治理方案 v3 §14.1）：**运行时工具面档位**（`settings.toolSurface`）。
   *
   * - 缺省 / `'standard'` ⇒ 逐字等于改动前（D5：合入即零行为变更）；
   * - `'minimal'` ⇒ 只保留 L0 核心（`getCoreToolNames()`）∪ 用户 `on` ∪ 已发现，
   *   **跳过** `filterToolsByTask`（任务裁剪会让核心面随 taskType 漂移；`AGENT` 开启时
   *   恒集还会把 `agent` 捎进来，压不到 9）；
   * - `'lean'`（P1-2 / #1820）⇒ 常驻核心 + 任务/记忆/技能扩展（`getLeanToolNames()`），
   *   保留显式能力类别（带图/生图/profile）与评测领域门；同样跳过任务裁剪，长尾走 `tool_search`；
   * - `'full'` ⇒ 现有链路 + **忽略默认披露白名单**（任务类别与严格预算仍生效）。
   */
  surface?: ToolSurfaceProfile;
}

export interface ToolSelectionResult {
  /** 最终任务类型（可能 `undefined` ⇒ 取保底 default 集） */
  taskType: string | undefined;
  /** 是否因【项目会话 + 执行意图】被提升为 `coding`（供调用方留痕） */
  promotedByExecutionIntent: boolean;
  /**
   * P1-1（2026-11-28）：是否因【无图但为造图请求】追加了 `image` 类别（供调用方留痕/观测）：
   * 仅当 `hasImages=false` 且 `hasImageArtifactIntent(lastUserText)` 为真。
   */
  imageIntentPromoted: boolean;
  /** 裁剪后的工具集 */
  tools: ToolDefinition[];
  /** 被裁掉的工具名（与原实现同口径：原顺序，`function.name ?? ''`） */
  removedNames: string[];
  /** 是否发生裁剪（`filtered.length !== tools.length`，与原实现同口径） */
  trimmed: boolean;
}

/**
 * 把"本会话已发现"的工具按名补回（2026-11-07，方案 §6.4 续）。
 *
 * 与 `applyToolVisibilityOverrides` 的 `on` 同向：**按名从裁剪前的全量补回**，不受任务类别 /
 * 披露面白名单限制 —— `tool_search` 本身就是"显式检索"这一意图的落点。
 *
 * ⚠️ 归档工具无需在此再判：`tool_search` 的检索面已排除 `ARCHIVED_MISC_TOOLS`
 * （用户 `on` 覆写者除外）⇒ 进来的名字天然不含归档项。
 */
function appendDiscoveredTools<T extends { function?: { name?: string } }>(
  selected: T[],
  allTools: T[],
  discoveredNames: readonly string[]
): T[] {
  if (discoveredNames.length === 0) return selected;
  const present = new Set(selected.map((t) => t.function?.name ?? ''));
  const wanted = new Set(discoveredNames);
  const extra = allTools.filter((t) => {
    const name = t.function?.name ?? '';
    return wanted.has(name) && !present.has(name);
  });
  return extra.length === 0 ? selected : [...selected, ...extra];
}

/**
 * 选定本轮任务类型并裁剪工具集。
 *
 * 判定优先级（与拆分前**逐字等价**）：
 * 1. 调用方显式 `metadata.taskType`（字符串且非空）；
 * 2. 本地 LLM 端点（`isLocalLlmEndpoint(baseUrl)`）⇒ `'local'` 只读轻量集；
 * 3. **K4**：`!taskType && projectId && isExecutionTaskIntent(lastUserText)` ⇒ `'coding'`。
 *    动因（2026-09-06）：当时 default/chat 集**无 shell** ⇒ bash/powershell 对模型不可见 ⇒
 *    PDL/PDCA/执行类任务（如"写单测并跑 bun test"）无法执行命令即失败（复测实证：57→25，
 *    removedNames 含 bash）。
 *    ⚠️ 2026-10-11（真机事故后）：`shell` 已补入 default/chat（见 `toolCategories.ts` 注释）⇒
 *    shell **不再依赖本提升**；本提升的净效果现为「换成 coding 集」——增补 task / code，
 *    同时**不再含** interaction / session / doc / channel / calendar / mail。
 *    仅【projectId 会话 + 最后一条用户消息命中执行意图】触发；**命令执行仍走审批放行**
 *    （BashTool/ApprovedCommandRegistry），安全底线不变。
 * 4. **D7/L2**：带图消息追加 `'image'` 额外类别 —— 否则 default/chat 集不含 image 类别，
 *    裁剪后模型函数列表无 image_analysis ⇒ 识图链路不可用（会话实录实证）。
 *    P1-1（2026-11-28）：**不带图但要求造图**（`hasImageArtifactIntent`）同样追加 ⇒
 *    `image_svg_generate` 等生图工具可见，不再迫使模型用 bash 自寻渲染器。
 * 5. **TG-4 / T1-13**（2026-10-13）：会话 profile 能力标签（`session.metadata.toolProfile`）经
 *    `resolveToolProfileCategories` 映射为**追加类别**（如 `media` ⇒ `image`/`video`/`media`）——
 *    即「会话显式声明能力 ⇒ 动态追加可见工具」；**未声明 ⇒ 无追加 ⇒ 零行为变更**。
 * 6. **T1-13 / `✅-4` R-A**（2026-10-13）：`forcedVisibleTools` 非空时**短路**步骤 1–5，
 *    直接取名字命中**落盘快照**的工具 ⇒ 「重放工具面 = 落盘快照」（可复现性硬约束）。
 *
 * ⚠️ 本函数会调用 `filterToolsByTask`（其内部对"未登记类别工具"有**一次性告警**副作用）——
 * 与拆分前调用同源，行为不变。
 */
export function selectToolsForTurn(
  input: ToolSelectionInput
): ToolSelectionResult {
  const { tools } = input;
  let taskType =
    (typeof input.explicitTaskType === 'string' && input.explicitTaskType
      ? input.explicitTaskType
      : undefined) ??
    (input.baseUrl && isLocalLlmEndpoint(input.baseUrl) ? 'local' : undefined);
  let promotedByExecutionIntent = false;
  if (
    !taskType &&
    input.projectId &&
    isExecutionTaskIntent(input.lastUserText)
  ) {
    taskType = 'coding';
    promotedByExecutionIntent = true;
  }
  // TG-4 / T1-13（2026-10-13）：会话 profile 声明的能力**追加**可见类别（与 D7/L2 的 image 追加同口径）；
  // 未声明 ⇒ `[]` ⇒ 与拆分前逐字等价（零行为变更）。
  // P1-1（2026-11-28，真机 session_mwz477wj251057474e）：**造图意图**也追加 `image` 类别 ——
  // 原判据只看"本轮带没带图"，用户让"画一张 SVG"时 `hasImages=false` ⇒ 生图/图像工具全被裁，
  // 模型只能 tool_search + bash 自己找渲染器（38 次调用、15 次失败、circuit_breaker）。
  const imageIntentPromoted =
    !input.hasImages && hasImageArtifactIntent(input.lastUserText);
  const extraCategories: ToolCategory[] = [
    ...(input.hasImages || imageIntentPromoted ? ['image' as const] : []),
    ...resolveToolProfileCategories(input.profile),
  ];
  // P2（2026-10-16）：用户覆写层 —— **切在 `filterToolsByTask` 之后**（§3.3），故既有裁剪
  // 语义与其测试零改动；`on` 从 `tools`（**裁剪前全量**）补回 ⇒ 可放开类别白名单之外的工具。
  // ⚠️ 重放路径（`forcedVisibleTools`）**不叠加**覆写：重放工具面须恒等于落盘快照
  //（方案 R6 / `✅-4`；否则运行期改设置会让历史重放分叉）。
  const surface = input.surface ?? 'standard';
  /** 覆写（`on` 补回 / `off` 移除）→ 追加已发现工具（顺序与既有链路一致） */
  const applyOverridesAndDiscovered = (
    kept: ToolDefinition[]
  ): ToolDefinition[] =>
    appendDiscoveredTools(
      applyToolVisibilityOverrides(kept, tools, input.overrides ?? {}),
      tools,
      input.discoveredToolNames ?? []
    );

  let filteredTools: ToolDefinition[];
  if (input.forcedVisibleTools !== undefined) {
    // 重放分支：工具面恒等于落盘快照（`✅-4` R6）—— profile / 覆写 / 发现一律不叠加。
    filteredTools = tools.filter((t) =>
      input.forcedVisibleTools?.includes(t.function?.name ?? '')
    );
  } else if (surface === 'minimal') {
    // C2：恒定核心面（跳过任务裁剪与恒集 ⇒ 可预测、可门禁）。
    // 覆写层仍生效：用户 `on` 可把任意已注册工具拉进核心面（显式意图优先），`off` 可移除。
    const coreNames = new Set(getCoreToolNames());
    filteredTools = applyOverridesAndDiscovered(
      tools.filter((t) => coreNames.has(t.function?.name ?? ''))
    );
  } else if (surface === 'lean') {
    // P1-2（#1820）：前沿精简面 —— 常驻核心 + 任务/记忆/技能扩展；长尾域名不常驻。
    // 但仍保留显式能力类别（带图/生图/profile）与评测领域门，避免误伤既有能力。
    filteredTools = applyOverridesAndDiscovered(
      tools.filter((t) =>
        isLeanSurfaceIncluded(t.function?.name ?? '', extraCategories)
      )
    );
  } else {
    filteredTools = applyOverridesAndDiscovered(
      filterToolsByTask(tools, taskType, extraCategories, {
        // `full`：只放开默认披露收窄；任务类别与严格预算照旧（治理方案 §14.1）
        skipDefaultDisclosure: surface === 'full',
      })
    );
  }
  // T25-07 可见面收敛（2026-11-10）：执行层会拒绝渠道会话的副作用工具 ⇒ 可见面同口径收敛，
  // 避免模型反复尝试被拒工具（连续失败 ⇒ 断路器 ⇒ 整轮判失败）。判据复用 `tools/toolEffects.ts`
  // 的**唯一事实源**，与 `ToolExecutionService` 逐条一致；不受 `tool_search` 补回影响（后置过滤）。
  const restrictSideEffects =
    input.untrustedOrigin === true || input.sideChat === true;
  const visibleTools = restrictSideEffects
    ? filteredTools.filter(
        (t) => !isBlockedForUntrustedOrigin(t.function?.name ?? '')
      )
    : filteredTools;
  const removedNames = tools
    .filter((t) => !visibleTools.includes(t))
    .map((t) => t.function?.name ?? '');
  return {
    taskType,
    promotedByExecutionIntent,
    imageIntentPromoted,
    tools: visibleTools,
    removedNames,
    trimmed: visibleTools.length !== tools.length,
  };
}
