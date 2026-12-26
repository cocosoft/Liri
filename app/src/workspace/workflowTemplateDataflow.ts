/**
 * 工作流模板步骤参数数据流解析（2026-12-26，Phase 0 Task 0-2）
 *
 * 唯一引用语法（结构化，**不做字符串模板/eval**）：
 *   `{ "$ref": "steps.<stepId>.output" }`
 *   `{ "$ref": "steps.<stepId>.output.a.b.0.c" }`（点号路径，数组用数字下标）
 *
 * 语义：
 * - 仅当对象**恰好**是 `{ "$ref": string }` 时按引用解析；其余普通对象/数组递归解析其值；
 * - 引用步骤尚未产出、或路径不存在 ⇒ **抛错**（调用方按步骤失败处理，不静默降级）；
 * - 步骤 id 不含 `.`（模板步骤 id 约束）。
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

const REF_PATTERN = /^steps\.([^.]+)\.output(?:\.(.+))?$/;

/** 解析单个 `$ref` 字符串（导出供测试/复用） */
export function resolveStepOutputRef(
  ref: string,
  outputs: Record<string, unknown>
): unknown {
  const match = REF_PATTERN.exec(ref);
  if (!match) {
    throw new Error(
      `参数引用格式非法: ${JSON.stringify(ref)}（应为 steps.<id>.output[.path]）`
    );
  }
  const stepId = match[1] ?? '';
  const rawPath = match[2];
  if (!Object.prototype.hasOwnProperty.call(outputs, stepId)) {
    throw new Error(`参数引用无法解析: ${ref}（步骤 ${stepId} 尚未产出结果）`);
  }
  let current: unknown = outputs[stepId];
  if (!rawPath) return current;

  for (const segment of rawPath.split('.')) {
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

/**
 * 递归解析步骤参数中的 `$ref`（纯函数；无引用时原样返回浅拷贝值）。
 * @throws 引用格式非法 / 步骤未产出 / 路径不存在
 */
export function resolveTemplateStepParams<T>(
  value: T,
  outputs: Record<string, unknown>
): T {
  if (Array.isArray(value)) {
    return value.map((item) =>
      resolveTemplateStepParams(item, outputs)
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
      return resolveStepOutputRef(value.$ref, outputs) as T;
    }
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = resolveTemplateStepParams(val, outputs);
    }
    return out as T;
  }
  return value;
}
