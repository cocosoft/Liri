/**
 * PTC（Programmatic Tool Calling）协议常量与纯函数（Phase 1）。
 *
 * 口径来源：`dev_docs/20261225/PTC-评估与优化实施方案-20261225.md` §4.1/4.2/4.5。
 * 只放常量与无副作用纯函数，宿主侧（CodeRunnerTool/Bridge）与 wrapper 生成器共用。
 */

/** inspect 输出上限（字符） */
export const PTC_INSPECT_LIMIT_CHARS = 50_000;
/** 单次程序子调用总配额 */
export const PTC_MAX_SUBCALLS = 256;
/** 单次程序并发子调用上限 */
export const PTC_MAX_PARALLEL_SUBCALLS = 10;
/** 默认/最大超时（ms） */
export const PTC_DEFAULT_TIMEOUT_MS = 120_000;
export const PTC_MAX_TIMEOUT_MS = 600_000;
/** description 长度上限（字符） */
export const PTC_DESCRIPTION_MAX_CHARS = 500;
/** 程序内不可调用的工具（自身递归 / 交互等待 / 会改变工具面的发现入口） */
export const PTC_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'code_run',
  'ask_user_question',
  'tool_search',
]);

/** wrapper 读取的 PTC 表面文件名（写在 runDir 下） */
export const PTC_SURFACE_FILE = 'ptc-surface.json';

/** 结构化错误码（模型可见/日志可核） */
export type PtcErrorCode =
  | 'UNKNOWN_TOOL'
  | 'TOOL_NOT_CALLABLE_IN_PTC'
  | 'TOOL_DISABLED'
  | 'POLICY_DENIED'
  | 'PERMISSION_DENIED'
  | 'APPROVAL_REQUIRED'
  | 'SUB_CALL_LIMIT_EXCEEDED'
  | 'WORKSPACE_CHANGED'
  | 'MEMORY_LIMIT_EXCEEDED'
  | 'CODE_RUN_UNAVAILABLE'
  | 'INVALID_ARGS'
  | 'ABORTED';

/**
 * 由本轮可见工具名（wire-safe 名）解析 PTC pinned 名单：
 * 去重、去空、排除 PTC 禁用工具，保持原顺序（SDK 确定性）。
 */
export function resolvePtcToolNames(
  visibleToolNames: readonly string[] | undefined
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of visibleToolNames ?? []) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name || seen.has(name)) continue;
    if (PTC_EXCLUDED_TOOL_NAMES.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}
