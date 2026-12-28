/**
 * 工具可见性契约（P1/P2/P3 工具治理，2026-10-16）
 *
 * **双端单一事实源**（对齐本文件所在目录的管理规则 §1「作为 API 契约的单一事实来源」）：
 * 后端派生可见性（`app/src/tools/toolVisibilityReport.ts`）与前端设置页
 * （`client/src/components/settings/ToolsPanel.tsx`）必须使用**同一份**枚举，
 * 否则任一侧新增取值 ⇒ 另一侧静默漏渲染（与 `status-types` 同源的漂移风险）。
 *
 * 消费方：
 * - 后端：`GET /v1/tools/visibility` 的响应体（`ToolVisibilityReport` 结构兼容本类型）；
 * - 前端：`toolService.visibility()` 的返回类型 + 原因徽标/风险二次确认的**穷尽映射**。
 */

/**
 * 工具可见性的**结构化原因**（穷尽枚举；由后端判定，前端只负责渲染文案）。
 *
 * ⚠️ 新增取值 ⇒ 前端 `TOOL_VISIBILITY_REASON_KEYS`（`Record<…, string>`）会 **typecheck 失败**
 * ⇒ 强制补 zh/en 文案（这是本枚举放在 shared 的目的）。
 */
export type SharedToolVisibilityReason =
  /** 恒保留（`MANDATORY_TOOLS`：`todo_write` / `agent`）⇒ 可见且不可 off */
  | "mandatory"
  /** 有意归档（`ARCHIVED_MISC_TOOLS`）⇒ 默认不可见（用户显式 `on` 可放开） */
  | "archived"
  /** 未登记类别（落 `misc`）⇒ 任何任务下都被裁 */
  | "unregistered-category"
  /** 类别已登记，但当前任务的类别白名单不含它 */
  | "not-in-task-whitelist"
  /**
   * 类别命中，但被**默认披露面白名单**（AC-16：默认只下发 12 个）收窄 ⇒ 仍可经 `tool_search`
   * 检索到并直接调用（2026-10-28，P4）。
   */
  | "not-in-default-disclosure"
  /**
   * 工具面档位为 **minimal**，而该工具不在 L0 核心集内（2026-11-21，C2）。
   * 仍注册可调用，可经 `tool_search select:` 拉入下一轮；用户 `on` 覆写同样可放开。
   */
  | "not-in-minimal-surface"
  /**
   * 工具面档位为 **lean**，而该工具不在常驻核心/任务/记忆/技能名单内（2026-12-28，P1-2）。
   * 长尾工具（office / media / knowledge_ 系 / team_ 系 / channel 等）可经 `tool_search` 发现后调用，
   * 用户 `on` 覆写同样可放开。
   */
  | "not-in-lean-surface"
  /**
   * 所属**能力包**关闭（`CAPABILITY_PACKS` 的 `FEATURE_TOOL_PACK_*` 总开关关闭）
   * ⇒ 本轮不下发；工具仍注册可调用，可经 `tool_search` 检索后按名 / select 调用。
   */
  | "capability-pack-off"
  /**
   * 超出**严格披露预算**（`coding` / `agent` 面，按优先级截断）⇒ 本轮不下发；
   * 工具仍注册可调用，可经 `tool_search` 检索后按名 / select 调用。
   */
  | "not-in-disclosure-budget"
  /** ∉ 生效工具面（未接线 / 工厂内 flag 门控关闭）⇒ 覆写也无效 */
  | "conditional"
  /**
   * 被**用户可配功能开关**关闭（`browser` / `computer_use`，2026-11-21）。
   * 与 `conditional` 的区别：工具已接线、代码可用，只是用户没开开关 ⇒ 开关打开后下一轮即可见。
   * 用户 `on` 覆写**不能**绕过（开关是能力级总闸）。
   */
  | "feature-gate-off"
  /** 用户显式 `off` */
  | "user-off"
  /** 用户显式 `on`，覆盖了默认判定 ⇒ 可见 */
  | "user-on-bypass";

/**
 * 工具**风险分级**（与后端 D5 能力契约同域；后端 `ToolRiskLevel` 即本类型的别名 ⇒ 无第二份枚举）。
 *
 * - `low`：无副作用（读/查/取）；
 * - `medium`：仅改本地状态（文件/DB/内存）；
 * - `high`：对外部系统/其他参与者可见影响，或执行任意代码/命令。
 */
export type SharedToolRiskLevel = "low" | "medium" | "high";

/**
 * 可见性报表里的风险取值（PR-4，2026-10-23）：在既有三档上增加 **`unknown`（未评估）**。
 *
 * 由来：`conditional`（未进生效工具面）的工具在 `TOOL_EFFECTS` 里**结构上没有条目**
 * ⇒ 原派生逻辑把它们一律兜底为 `high`（"无法证明只读即视为对外写"）⇒ 设置页显示
 * "高风险"属**假阳性**（实测 11 个里 7 个其实是只读/本地写）。
 *
 * 语义：`unknown` = **未评估**（灰标），不参与"高风险二次确认"；只有真正声明为
 * external / destructive 的工具才仍是 `high`。
 */
export type SharedToolVisibilityRisk = SharedToolRiskLevel | "unknown";

/** 影子工具（`conditional`）的**未接线原因**（PR-4，后端下发，前端只渲染） */
export type SharedShadowToolReason =
  "stub" | "duplicate" | "awaiting-provider" | "needs-rewrite";

/** 影子工具的**处置方向**（PR-4；`lint:shadow-tools` 强制逐项登记） */
export type SharedShadowToolDisposition =
  "retire" | "rewrite" | "awaiting-provider" | "wired";

/**
 * 单个工具的可见性报表条目（`GET /v1/tools/visibility` 的元素）。
 *
 * ⚠️ `category` 为**字符串**：类别枚举属后端内部事实源（`tools/toolCategories.ts`），
 * 前端只做展示，不参与判定 ⇒ 不做第二份联合（避免 R02 双轨）。
 */
export interface SharedToolVisibilityEntry {
  name: string;
  /** 工具类别（如 `file` / `shell` / `image` / `misc`…；未登记类别为 `misc`） */
  category: string;
  /** 是否在**生效工具面**内（`conditional` ⇒ 本构建里未被实例化） */
  registration: "registered" | "conditional";
  /** 仅按任务类别白名单判定的可见性（**不含**用户覆写） */
  visibleByDefault: boolean;
  /** 叠加用户覆写后的最终判定 */
  effective: "visible" | "hidden";
  /** 结构化原因（`effective === "hidden"` ⇒ 必非空） */
  reasons: SharedToolVisibilityReason[];
  /** 风险级别（前端 `high` ⇒ 红色 + 二次确认；`unknown` ⇒ 灰标"未评估"） */
  risk: SharedToolVisibilityRisk;
  /**
   * 2026-12-02：该工具**按操作分档**（`riskClassFor`）。
   * true ⇒ 设置页显示「按操作」而非把整工具标成最坏档；实际审批仍按单次动作风险。
   */
  riskPerAction?: boolean;
  /**
   * 2026-12-02：该工具**当前进程是否真的已注册**（`ToolRegistry` 实况）。
   *
   * 与 `registration`（生成物口径）区分：flag 门控 / Provider 未启用时，生成物里有名字
   * 但运行期不注册。`false` ⇒ 设置页标注「当前未加载」，不谎报为可调用。
   */
  runtimeLoaded?: boolean;
  /**
   * PR-4（2026-10-23）：`conditional` 工具的**未接线原因**（仅该类条目有值）。
   * 由后端处置表下发，前端只渲染文案（不在前端复算判定）。
   */
  conditionalReason?: SharedShadowToolReason;
  /** PR-4：`conditional` 工具的**处置方向**（`lint:shadow-tools` 强制登记） */
  disposition?: SharedShadowToolDisposition;
  /**
   * 工具描述（C-3b T3 展示半边，2026-10-18）：与模型侧**同一份描述源**
   * （`ToolRegistry.getToolSchemas()` → `resolveToolParam`），仅供设置页展示；
   * `conditional`（未进注册表）⇒ 缺省。
   */
  description?: string;
  /**
   * 所属**能力包**（P2，2026-11-21）：`CAPABILITY_PACKS` 的 id，或运行期插件工具的 pack 名。
   *
   * 不在任何包内（常驻 / 未归档）⇒ 缺省。**字符串**而非联合：包表属后端内部事实源，
   * 前端只做展示与分组（与 `category` 同口径，避免 R02 双轨）。
   */
  pack?: string;
  /**
   * 该包默认归属的**工具面档位**（`minimal` / `standard` / `full`）。
   *
   * 无包 ⇒ 缺省 / 空数组；前端只渲染徽标，不据此参与可见性判定。
   */
  inProfiles?: string[];
}
