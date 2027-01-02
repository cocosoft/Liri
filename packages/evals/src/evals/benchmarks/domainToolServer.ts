// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * X2.1（2026-12-17，`.trae/specs/agent-benchmark-interop-20261216.md` §11）：
 * 评测领域工具的 **stdio MCP server**（评测侧，独立子进程）。
 *
 * 为什么需要它：官方 τ-bench / AgentDojo 的分值建立在「Agent 用**领域工具**改环境 → 判分看终态」上。
 * 评测沙箱里模型能调用工具的通道是 MCP（`$LIRI_HOME/mcp.json` → `MCPToolBridge`），因此这里把
 * 任务级的 `DomainToolDef[]` 暴露成一个最小 MCP server：
 *
 * - 传输：stdio + **行分隔 JSON-RPC 2.0**（MCP stdio 的既定形态，非 LSP 的 Content-Length）；
 * - 只实现 `initialize` / `ping` / `tools/list` / `tools/call`（最小可用面，不做 resources/prompts）；
 * - 写工具：按 `DomainToolDef.effect` **确定性**改状态文件（`domainState.ts`，与判分同一份实现）；
 * - 读工具：返回状态快照（`effect.collection` 存在时只返回该集合；带主键时只返回该记录）
 *   —— 对应官方"先查库拿参数再写"的那一步；
 * - 未声明的工具名 ⇒ `isError: true`（fail-closed，不静默成功）。
 *
 * 配置来源（env，由 `sandbox.ts` 注入；本文件不读任何全局状态）：
 * - `LIRI_EVAL_DOMAIN_TOOLS_SPEC`：工具规格 JSON 文件路径（`{ "tools": DomainToolDef[] }`）
 * - `LIRI_EVAL_DOMAIN_STATE_FILE`：状态文件绝对路径（`<workspace>/.eval/domain-state.json`）
 */

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import {
  applyDomainActions,
  canonicalJson,
  readDomainState,
  writeDomainState,
  type DomainAction,
  type DomainState,
} from '../domainState.js';
import type { DomainToolDef } from '../types.js';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

export const EVAL_DOMAIN_TOOLS_SPEC_ENV = 'LIRI_EVAL_DOMAIN_TOOLS_SPEC';
export const EVAL_DOMAIN_STATE_FILE_ENV = 'LIRI_EVAL_DOMAIN_STATE_FILE';
/** MCP server 名（工具注册名形如 `evaldomain__<tool>`，放行名单按该名书写） */
export const EVAL_DOMAIN_SERVER_NAME = 'evaldomain';

export interface DomainToolServerContext {
  tools: readonly DomainToolDef[];
  stateFile: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从 env 读规格与状态文件路径；缺失/非法 ⇒ 抛错（fail-closed：不提供任何工具） */
export function loadDomainToolSpec(
  env: Record<string, string | undefined> = readUtilEnvSnapshot()
): DomainToolServerContext {
  const specPath = env[EVAL_DOMAIN_TOOLS_SPEC_ENV];
  const stateFile = env[EVAL_DOMAIN_STATE_FILE_ENV];
  if (!specPath || !stateFile) {
    throw new Error(
      `缺少 ${EVAL_DOMAIN_TOOLS_SPEC_ENV} / ${EVAL_DOMAIN_STATE_FILE_ENV}（本 server 只由评测沙箱启动）`
    );
  }
  const raw: unknown = JSON.parse(readFileSync(specPath, 'utf-8'));
  if (!isRecord(raw) || !Array.isArray(raw.tools)) {
    throw new Error(`领域工具规格非法（需 { "tools": [...] }）：${specPath}`);
  }
  const tools: DomainToolDef[] = [];
  for (const [index, item] of raw.tools.entries()) {
    if (
      !isRecord(item) ||
      typeof item.name !== 'string' ||
      item.name.length === 0
    ) {
      throw new Error(`领域工具规格第 ${index + 1} 项缺少 name`);
    }
    if (item.mode !== 'read' && item.mode !== 'write') {
      throw new Error(`领域工具 ${item.name} 的 mode 必须是 read 或 write`);
    }
    tools.push(item as unknown as DomainToolDef);
  }
  return { tools, stateFile };
}

/**
 * X2.1（2026-12-17）：本次运行的**领域工具并集**（来自各任务的 `domainTools`）。
 *
 * 口径声明（如实）：daemon 的工具表在**启动时固定** ⇒ 只能给并集。同一 benchmark suite 的
 * 任务本来就共用一套领域工具（官方 tools.py 即如此），所以并集与官方一致；但**混跑多个
 * benchmark** 时各自的领域工具会互相可见（想按 task 隔离请用 `--fresh-per-task` 分次跑）。
 * 同名工具而定义不一致 ⇒ 抛错（fail-closed：不定哪个才是对的，就不启动）。
 *
 * 验收 33（2026-12-18）：等价判定按**规范化 JSON**（键序无关）比较 —— 同一份定义仅键序不同
 * 不算冲突（`JSON.stringify` 会因对象键序误判）；值/字段不同仍抛错，数组顺序仍承载语义。
 */
export function collectEvalDomainTools(
  tasks: readonly { domainTools?: readonly DomainToolDef[] }[]
): readonly DomainToolDef[] {
  const byName = new Map<string, DomainToolDef>();
  for (const task of tasks) {
    for (const tool of task.domainTools ?? []) {
      const existing = byName.get(tool.name);
      if (existing && canonicalJson(existing) !== canonicalJson(tool)) {
        throw new Error(
          `领域工具 ${tool.name} 在不同任务里定义不一致（无法合并为一张工具表）`
        );
      }
      if (!existing) byName.set(tool.name, tool);
    }
  }
  return [...byName.values()];
}

/** 读工具的返回视图：按 `effect.collection` 收窄（带主键 ⇒ 单条记录） */
function readToolView(
  def: DomainToolDef,
  args: Record<string, unknown>,
  state: DomainState
): unknown {
  const collection = def.effect?.collection;
  if (!collection) return state;
  const records = state.collections[collection] ?? {};
  const keyField = def.effect?.keyField ?? 'id';
  const key = args[keyField];
  if (typeof key === 'string' || typeof key === 'number') {
    const keyText = String(key);
    // 只看**自有属性**：否则 `__proto__` / `constructor` 会命中原型链（读到非状态数据）
    const record = Object.prototype.hasOwnProperty.call(records, keyText)
      ? records[keyText]
      : null;
    return {
      collection,
      [keyField]: keyText,
      record,
    };
  }
  return { collection, records };
}

type ToolCallResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/** `tools/call` 的唯一实现（读/写/错误三支；导出供单测直接调用） */
export function callDomainTool(
  ctx: DomainToolServerContext,
  name: string,
  rawArgs: unknown
): ToolCallResult {
  const def = ctx.tools.find((tool) => tool.name === name);
  if (!def) {
    return {
      content: [{ type: 'text', text: `未声明的领域工具：${name}` }],
      isError: true,
    };
  }
  const args = isRecord(rawArgs) ? rawArgs : {};
  let state: DomainState;
  try {
    state = readDomainState(ctx.stateFile);
  } catch (error) {
    // @ignore-catch: 状态文件损坏本身就是"调用失败"的证据 —— 回 isError 让模型看到原因，
    // 不升级为进程崩溃（那会让整个 MCP server 被判为掉线，问题更难定位）。
    return {
      content: [
        {
          type: 'text',
          text: `状态文件不可读：${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
  if (def.mode === 'read') {
    return {
      content: [
        { type: 'text', text: JSON.stringify(readToolView(def, args, state)) },
      ],
    };
  }
  const action: DomainAction = { name, arguments: args };
  const applied = applyDomainActions(ctx.tools, state, [action]);
  if (applied.error) {
    return { content: [{ type: 'text', text: applied.error }], isError: true };
  }
  writeDomainState(ctx.stateFile, applied.state);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: true, state: applied.state }),
      },
    ],
  };
}

function toMcpTool(def: DomainToolDef): Record<string, unknown> {
  return {
    name: def.name,
    ...(def.description ? { description: def.description } : {}),
    inputSchema: def.parameters ?? { type: 'object', properties: {} },
  };
}

/**
 * 处理一条 JSON-RPC 消息（纯函数，导出供单测）。
 *
 * 返回 `undefined` ⇒ 不回复（通知类消息，如 `notifications/initialized`）。
 */
export function handleDomainToolMessage(
  ctx: DomainToolServerContext,
  msg: Record<string, unknown>
): Record<string, unknown> | undefined {
  const id = msg.id;
  const method = typeof msg.method === 'string' ? msg.method : '';
  if (id === undefined || id === null) return undefined;
  const params = isRecord(msg.params) ? msg.params : {};
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  const fail = (code: number, message: string) => ({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
  switch (method) {
    case 'initialize':
      return ok({
        // 回显客户端请求的协议版本：SDK 客户端会校验自己支持的版本列表
        protocolVersion:
          typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'eval-domain', version: '1.0.0' },
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: ctx.tools.map(toMcpTool) });
    case 'tools/call':
      return ok(
        callDomainTool(
          ctx,
          typeof params.name === 'string' ? params.name : '',
          params.arguments
        )
      );
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

/**
 * 启动 stdio 服务（仅作为脚本入口被 `sandbox.ts` 启动时调用）。
 *
 * 验收 10（X2.1，2026-12-17）：**stdout 纯净** —— 它只允许出现 JSON-RPC 2.0 行（协议流）；
 * 任何诊断/异常信息一律走 `stderr`（`process.stderr.write`），否则会污染 MCP 客户端的
 * 行解析（客户端按行 `JSON.parse`，一行脏输出即协议流损坏）。
 */
export function startDomainToolStdioServer(): void {
  const ctx = loadDomainToolSpec();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const writeStderr = (message: string): void => {
    process.stderr.write(`[eval-domain] ${message}\n`);
  };
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // @ignore-catch: 非法行按 JSON-RPC 规范回 -32700（显式错误回复），不是静默吞错
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`
      );
      return;
    }
    if (!isRecord(parsed)) {
      writeStderr(`收到非对象 JSON 请求（已回 -32600）: ${text.slice(0, 120)}`);
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } })}\n`
      );
      return;
    }
    try {
      const reply = handleDomainToolMessage(ctx, parsed);
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    } catch (error) {
      // @ignore-catch: **不是吞错** —— 异常必须转成 JSON-RPC 错误帧回客户端（stdout 协议流），
      // 细节只写 stderr（不污染协议流）；不让单条消息的异常把 server 打死成"掉线"。
      const message = error instanceof Error ? error.message : String(error);
      writeStderr(`处理消息失败: ${message}`);
      const id = parsed.id ?? null;
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error' } })}\n`
      );
    }
  });
}

if (import.meta.main) {
  startDomainToolStdioServer();
}
