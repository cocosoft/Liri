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
  'params',
]);

const STEP_TYPES = new Set(['manual', 'auto', 'review']);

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
