/**
 * Zod schema → JSON Schema（**按版本分流**，2026-11-30，用户裁定引入）
 *
 * 为什么需要它：仓库里的 `@openliri/infra/utils/zodToJsonSchema` **只支持 Zod v4**
 * （内部是 `zod/v4#toJSONSchema`）；而本仓存量工具的 `inputSchema` 多为 **Zod v3** 对象，
 * 直接喂给 v4 转换器会抛 `TypeError: … schema._zod.def`。
 *
 * 为什么放在 **app 层**：v3 转换依赖 `zod-to-json-schema`，该依赖声明在 `app/package.json`
 * （`packages/infra` 不在其模块解析路径上）。
 *
 * **当前调用点（如实）**：MCP `tools/list` 已改走 `ToolRegistry.getToolSchemas()`
 * 的同源投影（见 `entrypoints/mcpToolList.ts`），**不依赖本工具**；本工具提供
 * "任意 v3/v4 schema → JSON Schema" 的通用能力，供后续需要直接转换 zod 的消费方使用。
 *
 * 分流判据：Zod v4 实例带内部标记 `_zod`，v3 只有 `_def`。
 */
import { zodToJsonSchema as convertV3 } from 'zod-to-json-schema';
import { toJSONSchema } from 'zod/v4';

/** 同一 schema 引用复用结果（工具面/参数面会被反复序列化） */
const cache = new WeakMap<object, Record<string, unknown>>();

/**
 * 把 Zod v3 / v4 schema 转成 JSON Schema。
 *
 * @param schema Zod schema 实例；`null`/`undefined`/非对象 ⇒ 返回最小 `{ type: 'object' }`
 * @returns JSON Schema（v3 产物内联展开，不含 `$ref`）
 */
export function zodSchemaToJsonSchema(
  schema: unknown
): Record<string, unknown> {
  if (schema === null || typeof schema !== 'object') return { type: 'object' };
  const key = schema as object;
  const hit = cache.get(key);
  if (hit) return hit;

  const isV4 = '_zod' in (schema as Record<string, unknown>);
  const json = isV4
    ? (toJSONSchema(schema as never) as Record<string, unknown>)
    : (convertV3(schema as never, {
        target: 'jsonSchema7',
        // 内联而非 $ref：消费方（MCP 客户端等）未必解析 definitions
        $refStrategy: 'none',
      }) as Record<string, unknown>);

  cache.set(key, json);
  return json;
}
