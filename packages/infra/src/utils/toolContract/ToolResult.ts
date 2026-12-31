/**
 * 工具执行结果类型
 * 参考CC_CODE的ToolResult设计，适应backend现有架构
 */
import type { ToolResult as CoreToolResult } from '@openliri/kernel';

export enum ToolExecutionStatus {
  SUCCESS = 'success',
  FAILURE = 'failure',
  PARTIAL = 'partial',
  /** 需要用户审批才能继续执行 */
  REQUIRES_APPROVAL = 'requires_approval',
}

/**
 * 文件操作结果基类型
 * 所有文件操作工具的 result 接口应包含这两个字段，
 * 以便前端始终能获取标准化后的绝对路径
 */
export interface FileOperationResult {
  /** 用户传入的原始路径 */
  filePath: string;
  /** 标准化后的绝对路径（经 path.resolve() 后的完整路径） */
  canonicalPath: string;
}

/**
 * 工具失败分类的**唯一取值表**（LRO-09 单一事实源；P2-3 起同时用于落盘侧读回校验）。
 *
 * 新增取值只改这一处 ⇒ `ToolFailureKind` 与 `isToolFailureKind()` 自动跟随
 * （禁止在他处复制第二份清单，R02；此前 `session/types/tool.ts` 的局部副本已漂移）。
 */
export const TOOL_FAILURE_KINDS = [
  /** 权限规则 / 审批拒绝（含 Inbox 不可用降级） */
  'permission_denied',
  /** 安全分析器 / PathGuard / 预处理拦截 */
  'safety_blocked',
  /** Windows 写隔离完整性标签（Low）自检拒绝（环境阻塞，可按修复指引恢复） */
  'sandbox_integrity_blocked',
  /** 依赖缺失、能力未就绪（如沙箱 helper 不可用） */
  'env_unavailable',
  /**
   * 会话工作区严格边界越界（B1，2026-10-30，issue #35）。
   *
   * **可恢复**：用户批准后目标可作为新根加入 `metadata.workspaceRoots` ⇒ 重发即通过。
   * 因此**不得**归入 `environment_blocked`（那会在 2 轮内熔断整轮，模型没有改错机会）。
   */
  'workspace_escape',
  /**
   * 会话工作区越界**且已提交「允许访问」审批申请**（2026-10-31，台账 §16）。
   *
   * 与 `workspace_escape` 的区别只有一点：此态下**用户侧有待办**，模型重试不会有不同结果，
   * 唯一出路是等审批落地后自动重试。故熔断分型把它判为**中性**（同 `aborted`：既不计数、
   * 也不清零），避免「等批准」把 `consecutiveInvalidTurns`（3 轮）烧完导致审批落地已无轮次可用。
   */
  'workspace_escape_pending_approval',
  /**
   * 检查/测试类命令**以非零退出码结束**（P1-1，2026-11-06）。
   *
   * 事实：`tsc` / `bun test` / `eslint` / `git diff --exit-code` 的"未通过"就是非零退出，
   * 且输出本身就是模型需要的**有效证据**。旧实现走通用失败 ⇒ 计入 `invalid` ⇒ 真机
   * `session_mw458fpp3ea32a050e` 连续 3 次 tsc 报错即 `circuit_breaker`（模型正在按错误修代码）。
   *
   * 分型：`classifyTurn()` 判为 `progress`（有信息产出，清零失败计数）——是否真的原地打转
   * 由既有的 no_progress（轮签名重复）与 maxTurns 兜底。
   */
  'expected_nonzero_exit',
  /**
   * INV-EC-O2（2026-11-30）：目标路径不存在。
   *
   * 与 `tool_error` 区分：这是**事实性回答**（"确实没有"），不是工具执行失败 ⇒
   * 不置 `isError`（否则按 TE08 模型会停机，而正确动作是换路径重试）。
   * 但必须结构化留痕，供审计/统计区分「模型在猜路径」与「工具故障」。
   */
  'not_found',
  /**
   * P0-2（2026-12-08）：命令**已执行**，但其中部分写入被沙箱（写隔离）拒绝。
   *
   * 与 `safety_blocked` 的区别是"到底跑没跑"：
   * - `safety_blocked`：**执行前**被安全门拒绝（零副作用、无输出）；
   * - `sandbox_write_denied`：**已 spawn 并产出输出**，只是越界写入被拒（如测试跑完后
   *   写临时目录/日志失败）。
   *
   * 为什么必须拆开：真机 `session_mxene16h360a2fef4b` 的 `bun test` 实际跑了 297KB
   * 输出，却因 stderr 含"拒绝访问"被归 `safety_blocked` ⇒ 编排 steering 判"本轮工具
   * 未真正执行，请改道"，把有效测试证据当成环境阻塞丢弃。
   *
   * 分型：`classifyTurn()` 判为 `progress`（输出即证据，不算无效轮次）。
   */
  'sandbox_write_denied',
  /**
   * 阶段 2（2026-12-25）：文件在编辑期间被其他程序/轮次修改（版本复检失败）。
   *
   * 与 `tool_error` 区分：源文件已被外部更新，本次编辑**未覆盖、未半写**；
   * 模型重新读取文件后即可重试（不是工具故障）。
   */
  'file_changed',
  /**
   * Q5（2026-11-30，真机 `session_mx1oo7p87e3cdfc741`）：**外部/用户中止**（abort signal）。
   *
   * 为什么独立成类：中止此前被当成 `tool_error` 回填 ⇒ 熔断分型计 `invalid`、
   * 模型下一轮把"中止"当"命令失败"处理。分型侧与 `status='aborted'` 同口径：**中性**
   *（既不记进展，也不消耗 `consecutiveInvalidTurns` 预算）。
   */
  'aborted',
  /** 工具自身执行失败（可能可恢复） */
  'tool_error',
] as const;

export type ToolFailureKind = (typeof TOOL_FAILURE_KINDS)[number];

/** 供工具实现复用，避免在业务文件里散落状态字面量（state-ratchet） */
export const TOOL_FAILURE_KIND_ABORTED: ToolFailureKind = 'aborted';

/** 工具调用统一指标状态（唯一事实源；消费方引用常量，避免状态字面量散落） */
export const TOOL_INVOCATION_STATUS = {
  SUCCESS: 'success',
  ERROR: 'error',
  ABORTED: 'aborted',
  TIMEOUT: 'timeout',
  PENDING_APPROVAL: 'pending_approval',
} as const;

export type ToolInvocationStatus =
  (typeof TOOL_INVOCATION_STATUS)[keyof typeof TOOL_INVOCATION_STATUS];

/** 工具进度阶段/审计占位（非状态判定；复用常量避免状态字面量棘轮误拦） */
export const TOOL_PROGRESS_STAGE_COMPLETED = 'completed' as const;
export const TOOL_AUDIT_UNKNOWN_SESSION = 'unknown' as const;

/**
 * 类型守卫：`unknown` ⇒ `ToolFailureKind`。
 *
 * 用于**持久层/事件读回**校验（CS04/CS06：不信任落盘字符串）——非法值不写键/按未分类处理。
 */
export function isToolFailureKind(value: unknown): value is ToolFailureKind {
  return (
    typeof value === 'string' &&
    (TOOL_FAILURE_KINDS as readonly string[]).includes(value)
  );
}

/**
 * 2026-11-06（审批根因簇 P0-1）：判定工具结果载荷是否为「已提交审批、等待用户批准」。
 *
 * 事实源是工具执行层写入的结构化字段 `pendingApproval: true`
 *（`ToolExecutionService` 的 `awaiting_approval` 结果），**禁止解析文案**（CS02）。
 * 载荷可能是对象（内存态）或 JSON 字符串（事件 / 消息落盘态）——两者都兼容。
 *
 * **为什么落在 infra 契约层**：`query`（TAORLoop 审批暂停）与 `chat`（resume 重放 /
 * events 重建）都要用同一判据；放在任一上层模块都会造成同层反向依赖或第二份实现（CS01）。
 */
/**
 * 2026-12-05：还原**嵌套包裹**的工具结果正文。
 *
 * 历史重放/重复持久化可能把已序列化的 `tool_result` 块再包一层（甚至多层），
 * 形成 `[{"type":"tool_result","value":"[{\"type\":\"tool_result\",...}]"}]`。
 * 读取侧（事件投影 / 会话装载）统一还原到最内层正文，避免：
 * ① 嵌套 JSON 回灌模型、浪费 token；② `isError` 以 `[` 开头漏判。
 *
 * 只递归 `type === 'tool_result'` 的块（`value` 或 `content` 字段），普通字符串原样返回。
 * `maxDepth` 防止异常数据无限递归。
 */
export function unwrapNestedToolResultText(text: string, maxDepth = 4): string {
  let current = text;
  for (let depth = 0; depth < maxDepth; depth++) {
    const trimmed = current.trim();
    if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      break;
    }
    const blocks = Array.isArray(parsed) ? parsed : [parsed];
    const values = blocks
      .filter(
        (
          block
        ): block is { type?: unknown; value?: unknown; content?: unknown } =>
          typeof block === 'object' && block !== null
      )
      .filter((block) => block.type === 'tool_result')
      .map((block) =>
        typeof block.value === 'string'
          ? block.value
          : typeof block.content === 'string'
            ? block.content
            : ''
      )
      .filter((value) => value.length > 0);
    if (values.length === 0) break;
    current = values.join('');
  }
  return current;
}

/** 尝试解析历史工具结果里可能带 `[OK]` 前缀 / 嵌套对象的 JSON 载荷 */
function parseApprovalPayloadJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // @ignore-catch — 历史结果可能带 `[OK]` 等前缀，继续尝试对象/数组边界
  }
  const objectStart = raw.indexOf('{');
  const objectEnd = raw.lastIndexOf('}');
  if (objectStart >= 0 && objectEnd > objectStart) {
    try {
      return JSON.parse(raw.slice(objectStart, objectEnd + 1));
    } catch {
      // @ignore-catch — 对象边界解析失败，继续尝试数组边界
    }
  }
  const arrayStart = raw.indexOf('[');
  const arrayEnd = raw.lastIndexOf(']');
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    try {
      return JSON.parse(raw.slice(arrayStart, arrayEnd + 1));
    } catch {
      // @ignore-catch — 数组边界解析失败按非 JSON 处理
    }
  }
  return undefined;
}

export function isAwaitingApprovalPayload(
  payload: unknown,
  depth = 0
): boolean {
  if (depth > 8 || payload == null) return false;
  let value: unknown = payload;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const parsed = parseApprovalPayloadJson(trimmed);
    return parsed === undefined
      ? false
      : isAwaitingApprovalPayload(parsed, depth + 1);
  }
  // 2026-12-05：兼容历史重放产生的嵌套工具结果
  // `[{"type":"tool_result","value":"{\"pendingApproval\":true}"}]`。
  // 只递归 `tool_result` 块，避免把普通数组内容误判为审批挂起。
  if (Array.isArray(value)) {
    return value.some((item) => {
      if (typeof item === 'object' && item !== null) {
        const block = item as {
          type?: unknown;
          value?: unknown;
          content?: unknown;
        };
        if (
          block.type === 'tool_result' &&
          ('value' in block || 'content' in block)
        ) {
          return isAwaitingApprovalPayload(
            block.value ?? block.content,
            depth + 1
          );
        }
      }
      return false;
    });
  }
  if (typeof value === 'object') {
    const obj = value as {
      pendingApproval?: unknown;
      status?: unknown;
      type?: unknown;
      value?: unknown;
      content?: unknown;
    };
    if (obj.pendingApproval === true || obj.status === 'awaiting_approval') {
      return true;
    }
    if (obj.type === 'tool_result' && ('value' in obj || 'content' in obj)) {
      return isAwaitingApprovalPayload(obj.value ?? obj.content, depth + 1);
    }
  }
  return false;
}

/**
 * 工具出参（**主契约**，工具执行层）
 *
 * 2026-09-30（P1-3 **B1 档**，spec `architecture-benchmark-20260928.md` §2.2）：
 * 原先此处把 7 个字段（`success` / `output` / `error` / `data` / `newMessages` /
 * `contextModifier` / `mcpMeta`）与 **core 层最小视图** `core/types.ts:46` **各写一份**
 * ⇒ 改为 **`extends` core 版**，消灭重声明（`tools → core` 为**合法下行**，且本文件
 * 原本就已从 `@modules/core` 引入 `Message` ⇒ **零新增跨层对**）。
 *
 * ⚠️ 连带收紧（有意为之）：core 版 `contextModifier` 是 `(context: unknown) => unknown`，
 * 原此处为 `any` ⇒ 继承后**变严**；实现侧若依赖上下文 `any` 需显式标注。
 *
 * ✅ 已收敛（P1-3 **B2 档**，2026-09-30 收口）：`result?` **并行载荷已删除** —— 写入侧 51 处
 * + 读取侧 5 处已全部迁移 / 收口至 `data`（逐批过程与「探针盲区」纪律见 spec §2.2.1）。
 *
 * ✅ 已收敛（P1-3 **B3-a 档**，2026-10-01）：`progress?: any[]` **死字段已删除**（取证：非空写入 0 处、
 * 全仓读取 0 处；**165** 个空数组写入点已清理，另有 **3** 处因「推断型返回值」盲区遗漏同期清理）。
 *
 * ⚠️ 未收敛：`output?`（core 基座，**JSON 载荷文本**）与 `content?`（本接口，**人类可读摘要**）
 * 存在**语义分工**，B3-b 结论为 **保留**（详见 spec §2.2.1）。
 *
 * ⚠️ **同名不同物**（全仓 4 处 `ToolResult`）：本处 = **工具 `execute()` 契约**（`extends` core 的协议层载荷）；
 * 另见 `session/types/tool.ts`（会话侧投影）· `runtime/api/CoreAPI.ts`（HTTP 门面 DTO）。
 * 依 `data-contract-unification` §9.2「**同名 ≠ 同物 ⇒ 一律不得看着像就合并**」⇒ **禁止互相合并/赋值**。
 */
/**
 * 工具结果图片引用（T-11 Phase B1）
 *
 * 只存受管文件引用（路径 + 元信息），**不内联 base64**：图片字节在请求构建时由
 * 能力门按需读取并转成 provider 图片块；不支持的路由自动回落文本（见
 * `app/src/ai/toolResultImages.ts`）。路径必须位于受管目录（temp / media images）。
 */
export interface ToolResultImage {
  path: string;
  mimeType?: string;
  width?: number;
  height?: number;
  caption?: string;
}

/**
 * 归一化工具结果图片引用列表（唯一收口，CS01）：
 * 过滤非对象/空路径项；无有效项返回 `undefined`（不落空数组键）。
 */
export function normalizeToolResultImages(
  value: unknown
): ToolResultImage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const valid = value.filter((item): item is ToolResultImage => {
    if (typeof item !== 'object' || item === null) return false;
    const path = (item as { path?: unknown }).path;
    return typeof path === 'string' && path.trim().length > 0;
  });
  return valid.length > 0 ? valid : undefined;
}

export interface ToolResult<T = unknown> extends CoreToolResult<T> {
  status?: ToolExecutionStatus;
  executionTime?: number;
  errorOutput?: string;
  metadata?: Record<string, unknown>;
  executionId?: string;
  toolName?: string;
  timestamp?: number;
  content?: string;
  truncated?: boolean;
  /** 是否需要用户审批（工具执行层标记，供 TAORLoop 检测） */
  requireApproval?: boolean;
  /** 审批原因描述 */
  approvalReason?: string;
  /**
   * 失败分类（LRO-09）：仅失败时有意义；缺省 = 未分类。
   * 由工具在**结构化拒绝**处写入（如 BashTool 预处理"禁止"分支 ⇒ `safety_blocked`）。
   */
  failureKind?: ToolFailureKind;
  /** 工具结果附带的图片引用（T-11 Phase B1；缺省 = 纯文本结果） */
  images?: ToolResultImage[];
}

export function createToolResult<T = unknown>(
  data: T,
  options?: Partial<ToolResult<T>>
): ToolResult<T> {
  return {
    data,
    ...options,
  };
}
