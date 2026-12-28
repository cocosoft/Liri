// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * toolVisibilityReport — 工具**可见性报表**（P1「可解释性」，2026-10-16）
 *
 * 立项：`dev_docs/20261016/工具可见性治理方案-20261016.md` §3.2/§3.4（用户已裁定 Q1–Q4）。
 *
 * ## 为什么需要它
 * 内置工具存在**四道门**（注册 / 可见 / 延迟 / 检索），任一道不通过都会"静默消失"，而
 * **用户侧没有任何通路知道"为什么没了"**：`GET /v1/tools` 返回的是**注册表全量**，而模型
 * 真实看到的面是每轮按 `taskType + hasImages + toolProfile` **动态裁剪**出来的、**从不外露**
 * （取证：`chat/orchestrator/streamMessageToolSelection.ts:96-121`）。
 *
 * ## 本模块的口径（**全部派生，不新增手写清单**；CS01）
 * - 名字域 = `TOOL_NAME_CONSTANTS`（**89**，D11-B 唯一来源）
 * - 注册面 = 生成物 `TOOL_NAMES`（**77**，口径「**全量 ∧ 可实例化**」）⇒ 差集 **12** 个 = `conditional`
 * - 类别 = `getToolCategory()`；任务白名单 = `getTaskToolCategories()`；恒保留 = `getMandatoryTools()`（随变体收敛）；
 *   有意归档 = `ARCHIVED_MISC_TOOLS`
 * - 判定口径与 `filterToolsByTask()` **逐条一致**（本模块只**解释**它，绝不改变它；
 *   `app/tests/tools/toolVisibilityReport.test.ts` 用"与 `filterToolsByTask` 全量交叉断言"钉死）
 *
 * ## 12 个 `conditional` 的处置（I-3 三分类，2026-10-18）
 * **删除 0 / 接线 0（本轮无可接线者）/ 保持条件化 12** —— 逐项理由与"再评估触发条件"见
 * `dev_docs/20261016/工具可见性治理-P4a-影子工具评估.md` §2.3；集合本身由
 * `app/tests/tools/toolNameLists.test.ts`（`KNOWN_CONDITIONAL_TOOL_NAMES`）钉死 ⇒ 新增未知差额即红。
 *
 * ## 两条边界（如实标注，勿扩写）
 * - **P1 不报 flag 门控**：生成物口径是「全量 ∧ 可实例化」，被 `cond(coreFeature(...))` 关掉的
 *   工具在**生成期取不到名字**，无法可靠反推 flag 名 ⇒ 归入 `conditional`（文案不含具体 flag）。
 *   `flag-gated-off` 原因随 P2 的 policy 表补上（方案 §3.4「P1/P2 边界」）。
 * - **本模块只读**：不参与注册、裁剪、执行 ⇒ **零行为变更**（方案 P1 约束）。
 */

import {
  ARCHIVED_MISC_TOOLS,
  CAPABILITY_PACKS,
  PACK_GATED_TASK_TYPES,
  filterToolsByTask,
  getCapabilityPackOf,
  getTaskToolCategories,
  getToolCategory,
  isLeanSurfaceIncluded,
  isMandatoryTool,
  isOutsideDefaultDisclosure,
  isToolInDisabledCapabilityPack,
} from './toolCategories';
import type {
  CapabilityPack,
  ToolCategory,
  ToolPackProfile,
} from './toolCategories';
import { getCoreToolNames } from './toolSurfaceProfile';
import type { ToolSurfaceProfile } from './toolSurfaceProfile';
import { getRuntimeToolMeta, listRuntimeToolNames } from './runtimeToolMeta';
// 2026-11-21：功能开关（browser / computer_use）关闭时报表必须给 `feature-gate-off`
import { isToolEnabledByGate } from '@openliri/tool-runtime';
import {
  LEGACY_ALIAS_TOOL_NAMES,
  TOOL_NAME_CONSTANTS,
} from './toolNameConstants';
import type { ToolVisibilityOverrides } from './toolVisibilityOverrides';
import { deriveFromLegacyEffects } from '@openliri/tool-base';
import { resolveToolEffect } from './toolEffects';
import { TOOL_NAMES } from '@openliri/infra/constants/toolNames.generated';
// 2026-12-02（风险复核）：显式风险声明快照（由 gen:tool-governance 生成）——
// 报表 risk 必须与权限层 `deriveToolRiskClass()` 同源，不能只按 TOOL_EFFECTS 派生。
import {
  TOOL_RISK_CLASSES,
  TOOL_RISK_PER_ACTION,
} from './toolRiskClass.generated';
import type {
  ToolRiskClass,
  ToolRiskLevel,
} from '@openliri/infra/utils/toolContract/Tool';
import type {
  SharedToolVisibilityReason,
  SharedShadowToolDisposition,
  SharedShadowToolReason,
} from '@shared/types';
import { getShadowToolDisposition } from './shadowToolDispositions';

/**
 * 可见/不可见的**结构化原因**。
 *
 * ⚠️ 枚举的**单一事实源在 `shared/types/tool-visibility.ts`**（双端共享，2026-10-16）：前端设置页
 * 必须对它做**穷尽渲染映射** ⇒ 若两侧各写一份联合，新增取值会在前端静默漏渲染。
 * 各取值语义见 shared 侧注释（P1 产出前 5 种，P2 追加 `user-off` / `user-on-bypass`）。
 */
export type ToolVisibilityReason = SharedToolVisibilityReason;

export interface ToolVisibilityReport {
  name: string;
  category: ToolCategory;
  /** 注册面静态实况（P1 只区分「在不在生成物里」） */
  registration: 'registered' | 'conditional';
  /**
   * 当前任务白名单下的可见性（**未叠加任何用户覆写**；覆写结果见 `effective`）。
   *
   * ⚠️ `conditional`（未进生成物）**恒为 false** —— 它根本不在注册表里，任何白名单都不可能让它出现；
   * 这是正确语义，不是"漏判"（I-4 ③）。
   */
  visibleByDefault: boolean;
  /** **覆写后**的最终判定（P1 无覆写 ⇒ 恒等于 `visibleByDefault`；P2 起可被改变） */
  effective: 'visible' | 'hidden';
  /**
   * 结构化原因：`effective === 'hidden'` ⇒ **必非空**；`visible` ⇒ 或为空（常规命中白名单）
   * 或含 `mandatory` / `user-on-bypass`（"可见但非默认"的两种情形，UI 可据此标注）。
   */
  reasons: ToolVisibilityReason[];
  /**
   * 风险级别（D5 能力契约，`utils/toolContract/Tool.ts:85`）—— 供设置页做**二次确认**分级。
   *
   * **派生口径（零新表）**：`TOOL_EFFECTS[name]`（`toolEffects.ts`，唯一事实源，`Record<ToolName,…>`
   * 受 typecheck 强制）经 `deriveFromLegacyEffects()`（`toolCapability.ts`，既有 D5 纯函数）派生：
   * `local`⇒`medium`、`external`⇒`high`、`none`⇒`low`。
   *
   * PR-4（2026-10-23）：**无 `TOOL_EFFECTS` 条目**（即 11 个未接线的 `conditional`）
   * ⇒ 判 **`unknown`（未评估）**，不再兜底 `high`。
   * 原口径"无法证明只读即视为对外写"会把 `agents_list`/`nodes` 等只读工具标成红色
   * "高风险"（实测 7/11 假阳性），与运行时"未声明风险"（PR-0 的 `UNDECLARED`）也不一致。
   */
  risk: ToolRiskLevel | 'unknown';
  /**
   * 2026-12-02：该工具按操作分档（`riskClassFor`）。
   * true ⇒ 设置页显示「按操作」，避免把 `browser` / `computer_use` 的读动作误标为整工具高风险。
   */
  riskPerAction?: boolean;
  /**
   * 2026-12-02：该名字**当前进程是否真的注册在 ToolRegistry**。
   *
   * 报表的 `registration` 是"生成物口径（在不在 `TOOL_NAMES`）"，不等于"本进程已加载"
   * （flag 门控 / Provider 未启用时生成物有名字但运行期不注册）。缺省 = 调用方未提供
   * 运行期集合（不在本进程断言），设置页据此显示"当前未加载"而不是谎报"可见可调用"。
   */
  runtimeLoaded?: boolean;
  /**
   * PR-4：`conditional` 工具的**未接线原因**（来自 `shadowToolDispositions` 登记表）。
   * 非 `conditional` 条目缺省。
   */
  conditionalReason?: SharedShadowToolReason;
  /** PR-4：`conditional` 工具的**处置方向**（`retire` / `rewrite` / `awaiting-provider`） */
  disposition?: SharedShadowToolDisposition;
  /**
   * 工具描述（C-3b T3，2026-10-18）：由调用方从 `Tool.getInfo().description` 注入
   * （与模型侧 `getToolSchemas()` 同一描述源）；`conditional` 未注册 ⇒ 缺省。
   * 本模块保持**纯函数**（不反向依赖 registry）。
   */
  description?: string;
  /**
   * 所属**能力包**（P2，2026-11-21；`CAPABILITY_PACKS` 的 id 或插件工具的 pack 名）。
   *
   * 不在任何包内（常驻 / 未归档项）⇒ 缺省。单一事实源：`getCapabilityPackOf()` /
   * 运行期 `RuntimeToolMeta.pack`，本模块不另建映射。
   */
  pack?: string;
  /**
   * 该包在哪些**工具面档位**下默认启用（`CAPABILITY_PACKS[pack].defaultIn`）。
   *
   * 无包 ⇒ `[]`（UI 据此不渲染档位徽标）；插件工具（运行期登记）⇒ `['standard','full']`
   * （装好的插件在默认档就可见，`minimal` 下需 `on` 或 `tool_search` 拉入）。
   */
  inProfiles: ToolPackProfile[];
}

/** 运行期 `riskClass` → 报表展示档位（`ToolRiskClass` 共六值；`discuss` 视为只读讨论） */
const RISK_LEVEL_OF_CLASS: Readonly<
  Record<ToolRiskClass, ToolRiskLevel | 'unknown'>
> = {
  read: 'low',
  discuss: 'low',
  write: 'medium',
  shell: 'high',
  external: 'high',
  undeclared: 'unknown',
};

/** 由既有声明派生风险级别（**纯函数**；输入为 `TOOL_EFFECTS`，无实例化） */
function deriveRiskOf(name: string): ToolRiskLevel | 'unknown' {
  // C3（2026-11-21）：运行期工具（插件 / 模块）无 `TOOL_EFFECTS` 条目 ⇒ 用其声明的
  // `riskClass` 映射展示档位；未声明 ⇒ `unknown`（未评估，不谎报高风险）
  const declared = getRuntimeToolMeta(name)?.riskClass;
  if (declared) return RISK_LEVEL_OF_CLASS[declared];
  // 2026-12-02（风险复核）：内建工具的**显式声明**优先于 effects 派生。
  // 反例：`ask_user_question` 显式 `riskClass='discuss'` 且 `isReadOnly()===true`，
  // 但 `TOOL_EFFECTS` 为 external（禁止盲重试，语义正确）⇒ 旧口径误标高风险。
  const explicit = TOOL_RISK_CLASSES[name];
  if (explicit) return RISK_LEVEL_OF_CLASS[explicit];
  const effect = resolveToolEffect(name);
  // PR-4：未声明效果（= 未接线的 conditional）⇒ 未评估，不再兜底 high
  if (!effect) return 'unknown';
  return deriveFromLegacyEffects({
    effect,
    // ⚠️ 该入参只在 `effect` **未声明**时被使用（见 toolCapability.ts 注释）⇒ 此处按保守口径取
    // "已声明为只读"（`sideEffect === 'none'`），未声明一律 `false`（⇒ 保守 high）。
    isReadOnly: effect.sideEffect === 'none',
  }).risk;
}

export interface ResolveToolVisibilityOptions {
  /** 任务类型（缺省 `'default'`，与 `filterToolsByTask` 同口径） */
  taskType?: string;
  /** 额外追加的类别（带图消息追加 `image` / 会话 `toolProfile` 映射），与调用方同口径 */
  extraCategories?: readonly ToolCategory[];
  /**
   * P2：用户可见性覆写（**须为 `normalizeToolVisibilityOverrides` 的产物**）。
   * 缺省 / 空表 ⇒ `effective` 恒等于 `visibleByDefault`（P1 语义不变）。
   */
  overrides?: ToolVisibilityOverrides;
  /**
   * C2（2026-11-21）：运行时工具面档位（`settings.toolSurface`）。缺省 `standard` ⇒ 与改动前一致。
   * - `minimal` ⇒ 可见性一律按 **L0 核心集**判定（不看任务白名单），其余给 `not-in-minimal-surface`；
   * - `lean`（#1820）⇒ 按常驻核心 + 任务/记忆/技能扩展判定（保留显式能力类别与评测领域门），
   *   其余给 `not-in-lean-surface`；
   * - `full` ⇒ 判定时忽略默认披露白名单（任务类别仍生效）。
   */
  surface?: ToolSurfaceProfile;
  /**
   * 2026-12-02：当前进程**已注册**的工具名集合（由调用方从 ToolRegistry 取）。
   * 缺省 ⇒ 报表不输出 `runtimeLoaded`（纯函数保持无 registry 依赖）。
   */
  runtimeLoaded?: ReadonlySet<string>;
}

/** P1：alias-only 旧名集合（报表排除它们；见 `resolveToolVisibilityReport` 注释） */
const LEGACY_ALIAS_TOOL_NAME_SET: ReadonlySet<string> = new Set(
  LEGACY_ALIAS_TOOL_NAMES
);

interface BaselineVisibilityContext {
  name: string;
  category: ToolCategory;
  surface: ToolSurfaceProfile;
  taskType: string | undefined;
  extraCategories: readonly ToolCategory[];
  allowed: ReadonlySet<ToolCategory>;
  coreNames: ReadonlySet<string> | undefined;
  keptNames: ReadonlySet<string> | undefined;
  packageGating: boolean;
  conditional: boolean;
  gatedOff: boolean;
}

/**
 * 解释工具在**未叠加用户覆写**时的基线可见性与原因（#541）。
 *
 * 判定结果与完整候选集上的 `filterToolsByTask` 同源：`keptNames` 由该函数一次算出；
 * 本函数只负责把「为什么没被保留」映射成结构化原因（不再各写一套过滤逻辑）。
 */
function explainBaselineVisibility(ctx: BaselineVisibilityContext): {
  visible: boolean;
  reasons: ToolVisibilityReason[];
} {
  const {
    name,
    category,
    surface,
    taskType,
    extraCategories,
    allowed,
    coreNames,
    keptNames,
    packageGating,
    conditional,
    gatedOff,
  } = ctx;
  const reasons: ToolVisibilityReason[] = [];
  let visible: boolean;
  if (surface === 'lean') {
    // P1-2（#1820）：lean 档与 `selectToolsForTurn` 同源（常驻 ∪ 显式能力类别 ∪ 评测领域门）
    const included = isLeanSurfaceIncluded(name, extraCategories);
    if (isMandatoryTool(name)) {
      reasons.push('mandatory');
      if (!included) reasons.push('not-in-lean-surface');
    } else if (ARCHIVED_MISC_TOOLS.has(name)) {
      reasons.push('archived');
    } else if (!included) {
      reasons.push('not-in-lean-surface');
    }
    visible = included;
  } else if (coreNames) {
    // C2 `minimal`：不看任务白名单，只看 L0 核心集
    if (isMandatoryTool(name)) {
      reasons.push('mandatory');
      // `minimal` 下恒集**不在**核心面（如 AGENT 开启时的 `agent`）⇒ 另给可见性原因
      if (!coreNames.has(name)) reasons.push('not-in-minimal-surface');
    } else if (ARCHIVED_MISC_TOOLS.has(name)) {
      reasons.push('archived');
    } else if (!coreNames.has(name)) {
      reasons.push('not-in-minimal-surface');
    }
    visible = coreNames.has(name);
  } else {
    if (isMandatoryTool(name)) {
      // 恒保留：即使类别不在白名单（如 todo_write 属 'task'）也仍可见
      reasons.push('mandatory');
    } else if (ARCHIVED_MISC_TOOLS.has(name)) {
      reasons.push('archived');
    } else if (category === 'misc') {
      reasons.push('unregistered-category');
    } else if (!allowed.has(category)) {
      reasons.push('not-in-task-whitelist');
    } else if (
      surface === 'standard' &&
      isOutsideDefaultDisclosure(name, taskType, extraCategories)
    ) {
      // AC-16（P4，2026-10-28）：类别命中却被**默认披露面白名单**收窄 ⇒ 如实给出原因
      // （否则该工具 hidden 但 reasons 为空，违反"hidden 必带原因"的界面契约）
      reasons.push('not-in-default-disclosure');
    } else if (
      packageGating &&
      !extraCategories.includes(category) &&
      isToolInDisabledCapabilityPack(name)
    ) {
      // #541：能力包总开关关闭（仍注册可调用，可经 tool_search 检索）
      reasons.push('capability-pack-off');
    } else if (
      !conditional &&
      !gatedOff &&
      keptNames !== undefined &&
      !keptNames.has(name)
    ) {
      // #541：通过前面各道门但被严格披露预算截断（仍注册可调用，可经 tool_search 检索）
      reasons.push('not-in-disclosure-budget');
    }
    visible =
      !conditional &&
      !gatedOff &&
      keptNames !== undefined &&
      keptNames.has(name);
  }
  // 2026-11-21：功能开关关闭 ⇒ 一律不可见（能力级总闸；用户 `on` 覆写也不得绕过）
  if (gatedOff) {
    visible = false;
    reasons.push('feature-gate-off');
  }
  // 未进生成物 ⇒ 无论类别是否命中白名单，**都不会出现在工具清单里**
  if (conditional) {
    visible = false;
    reasons.push('conditional');
  }
  return { visible, reasons };
}

/**
 * 产出**全量**工具（名字域 = 常量表去除 alias-only 旧名）的可见性报表；按名字升序（稳定、可 diff）。
 *
 * @param options.taskType 缺省 `'default'`（`getTaskToolCategories` 的兜底键）
 */
export function resolveToolVisibilityReport(
  options: ResolveToolVisibilityOptions = {}
): ToolVisibilityReport[] {
  const allowed = new Set<ToolCategory>(
    getTaskToolCategories(options.taskType ?? 'default')
  );
  for (const c of options.extraCategories ?? []) allowed.add(c);
  const registered = new Set<string>(TOOL_NAMES);
  const extraCategories = options.extraCategories ?? [];
  const surface: ToolSurfaceProfile = options.surface ?? 'standard';
  // `minimal`：可见性只看 L0 核心集（与 `selectToolsForTurn` 同源，避免第二套口径）
  const coreNames =
    surface === 'minimal' ? new Set(getCoreToolNames()) : undefined;

  // C3（2026-11-21）：名字域 = 编译期常量表 ∪ **运行期登记**（插件 / 模块工具）。
  // 不并进来 ⇒ 装好的插件在设置页完全不出现（"注册了但报表看不见"，与 N-44 同族）。
  const nameDomain = [
    ...new Set<string>([
      ...Object.values(TOOL_NAME_CONSTANTS),
      ...listRuntimeToolNames(),
    ]),
  ].filter((name) => !LEGACY_ALIAS_TOOL_NAME_SET.has(name));

  const computeKept = (names: readonly string[]): ReadonlySet<string> =>
    new Set(
      filterToolsByTask(
        names.map((name) => ({ name })),
        options.taskType,
        [...extraCategories],
        { skipDefaultDisclosure: surface === 'full' }
      ).map((t) => t.name ?? '')
    );

  // #541：`standard` / `full` 档的基线可见性必须与**完整候选集**走同一次 `filterToolsByTask`
  // （含严格披露预算截断）。逐工具单独调用时 `kept.length <= budget` 恒成立 ⇒ 预算永不生效，
  // 会把被截断的工具谎报为可见。
  const staticCandidateNames = nameDomain.filter(
    (name) =>
      (registered.has(name) || getRuntimeToolMeta(name) !== undefined) &&
      isToolEnabledByGate(name)
  );
  const staticKeptNames: ReadonlySet<string> | undefined = coreNames
    ? undefined
    : computeKept(staticCandidateNames);
  // #817：提供 runtimeLoaded 时，严格预算按**实际已加载工具**计算（未加载静态工具不占名额，
  // 动态 MCP 等已加载工具也正确参与）；未加载条目仍回退静态 kept 口径。
  const keptNames: ReadonlySet<string> | undefined = coreNames
    ? undefined
    : options.runtimeLoaded
      ? computeKept(
          [...options.runtimeLoaded].filter((name) => name.length > 0)
        )
      : staticKeptNames;
  const packageGating =
    options.taskType === undefined ||
    PACK_GATED_TASK_TYPES.has(options.taskType);

  return nameDomain
    .map<ToolVisibilityReport>((name) => {
      const category = getToolCategory(name);
      const runtimeMeta = getRuntimeToolMeta(name);
      // C3：运行期登记的工具**不是** conditional（它们真实存在于注册表，只是不在生成物里）
      const conditional = !registered.has(name) && runtimeMeta === undefined;
      // P2（2026-11-21）：所属能力包与档位归属（报表供设置页分组/徽标，不参与判定）
      const pack = runtimeMeta?.pack ?? getCapabilityPackOf(name);
      const inProfiles: ToolPackProfile[] = runtimeMeta
        ? ['standard', 'full']
        : pack
          ? [...CAPABILITY_PACKS[pack as CapabilityPack].defaultIn]
          : [];
      // I-4（2026-10-18）：可见性**单一判定内核** = `filterToolsByTask`（真实裁剪同源）；
      // 解释由 `explainBaselineVisibility` 统一给出，不再各写一套判定（防两套口径漂移）。
      const gatedOff = !isToolEnabledByGate(name);
      const entryKeptNames =
        coreNames !== undefined
          ? undefined
          : options.runtimeLoaded && !options.runtimeLoaded.has(name)
            ? staticKeptNames
            : keptNames;
      const { visible, reasons } = explainBaselineVisibility({
        name,
        category,
        surface,
        taskType: options.taskType,
        extraCategories,
        allowed,
        coreNames,
        keptNames: entryKeptNames,
        packageGating,
        conditional,
        gatedOff,
      });

      // P2：叠加用户覆写（**只影响 `effective` 与原因，不改 `visibleByDefault`**）。
      // ⚠️ `on` 对 `conditional`（未进生成物 ⇒ 根本不在注册表）**无能为力** —— 覆写层只能
      // 改变"可见性判定"，无法凭空实例化工具 ⇒ 如实保持 hidden（不给假承诺）。
      let effective = visible;
      const override = options.overrides?.[name];
      if (override === 'off') {
        effective = false;
        reasons.push('user-off');
      } else if (override === 'on' && !conditional && !gatedOff) {
        effective = true;
        if (!visible) reasons.push('user-on-bypass');
      }

      // PR-4：影子工具带出"未接线原因 + 处置方向"（来自登记表；未登记则留空由门禁报错）
      const shadow = conditional ? getShadowToolDisposition(name) : undefined;

      return {
        name,
        category,
        registration: conditional ? 'conditional' : 'registered',
        visibleByDefault: visible,
        effective: effective ? 'visible' : 'hidden',
        reasons,
        risk: deriveRiskOf(name),
        // 2026-12-02：内建按操作工具（生成物）+ 运行期登记声明（如 workflow:run-template）
        ...(TOOL_RISK_PER_ACTION.has(name) ||
        runtimeMeta?.riskPerAction === true
          ? { riskPerAction: true }
          : {}),
        // P2：包与档位归属（`pack` 缺省 = 不在任何包）
        ...(pack ? { pack } : {}),
        // 2026-12-02：本进程是否真的注册（与生成物口径分离，供设置页标注"当前未加载"）
        ...(options.runtimeLoaded
          ? { runtimeLoaded: options.runtimeLoaded.has(name) }
          : {}),
        inProfiles,
        ...(shadow
          ? {
              conditionalReason: shadow.reason,
              disposition: shadow.disposition,
            }
          : {}),
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * 为报表**附加工具描述**（C-3b T3，2026-10-18；纯函数）。
 *
 * 描述来源由调用方提供（`Tool.getInfo().description` ⇒ 与模型侧 `getToolSchemas()` 同源），
 * 本函数只做按名合并：缺失项保持原样、空表直接返回原引用（零拷贝）。
 */
export function attachToolDescriptions(
  report: ToolVisibilityReport[],
  descriptions: ReadonlyMap<string, string>
): ToolVisibilityReport[] {
  if (descriptions.size === 0) return report;
  return report.map((entry) => {
    const description = descriptions.get(entry.name);
    return description ? { ...entry, description } : entry;
  });
}

/**
 * 把任意字符串**校验**为合法 `ToolCategory`（HTTP 入参用：只放行真实存在的类别，
 * 避免"任意字符串被塞进白名单 ⇒ 报表谎报可见"）。
 *
 * C3（2026-11-21）：实现已迁至 `toolCategories.ts`（插件声明校验共用同一判据）；
 * 此处保留转发，既有 `@modules/tools` 消费者与测试零改动。
 */
export { isKnownToolCategory } from './toolCategories';
