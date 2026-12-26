/**
 * 工作流步骤参数/条件引用的数据流解析（2026-12-26 Phase 1）
 *
 * 唯一引用语法（结构化，不做字符串模板/eval）：
 * - `steps.<stepId>.output[.a.b.0.c]`：已完成步骤的输出点号路径
 * - `item[.path]` / `index`：`forEach` 扇出上下文变量（仅在 forEach 步骤内可用）
 *
 * 解析失败一律抛错（调用方按步骤失败处理，不静默降级）。
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

const STEP_REF_PATTERN = /^steps\.([^.]+)\.output(?:\.(.+))?$/;
const VAR_REF_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)(?:\.(.+))?$/;

function readPath(
  root: unknown,
  path: string | undefined,
  ref: string
): unknown {
  let current: unknown = root;
  if (!path) return current;
  for (const segment of path.split('.')) {
    if (
      current === null ||
      current === undefined ||
      (typeof current !== 'object' && typeof current !== 'function') ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      throw new Error(`参数引用路径不存在: ${ref}（段 ${segment}）`);
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** 解析单个 `$ref` / 条件引用字符串（导出供测试/复用） */
export function resolveStepOutputRef(
  ref: string,
  outputs: Record<string, unknown>,
  vars?: Record<string, unknown>
): unknown {
  const stepMatch = STEP_REF_PATTERN.exec(ref);
  if (stepMatch) {
    const stepId = stepMatch[1] ?? '';
    if (!Object.prototype.hasOwnProperty.call(outputs, stepId)) {
      throw new Error(
        `参数引用无法解析: ${ref}（步骤 ${stepId} 尚未产出结果）`
      );
    }
    return readPath(outputs[stepId], stepMatch[2], ref);
  }

  const varMatch = VAR_REF_PATTERN.exec(ref);
  if (varMatch && vars) {
    const name = varMatch[1] ?? '';
    if (Object.prototype.hasOwnProperty.call(vars, name)) {
      return readPath(vars[name], varMatch[2], ref);
    }
  }

  throw new Error(
    `参数引用格式非法: ${JSON.stringify(ref)}（应为 steps.<id>.output[.path] 或 item[.path]/index）`
  );
}

/**
 * 递归解析步骤参数中的 `$ref`（纯函数；无引用时原样返回浅拷贝值）。
 * @throws 引用格式非法 / 步骤未产出 / 路径不存在
 */
export function resolveTemplateStepParams<T>(
  value: T,
  outputs: Record<string, unknown>,
  vars?: Record<string, unknown>
): T {
  if (Array.isArray(value)) {
    return value.map((item) =>
      resolveTemplateStepParams(item, outputs, vars)
    ) as unknown as T;
  }
  if (isPlainObject(value)) {
    if (Object.prototype.hasOwnProperty.call(value, '$ref')) {
      const keys = Object.keys(value);
      if (keys.length !== 1 || typeof value.$ref !== 'string') {
        throw new Error(
          '参数引用对象必须且只能形如 { "$ref": "steps.<id>.output[.path]" }'
        );
      }
      return resolveStepOutputRef(value.$ref, outputs, vars) as T;
    }
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = resolveTemplateStepParams(val, outputs, vars);
    }
    return out as T;
  }
  return value;
}
