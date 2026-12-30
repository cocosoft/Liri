import { validateWorkflowOutputSchemaDefinition } from '@shared/utils/workflowOutputContract';

/**
 * 工作流模板 `steps` 结构校验（2026-12-26，Phase 0 Task 0-2）
 *
 * 纯函数、零依赖，放 service 层供 HTTP handler（service）与 app 侧复用；
 * **不要求**每步必须有 `tool`：缺 `tool` 的模板是「人工方法论清单」（合法但不可执行，
 * 见 `.trae/specs/workflow-template-execution-binding.md`），只有 `tool` 存在时才校验其非空。
 *
 * 校验内容：
 * - `steps` 为非空数组，每项为对象，字段名白名单（拒绝未知键，防拼写错误静默丢失）；
 * - `id` 非空且唯一；`name` 非空；可选字段类型正确（`type`/`tool`/`params`/`dependsOn` 等）；
 * - `dependsOn` 引用存在、不得自依赖、依赖图不得成环。
 *
 * 返回全部错误（不短路），便于调用方一次性反馈。
 */

const STEP_FIELDS = new Set([
  'id',
  'name',
  'description',
  'type',
  'dependsOn',
  'suggestedAgentRole',
  'estimatedMinutes',
  'tool',
  'kind',
  'params',
  'timeoutMs',
  'retry',
  'when',
  'else',
  'outputSchema',
  'gate',
  'criteria',
  'evaluate',
  'evaluator',
  'loop',
  'forEach',
  'onError',
]);

const STEP_TYPES = new Set(['manual', 'auto', 'review']);
const STEP_KINDS = new Set(['tool', 'agent', 'team_task']);
const CONDITION_OPS = new Set(['exists', 'truthy', 'equals', 'notEquals']);
const SIDE_EFFECT_LEVELS = new Set(['none', 'local', 'external']);

export interface WorkflowStepsValidationResult {
  ok: boolean;
  errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** 校验条件字段（when / gate 同构；未知键 fail-loud） */
function validateConditionField(
  prefix: string,
  field: string,
  value: unknown,
  errors: string[]
): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    errors.push(`${prefix}.${field} 必须是对象`);
    return;
  }
  if (typeof value.ref !== 'string' || value.ref.trim().length === 0) {
    errors.push(`${prefix}.${field}.ref 必须是非空字符串`);
  }
  if (typeof value.op !== 'string' || !CONDITION_OPS.has(value.op)) {
    errors.push(
      `${prefix}.${field}.op 必须是 exists | truthy | equals | notEquals`
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== 'ref' && key !== 'op' && key !== 'value') {
      errors.push(`${prefix}.${field} 含未知字段: ${key}`);
    }
  }
}

function validateCriteriaValue(
  path: string,
  value: unknown,
  errors: string[]
): void {
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      errors.push(`${path} 必须是非空字符串或非空字符串数组`);
    }
    return;
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== 'string' || item.trim().length === 0)
  ) {
    errors.push(`${path} 必须是非空字符串或非空字符串数组`);
  }
}

function validateEvaluatorValue(
  path: string,
  value: unknown,
  errors: string[]
): void {
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      errors.push(`${path} 必须是非空字符串`);
    }
    return;
  }
  if (!isPlainObject(value)) {
    errors.push(`${path} 必须是字符串或对象`);
    return;
  }
  if (
    value.tool !== undefined &&
    (typeof value.tool !== 'string' || value.tool.trim().length === 0)
  ) {
    errors.push(`${path}.tool 必须是非空字符串`);
  }
  if (
    value.kind !== undefined &&
    (typeof value.kind !== 'string' || !STEP_KINDS.has(value.kind))
  ) {
    errors.push(`${path}.kind 必须是 tool | agent | team_task`);
  }
  if (value.params !== undefined && !isPlainObject(value.params)) {
    errors.push(`${path}.params 必须是对象`);
  }
  if (value.criteria !== undefined) {
    validateCriteriaValue(`${path}.criteria`, value.criteria, errors);
  }
  for (const key of Object.keys(value)) {
    if (
      key !== 'tool' &&
      key !== 'kind' &&
      key !== 'params' &&
      key !== 'criteria'
    ) {
      errors.push(`${path} 含未知字段: ${key}`);
    }
  }
}

/** 校验模板 `steps` 结构；`ok:false` 时 `errors` 逐条说明（含 `steps[i]` 路径） */
export function validateWorkflowTemplateSteps(
  steps: unknown
): WorkflowStepsValidationResult {
  const errors: string[] = [];
  if (!Array.isArray(steps)) {
    return { ok: false, errors: ['steps 必须是数组'] };
  }
  if (steps.length === 0) {
    return { ok: false, errors: ['steps 不能为空'] };
  }

  const ids = new Set<string>();
  const depsById = new Map<string, string[]>();

  steps.forEach((raw, index) => {
    const prefix = `steps[${index}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${prefix} 必须是对象`);
      return;
    }

    for (const key of Object.keys(raw)) {
      if (!STEP_FIELDS.has(key)) {
        errors.push(`${prefix} 含未知字段: ${key}`);
      }
    }

    if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
      errors.push(`${prefix}.id 必须是非空字符串`);
    } else if (
      raw.id !== raw.id.trim() ||
      /[\s.]/.test(raw.id)
    ) {
      // #1928：引用语法 steps.<id>.output 以点号分段，点号/空白不可引用
      errors.push(`${prefix}.id 不能包含点号或空白字符`);
    } else if (ids.has(raw.id)) {
      errors.push(`${prefix}.id 重复: ${raw.id}`);
    } else {
      ids.add(raw.id);
    }

    if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
      errors.push(`${prefix}.name 必须是非空字符串`);
    }
    if (raw.description !== undefined && typeof raw.description !== 'string') {
      errors.push(`${prefix}.description 必须是字符串`);
    }
    if (
      raw.type !== undefined &&
      (typeof raw.type !== 'string' || !STEP_TYPES.has(raw.type))
    ) {
      errors.push(`${prefix}.type 必须是 manual | auto | review`);
    }
    if (
      raw.tool !== undefined &&
      (typeof raw.tool !== 'string' || raw.tool.trim().length === 0)
    ) {
      errors.push(`${prefix}.tool 必须是非空字符串`);
    }
    if (
      raw.kind !== undefined &&
      (typeof raw.kind !== 'string' || !STEP_KINDS.has(raw.kind))
    ) {
      errors.push(`${prefix}.kind 必须是 tool | agent | team_task`);
    }
    // #2408：kind 为 tool（缺省）时主步骤必须有非空 tool，避免运行期空工具名失败
    const effectiveKind =
      raw.kind === undefined
        ? 'tool'
        : typeof raw.kind === 'string' && STEP_KINDS.has(raw.kind)
          ? raw.kind
          : undefined;
    if (
      effectiveKind === 'tool' &&
      raw.tool === undefined
    ) {
      errors.push(`${prefix}.tool 必须是非空字符串（tool 类型步骤必填）`);
    }
    if (
      raw.suggestedAgentRole !== undefined &&
      typeof raw.suggestedAgentRole !== 'string'
    ) {
      errors.push(`${prefix}.suggestedAgentRole 必须是字符串`);
    }
    if (
      raw.estimatedMinutes !== undefined &&
      (typeof raw.estimatedMinutes !== 'number' ||
        !Number.isFinite(raw.estimatedMinutes) ||
        raw.estimatedMinutes < 0)
    ) {
      errors.push(`${prefix}.estimatedMinutes 必须是非负数`);
    }
    if (raw.params !== undefined && !isPlainObject(raw.params)) {
      errors.push(`${prefix}.params 必须是对象`);
    }
    if (
      raw.timeoutMs !== undefined &&
      (typeof raw.timeoutMs !== 'number' ||
        !Number.isFinite(raw.timeoutMs) ||
        raw.timeoutMs <= 0)
    ) {
      errors.push(`${prefix}.timeoutMs 必须是正数`);
    }
    if (raw.retry !== undefined) {
      if (!isPlainObject(raw.retry)) {
        errors.push(`${prefix}.retry 必须是对象`);
      } else {
        if (
          !Number.isInteger(raw.retry.maxAttempts) ||
          (raw.retry.maxAttempts as number) < 1
        ) {
          errors.push(`${prefix}.retry.maxAttempts 必须是 >=1 的整数`);
        }
        if (
          raw.retry.backoffMs !== undefined &&
          (typeof raw.retry.backoffMs !== 'number' ||
            !Number.isFinite(raw.retry.backoffMs) ||
            raw.retry.backoffMs < 0)
        ) {
          errors.push(`${prefix}.retry.backoffMs 必须是非负数`);
        }
        for (const key of Object.keys(raw.retry)) {
          if (key !== 'maxAttempts' && key !== 'backoffMs') {
            errors.push(`${prefix}.retry 含未知字段: ${key}`);
          }
        }
      }
    }
    validateConditionField(prefix, 'when', raw.when, errors);
    validateElseField(prefix, raw, errors);
    if (raw.outputSchema !== undefined) {
      errors.push(
        ...validateWorkflowOutputSchemaDefinition(
          raw.outputSchema,
          `${prefix}.outputSchema`
        )
      );
    }
    validateConditionField(prefix, 'gate', raw.gate, errors);
    if (raw.criteria !== undefined) {
      validateCriteriaValue(`${prefix}.criteria`, raw.criteria, errors);
    }
    if (raw.evaluate !== undefined) {
      validateEvaluatorValue(`${prefix}.evaluate`, raw.evaluate, errors);
    }
    if (raw.evaluator !== undefined) {
      validateEvaluatorValue(`${prefix}.evaluator`, raw.evaluator, errors);
    }
    if (raw.evaluate !== undefined && raw.evaluator !== undefined) {
      errors.push(`${prefix} 不能同时声明 evaluate 与 evaluator`);
    }
    if (
      raw.forEach !== undefined &&
      (raw.evaluate !== undefined || raw.evaluator !== undefined)
    ) {
      errors.push(`${prefix} forEach 不能与 evaluate/evaluator 同时声明`);
    }
    if (
      raw.criteria !== undefined &&
      raw.evaluate === undefined &&
      raw.evaluator === undefined &&
      raw.loop === undefined
    ) {
      // #1930：criteria 只被 evaluate/evaluator/loop 消费；普通步骤单独声明会静默丢失
      errors.push(
        `${prefix}.criteria 必须与 evaluate/evaluator 或 loop 同时声明`
      );
    }
    validateLoopField(prefix, raw, errors);
    validateForEachField(prefix, raw, errors);
    if (
      raw.onError !== undefined &&
      raw.onError !== 'fail' &&
      raw.onError !== 'continue'
    ) {
      errors.push(`${prefix}.onError 必须是 fail | continue`);
    }

    let deps: string[] = [];
    if (raw.dependsOn !== undefined) {
      if (
        !Array.isArray(raw.dependsOn) ||
        raw.dependsOn.some(
          (dep) => typeof dep !== 'string' || dep.trim().length === 0
        )
      ) {
        errors.push(`${prefix}.dependsOn 必须是非空字符串数组`);
      } else {
        deps = raw.dependsOn as string[];
      }
    }
    if (typeof raw.id === 'string' && raw.id.trim().length > 0) {
      depsById.set(raw.id, deps);
    }
  });

  for (const [id, deps] of depsById) {
    for (const dep of deps) {
      if (dep === id) {
        errors.push(`步骤 ${id} 不能依赖自身`);
      } else if (!ids.has(dep)) {
        errors.push(`步骤 ${id} 依赖了不存在的步骤: ${dep}`);
      }
    }
  }

  // 环检测（仅对已存在节点；缺失引用已在上面单独报错）
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  let cycleReported = false;
  const visit = (id: string): void => {
    if (cycleReported) return;
    const current = state.get(id);
    if (current === 'done') return;
    if (current === 'visiting') {
      const start = stack.indexOf(id);
      const path = [...stack.slice(start), id].join(' -> ');
      errors.push(`步骤依赖成环: ${path}`);
      cycleReported = true;
      return;
    }
    state.set(id, 'visiting');
    stack.push(id);
    for (const dep of depsById.get(id) ?? []) {
      if (ids.has(dep) && dep !== id) visit(dep);
    }
    stack.pop();
    state.set(id, 'done');
  };
  for (const id of ids) visit(id);

  return { ok: errors.length === 0, errors };
}

/** 校验模板顶层控制字段（policy / maxConcurrency）；未提供视为合法（走默认值） */
export function validateWorkflowTemplateControls(
  input: unknown
): WorkflowStepsValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: true, errors: [] };
  }
  if (input.maxConcurrency !== undefined) {
    if (
      !Number.isInteger(input.maxConcurrency) ||
      (input.maxConcurrency as number) < 1
    ) {
      errors.push('maxConcurrency 必须是 >=1 的整数');
    }
  }
  if (input.policy !== undefined) {
    if (!isPlainObject(input.policy)) {
      errors.push('policy 必须是对象');
    } else {
      for (const key of Object.keys(input.policy)) {
        if (key !== 'allowSideEffects') {
          errors.push(`policy 含未知字段: ${key}`);
        }
      }
      const level = input.policy.allowSideEffects;
      if (
        level !== undefined &&
        (typeof level !== 'string' || !SIDE_EFFECT_LEVELS.has(level))
      ) {
        errors.push('policy.allowSideEffects 必须是 none | local | external');
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
function validateElseField(
  prefix: string,
  raw: Record<string, unknown>,
  errors: string[]
): void {
  if (raw.else === undefined) return;
  if (raw.when === undefined) {
    errors.push(`${prefix}.else 必须与 when 同时声明`);
  }
  if (!isPlainObject(raw.else)) {
    errors.push(`${prefix}.else 必须是对象`);
  } else {
    if (
      raw.else.kind !== undefined &&
      (typeof raw.else.kind !== 'string' || !STEP_KINDS.has(raw.else.kind))
    ) {
      errors.push(`${prefix}.else.kind 必须是 tool | agent | team_task`);
    }
    const elseKind = raw.else.kind;
    if (raw.else.tool !== undefined) {
      if (
        typeof raw.else.tool !== 'string' ||
        raw.else.tool.trim().length === 0
      ) {
        errors.push(`${prefix}.else.tool 必须是非空字符串`);
      }
    } else if (elseKind === undefined || elseKind === 'tool') {
      // #1917：agent / team_task 分支与主步骤同口径可省略 tool；tool 分支仍必填
      errors.push(`${prefix}.else.tool 必须是非空字符串`);
    }
    if (raw.else.params !== undefined && !isPlainObject(raw.else.params)) {
      errors.push(`${prefix}.else.params 必须是对象`);
    }
    if (
      raw.else.timeoutMs !== undefined &&
      (typeof raw.else.timeoutMs !== 'number' ||
        !Number.isFinite(raw.else.timeoutMs) ||
        raw.else.timeoutMs <= 0)
    ) {
      errors.push(`${prefix}.else.timeoutMs 必须是正数`);
    }
    if (raw.else.retry !== undefined) {
      if (!isPlainObject(raw.else.retry)) {
        errors.push(`${prefix}.else.retry 必须是对象`);
      } else {
        if (
          !Number.isInteger(raw.else.retry.maxAttempts) ||
          (raw.else.retry.maxAttempts as number) < 1
        ) {
          errors.push(`${prefix}.else.retry.maxAttempts 必须是 >=1 的整数`);
        }
        if (
          raw.else.retry.backoffMs !== undefined &&
          (typeof raw.else.retry.backoffMs !== 'number' ||
            !Number.isFinite(raw.else.retry.backoffMs) ||
            raw.else.retry.backoffMs < 0)
        ) {
          errors.push(`${prefix}.else.retry.backoffMs 必须是非负数`);
        }
        for (const key of Object.keys(raw.else.retry)) {
          if (key !== 'maxAttempts' && key !== 'backoffMs') {
            errors.push(`${prefix}.else.retry 含未知字段: ${key}`);
          }
        }
      }
    }
    if (raw.else.outputSchema !== undefined) {
      errors.push(
        ...validateWorkflowOutputSchemaDefinition(
          raw.else.outputSchema,
          `${prefix}.else.outputSchema`
        )
      );
    }
    for (const key of Object.keys(raw.else)) {
      if (
        key !== 'tool' &&
        key !== 'kind' &&
        key !== 'params' &&
        key !== 'timeoutMs' &&
        key !== 'retry' &&
        key !== 'outputSchema'
      ) {
        errors.push(`${prefix}.else 含未知字段: ${key}`);
      }
    }
    if (raw.loop !== undefined) {
      errors.push(`${prefix} 不能同时声明 else 与 loop`);
    }
    if (raw.forEach !== undefined) {
      errors.push(`${prefix} 不能同时声明 else 与 forEach`);
    }
  }
}

function validateLoopField(
  prefix: string,
  raw: Record<string, unknown>,
  errors: string[]
): void {
  if (raw.loop === undefined) return;
  if (!isPlainObject(raw.loop)) {
    errors.push(`${prefix}.loop 必须是对象`);
  } else {
    if (
      !Number.isInteger(raw.loop.maxIterations) ||
      (raw.loop.maxIterations as number) < 1
    ) {
      errors.push(`${prefix}.loop.maxIterations 必须是 >=1 的整数`);
    }
    if (
      raw.loop.maxDurationMs !== undefined &&
      (typeof raw.loop.maxDurationMs !== 'number' ||
        !Number.isFinite(raw.loop.maxDurationMs) ||
        raw.loop.maxDurationMs <= 0)
    ) {
      errors.push(`${prefix}.loop.maxDurationMs 必须是正数`);
    }
    if (
      raw.loop.maxTokens !== undefined &&
      (!Number.isInteger(raw.loop.maxTokens) ||
        (raw.loop.maxTokens as number) < 1)
    ) {
      errors.push(`${prefix}.loop.maxTokens 必须是 >=1 的整数`);
    }
    if (raw.loop.criteria !== undefined) {
      validateCriteriaValue(
        `${prefix}.loop.criteria`,
        raw.loop.criteria,
        errors
      );
    }
    if (raw.loop.evaluator !== undefined) {
      validateEvaluatorValue(
        `${prefix}.loop.evaluator`,
        raw.loop.evaluator,
        errors
      );
    }
    if (raw.loop.evaluate !== undefined) {
      validateEvaluatorValue(
        `${prefix}.loop.evaluate`,
        raw.loop.evaluate,
        errors
      );
    }
    if (
      raw.loop.evaluator !== undefined &&
      raw.loop.evaluate !== undefined
    ) {
      errors.push(`${prefix}.loop 不能同时声明 evaluator 与 evaluate`);
    }
    const hasLoopExit =
      raw.loop.until !== undefined ||
      raw.loop.evaluator !== undefined ||
      raw.loop.evaluate !== undefined ||
      raw.loop.criteria !== undefined;
    if (!hasLoopExit) {
      errors.push(`${prefix}.loop.until 必须存在（或声明 evaluator/criteria）`);
    } else if (raw.loop.until !== undefined) {
      validateConditionField(prefix, 'loop.until', raw.loop.until, errors);
    }
    for (const key of Object.keys(raw.loop)) {
      if (
        key !== 'maxIterations' &&
        key !== 'maxDurationMs' &&
        key !== 'maxTokens' &&
        key !== 'until' &&
        key !== 'criteria' &&
        key !== 'evaluator' &&
        key !== 'evaluate'
      ) {
        errors.push(`${prefix}.loop 含未知字段: ${key}`);
      }
    }
    if (raw.forEach !== undefined) {
      errors.push(`${prefix} 不能同时声明 loop 与 forEach`);
    }
  }
}

function validateForEachField(
  prefix: string,
  raw: Record<string, unknown>,
  errors: string[]
): void {
  if (raw.forEach === undefined) return;
  if (!isPlainObject(raw.forEach)) {
    errors.push(`${prefix}.forEach 必须是对象`);
  } else {
    if (
      typeof raw.forEach.ref !== 'string' ||
      raw.forEach.ref.trim().length === 0
    ) {
      errors.push(`${prefix}.forEach.ref 必须是非空字符串`);
    }
    if (
      raw.forEach.concurrency !== undefined &&
      (!Number.isInteger(raw.forEach.concurrency) ||
        (raw.forEach.concurrency as number) < 1)
    ) {
      errors.push(`${prefix}.forEach.concurrency 必须是 >=1 的整数`);
    }
    if (raw.forEach.aggregate !== undefined) {
      const agg = raw.forEach.aggregate;
      if (!isPlainObject(agg)) {
        errors.push(`${prefix}.forEach.aggregate 必须是对象`);
      } else {
        if (
          agg.mode !== 'all' &&
          agg.mode !== 'any' &&
          agg.mode !== 'threshold'
        ) {
          errors.push(
            `${prefix}.forEach.aggregate.mode 必须是 all | any | threshold`
          );
        }
        if (
          agg.mode === 'threshold' &&
          (!Number.isInteger(agg.threshold) || (agg.threshold as number) < 1)
        ) {
          errors.push(
            `${prefix}.forEach.aggregate.threshold 必须是 >=1 的整数`
          );
        }
        if (agg.mode !== 'threshold' && agg.threshold !== undefined) {
          errors.push(
            `${prefix}.forEach.aggregate 仅 threshold 模式允许 threshold`
          );
        }
        for (const key of Object.keys(agg)) {
          if (key !== 'mode' && key !== 'threshold') {
            errors.push(`${prefix}.forEach.aggregate 含未知字段: ${key}`);
          }
        }
      }
    }
    for (const key of Object.keys(raw.forEach)) {
      if (key !== 'ref' && key !== 'concurrency' && key !== 'aggregate') {
        errors.push(`${prefix}.forEach 含未知字段: ${key}`);
      }
    }
  }
}
