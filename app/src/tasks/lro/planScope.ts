// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 计划产物作用域（P0-C，2026-12-06，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 真机缺陷：新计划（未关联需求编号）的规划器扫描 `docs/`，把**其他需求**的
 * `docs/req-brief-req_3afc25b4c355.md`、`docs/PRD-req_3afc25b4c355.md` 当作模板，
 * 最终 PRD 头部写成 `关联需求：req_3afc25b4c355` —— 需求追踪链指向了无关任务。
 *
 * 本模块做两件事：
 *  ① 给规划器一段**硬约束**提示：只能引用当前需求；未关联需求时不得引用/虚构 req_*；
 *  ② 解析计划步骤/验收标准里的 `req_*`，与描述中的当前需求编号比对，发现越界即 fail-closed。
 *
 * 纯函数、零 I/O，便于单测。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:longRunning');

/** 形如 `req_<sha1/下划线>` 的需求追踪 ID */
const REQUIREMENT_ID_RE = /\breq_[A-Za-z0-9_-]+\b/g;

/** 描述里的「需求追踪 ID: req_xxx」（阶段链 prompt 的既有格式） */
const REQUIREMENT_ID_LABEL_RE =
  /(?:需求追踪\s*ID|requirementId)\s*[:：]\s*(req_[A-Za-z0-9_-]+)/i;

/** 从任务描述中解析当前需求追踪 ID（缺省 ⇒ undefined） */
export function resolveRequirementId(description: string): string | undefined {
  return REQUIREMENT_ID_LABEL_RE.exec(description)?.[1];
}

/**
 * 任务描述允许引用的需求编号（小写）。
 *
 * - 描述里的「需求追踪 ID: req_xxx」是当前需求；
 * - 描述里**显式出现**的任何 `req_*` 都视为在作用域内（如「按 docs/req_abc.md 实现」）。
 */
function collectAllowedRequirementIds(description: string): Set<string> {
  const allowed = new Set<string>();
  for (const match of description.matchAll(REQUIREMENT_ID_RE)) {
    allowed.add(match[0].toLowerCase());
  }
  const currentRequirementId = resolveRequirementId(description);
  if (currentRequirementId) allowed.add(currentRequirementId.toLowerCase());
  return allowed;
}

/** 从任意文本中找出当前作用域之外的 `req_*` 编号（大小写不敏感去重）。 */
export function findForeignRequirementIdsInText(
  text: string,
  description: string
): string[] {
  const allowed = collectAllowedRequirementIds(description);
  const found = new Set<string>();
  for (const match of text.matchAll(REQUIREMENT_ID_RE)) {
    if (!allowed.has(match[0].toLowerCase())) found.add(match[0]);
  }
  return [...found];
}

/**
 * 找出计划里**不属于当前需求**的 req_* 编号。
 *
 * - 当前需求从 `description` 解析；
 * - 扫描 steps + acceptanceCriteria 的全部 `req_*`；
 * - 与当前编号（大小写不敏感）不一致的即视为越界；当前无编号时任何 `req_*` 都越界。
 */
export function findForeignRequirementIds(input: {
  description: string;
  steps: readonly string[];
  acceptanceCriteria?: readonly string[];
}): {
  currentRequirementId?: string;
  foreignRequirementIds: string[];
} {
  const currentRequirementId = resolveRequirementId(input.description);
  const allowed = collectAllowedRequirementIds(input.description);

  const found = new Set<string>();
  for (const text of [...input.steps, ...(input.acceptanceCriteria ?? [])]) {
    for (const match of text.matchAll(REQUIREMENT_ID_RE)) {
      found.add(match[0]);
    }
  }
  return {
    currentRequirementId,
    foreignRequirementIds: [...found].filter(
      (id) => !allowed.has(id.toLowerCase())
    ),
  };
}

/** 规划器提示词里的「作用域约束」段（硬约束） */
export function buildRequirementScopeSection(description: string): string {
  const current = resolveRequirementId(description);
  const described = [...description.matchAll(REQUIREMENT_ID_RE)].map(
    (m) => m[0]
  );
  const allowed = [...new Set([...(current ? [current] : []), ...described])];
  if (allowed.length === 0) {
    return `\n【作用域约束（硬约束）】
本计划未关联需求追踪 ID。不得读取/引用 docs/ 下其他需求的 PRD、需求说明或 req_* 编号；
不得把其他需求的文档当作模板或结构基准；产物不得虚构 req_* 编号（需要标注时写「未关联需求」）。`;
  }
  const primary = current ?? allowed[0];
  return `\n【作用域约束（硬约束）】
当前需求追踪 ID: ${primary}。只允许引用以下需求编号：${allowed.join('、')}；
不得读取/引用 docs/ 下其他需求的 PRD、需求说明或 req_* 编号；不得把其他需求的文档当作模板或结构基准。
确需参考当前需求文档时，只允许：docs/${primary}.md、docs/req-brief-${primary}.md、
docs/req-context-${primary}.md、docs/PRD-${primary}.md。`;
}

/**
 * 断言计划未越界；命中则 fail-closed（抛出 `PLAN_REQUIREMENT_SCOPE_VIOLATION`）。
 *
 * 抽成函数而非内联在 `runPlanPhase`：后者已顶到复杂度上限，新增分支需外移。
 */
export function assertPlanRequirementScope(input: {
  taskId: string;
  description: string;
  steps: readonly string[];
  acceptanceCriteria?: readonly string[];
}): void {
  const scope = findForeignRequirementIds(input);
  if (scope.foreignRequirementIds.length === 0) return;

  logger.warn('[orchestrator] 计划引用了当前需求之外的编号，拒绝创建计划', {
    taskId: input.taskId,
    currentRequirementId: scope.currentRequirementId,
    foreignRequirementIds: scope.foreignRequirementIds,
  });
  throw new AppError(
    `计划引用了当前需求之外的需求编号：${scope.foreignRequirementIds.join('、')}` +
      `（当前：${scope.currentRequirementId ?? '未关联需求'}）。` +
      '请只使用本轮任务描述与当前需求文档，不要复用 docs/ 下其他需求的 PRD 或需求说明。',
    ErrorCategory.VALIDATION,
    ErrorSeverity.HIGH,
    'PLAN_REQUIREMENT_SCOPE_VIOLATION',
    {
      taskId: input.taskId,
      currentRequirementId: scope.currentRequirementId,
      foreignRequirementIds: scope.foreignRequirementIds,
    }
  );
}
