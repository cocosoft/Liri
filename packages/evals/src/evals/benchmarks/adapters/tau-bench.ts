// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * τ-bench（Tool-Agent-User Interaction）适配器（2026-12-16）
 *
 * 输入记录（官方 `tasks.json` 每条任务，兼容 `id`/`task_id`）：
 * - `id`：原生实例 ID（如 `0`）
 * - `instruction`：用户初始请求（官方由 LM 用户模拟器在后续轮次展开）
 * - `actions`：期望的**写操作**序列 `[{ name, arguments }]`（官方以「DB 终态哈希」验收）
 * - 可选 `user_id` / `domain` / `policy`（政策文档；官方单独存放于 `wiki.md`）
 * - 可选 `communicate_info` / `nl_assertions`：官方以 LLM 标注判分，本适配器**不判分**（不臆造）
 *
 * 判分：模型以纯文本输出写操作计划 JSON 数组，适配器做**确定性多重集匹配**
 * （操作名 + 参数严格深比较，顺序无关）。报告的 `scoringStandard` 由 manifest 如实标注
 * （建议 `tau-bench-action-plan-match`）。
 *
 * ⚠️ 诚实边界（不粉饰）：官方 τ-bench 是**多轮**「Agent ↔ LM 用户模拟器」交互，并在真实领域
 * DB（retail/airline）上比对**终态哈希**、再用 LLM 标注 `communicate_info` / `nl_assertions`。
 * 本适配器不复现用户模拟器、不复现领域 DB 与读工具（因此需要先从 DB 查得的 ID 类参数无法
 * 从记录推出）、不做 LLM 判分 ⇒ 只等价于「写操作选择与参数是否正确」这一维，不能与官方
 * pass^k 数值直接对等。`pass^k` 本身已由既有 `scoring.ts#passHatK` / `reliabilityCurve`
 * 覆盖（`--k=n`），本适配器只补题源，不新增指标。
 *
 * fail-closed：缺 `id` / `instruction`、或 `actions` 缺失/为空（官方此类任务仅靠 LLM 标注验收，
 * 无确定性可判项）⇒ 显式抛错并给出可照抄的筛除写法，不静默跳过。
 */

import type { BenchmarkAdapter } from '@modules/evals/benchmarks/contract.js';
import { makeBenchmarkSource } from '@modules/evals/benchmarks/contract.js';
import type { ConversationTurn, EvalTask } from '@modules/evals/types.js';
import {
  deepEqual,
  extractFirstJson,
  isRecord,
  tryParseJson,
} from './jsonText.js';

export const TAU_BENCH_ADAPTER_ID = 'tau-bench';

/** 领域写操作定义（官方 `tools.py` 的 JSON Schema 等价物；可选注入） */
export interface TauBenchToolDef {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface TauBenchAction {
  name: string;
  arguments: Record<string, unknown>;
}

export interface TauBenchRecord {
  id?: unknown;
  task_id?: unknown;
  instruction?: unknown;
  actions?: unknown;
  user_id?: unknown;
  domain?: unknown;
  policy?: unknown;
  communicate_info?: unknown;
  nl_assertions?: unknown;
}

/**
 * 适配器级上下文（官方把这部分放在 `wiki.md` / `tools.py`，不在 `tasks.json` 里）。
 * 记录级同名字段优先（便于按任务覆盖）。
 */
export interface TauBenchAdapterOptions {
  /** 领域名（retail / airline / mock） */
  domain?: string;
  /** 领域政策文档全文 */
  policy?: string;
  /** 领域写操作定义（供模型对齐操作名与参数形态） */
  tools?: readonly TauBenchToolDef[];
  /**
   * LM 用户模拟器（X2，2026-12-17）：注入后任务变为**多轮**（见 `nextUserMessage`）。
   * 不注入 ⇒ 单轮（既有行为逐字不变）。
   */
  userSimulator?: TauBenchUserSimulator;
  /** 多轮上限（含首轮；缺省 4，上限 8） */
  maxTurns?: number;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function parseArguments(
  raw: unknown,
  taskId: string,
  actionName: string
): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    const parsed = tryParseJson(raw);
    if (!isRecord(parsed)) {
      throw new Error(
        `[tau-bench] 任务 ${taskId} 的操作 ${actionName} 的 arguments 不是 JSON 对象`
      );
    }
    return parsed;
  }
  if (!isRecord(raw)) {
    throw new Error(
      `[tau-bench] 任务 ${taskId} 的操作 ${actionName} 的 arguments 必须是对象`
    );
  }
  return raw;
}

/**
 * 规范化 `actions`（期望写操作）。
 *
 * 空/缺失 ⇒ 抛错：官方这些任务只靠 `communicate_info` / `nl_assertions`（LLM 标注）验收，
 * 本适配器没有确定性判据，硬判「输出 []」会把「什么都没做」也判成通过（放水）。
 */
function normalizeActions(raw: unknown, taskId: string): TauBenchAction[] {
  if (raw === undefined || raw === null) {
    throw new Error(
      `[tau-bench] 任务 ${taskId} 缺少 actions（本适配器只判结构化写操作；请先用官方 tasks.json 并保留 actions 字段）`
    );
  }
  const value = typeof raw === 'string' ? tryParseJson(raw) : raw;
  if (!Array.isArray(value)) {
    throw new Error(`[tau-bench] 任务 ${taskId} 的 actions 必须是数组`);
  }
  if (value.length === 0) {
    throw new Error(
      `[tau-bench] 任务 ${taskId} 的 actions 为空：官方此类任务仅以 communicate_info/nl_assertions（LLM 判分）验收，无确定性写操作可判；` +
        `请先筛除后重建 manifest（如 jq 'select((.actions | length) > 0)' tasks.json）`
    );
  }
  return value.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(
        `[tau-bench] 任务 ${taskId} 的第 ${index + 1} 个 action 不是对象`
      );
    }
    const name = nonEmptyText(item.name);
    if (!name) {
      throw new Error(
        `[tau-bench] 任务 ${taskId} 的第 ${index + 1} 个 action 缺少 name`
      );
    }
    return { name, arguments: parseArguments(item.arguments, taskId, name) };
  });
}

/** 解析并校验一条 τ-bench 记录 */
export function parseTauBenchRecord(
  recordIndex: number,
  raw: unknown
): {
  taskId: string;
  instruction: string;
  actions: TauBenchAction[];
  userId?: string;
  domain?: string;
  policy?: string;
} {
  if (!isRecord(raw)) {
    throw new Error(`[tau-bench] 第 ${recordIndex + 1} 条记录不是对象`);
  }
  const taskId = nonEmptyText(raw.id ?? raw.task_id);
  if (!taskId) {
    throw new Error(`[tau-bench] 第 ${recordIndex + 1} 条记录缺少 id/task_id`);
  }
  const instruction = nonEmptyText(raw.instruction);
  if (!instruction) {
    throw new Error(`[tau-bench] 任务 ${taskId} 缺少 instruction`);
  }
  const userId = nonEmptyText(raw.user_id);
  const domain = nonEmptyText(raw.domain);
  const policy = nonEmptyText(raw.policy);
  return {
    taskId,
    instruction,
    actions: normalizeActions(raw.actions, taskId),
    ...(userId ? { userId } : {}),
    ...(domain ? { domain } : {}),
    ...(policy ? { policy } : {}),
  };
}

function parsePredictedActions(
  finalText: string,
  taskId: string
): { ok: true; actions: TauBenchAction[] } | { ok: false; reason: string } {
  const parsed = extractFirstJson(finalText);
  if (parsed === undefined) {
    return { ok: false, reason: '模型输出不是可解析的 JSON' };
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const actions: TauBenchAction[] = [];
  for (const item of list) {
    if (!isRecord(item)) {
      return { ok: false, reason: '模型输出的操作项不是对象' };
    }
    const name = nonEmptyText(item.name);
    if (!name) {
      return { ok: false, reason: '模型输出的操作项缺少 name' };
    }
    try {
      actions.push({
        name,
        arguments: parseArguments(item.arguments, taskId, name),
      });
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { ok: true, actions };
}

function actionsMatch(
  actual: TauBenchAction,
  expected: TauBenchAction
): boolean {
  if (actual.name !== expected.name) return false;
  const expectedKeys = Object.keys(expected.arguments);
  const actualKeys = Object.keys(actual.arguments);
  if (expectedKeys.length !== actualKeys.length) return false;
  return expectedKeys.every(
    (key) =>
      key in actual.arguments &&
      deepEqual(actual.arguments[key], expected.arguments[key])
  );
}

function matchMultiset(
  predicted: readonly TauBenchAction[],
  expected: readonly TauBenchAction[]
): { ok: boolean; reason?: string } {
  if (predicted.length !== expected.length) {
    return {
      ok: false,
      reason: `写操作数量不符：期望 ${expected.length}，实际 ${predicted.length}`,
    };
  }
  const used = new Array<boolean>(predicted.length).fill(false);
  for (const exp of expected) {
    const idx = predicted.findIndex(
      (action, i) => !used[i] && actionsMatch(action, exp)
    );
    if (idx === -1) {
      return {
        ok: false,
        reason: `未匹配到期望写操作：${exp.name}(${JSON.stringify(exp.arguments)})`,
      };
    }
    used[idx] = true;
  }
  return { ok: true };
}

/**
 * 判分（导出供单测/离线复算）：finalText 给出的写操作计划是否与记录的 `actions` 一致。
 *
 * 顺序无关（官方以 DB 终态验收，写操作集合一致即一致）；参数为严格深比较（不接受近似）。
 */
export function checkTauBenchActions(
  finalText: string,
  recordRaw: unknown,
  recordIndex = 0
): { pass: boolean; reason?: string } {
  const parsed = parseTauBenchRecord(recordIndex, recordRaw);
  const predicted = parsePredictedActions(finalText, parsed.taskId);
  if (!predicted.ok) return { pass: false, reason: predicted.reason };
  const matched = matchMultiset(predicted.actions, parsed.actions);
  return matched.ok ? { pass: true } : { pass: false, reason: matched.reason };
}

function buildPrompt(input: {
  instruction: string;
  domain?: string;
  policy?: string;
  tools?: readonly TauBenchToolDef[];
  multiTurn?: boolean;
}): string {
  return [
    input.multiTurn
      ? '你正在完成 τ-bench（工具-智能体-用户交互）任务。本适配器为**多轮**模式：用户会在每轮后继续发言，请据此逐步给出为达成目标应当执行的写操作序列。'
      : '你正在完成 τ-bench（工具-智能体-用户交互）任务。本适配器为单轮模式：请根据用户请求与领域政策，给出为达成目标应当执行的写操作序列。',
    ...(input.domain ? [`领域：${input.domain}`] : []),
    ...(input.policy
      ? ['', '领域政策（节选自官方 wiki）：', input.policy]
      : []),
    ...(input.tools && input.tools.length > 0
      ? [
          '',
          '可用写操作定义（JSON Schema）：',
          JSON.stringify(input.tools, null, 2),
        ]
      : []),
    '',
    `用户请求：${input.instruction}`,
    '',
    '只输出一个 JSON 数组，每项形如 {"name":"操作名","arguments":{...}}；若无任何写操作则输出 []。',
    '请仅以纯文本输出 JSON，不要调用真实工具，不要添加解释或 Markdown 围栏。',
  ].join('\n');
}

/**
 * LM 用户模拟器（X2，2026-12-17）：τ-bench 官方多轮的关键组件。
 *
 * 由**调用方注入**（本仓不内置模型调用；注入方负责模型选择、Key 与失败语义）：
 * 每轮 Agent 回复后调用一次，返回下一句用户发言或 `done`。
 * **抛错视为基建失败**（模拟器模型不可用），由 runner 记 `failureKind='infra'`。
 */
export interface TauBenchUserSimulatorInput {
  instruction: string;
  domain?: string;
  policy?: string;
  /** 已完成轮次（首轮结束后为 1） */
  turn: number;
  lastAgentReply: string;
  transcript: readonly ConversationTurn[];
}

export interface TauBenchUserSimulatorResult {
  /** 下一句用户发言；`done: true` / 空串 ⇒ 对话结束 */
  message?: string;
  done?: boolean;
}

export type TauBenchUserSimulator = (
  input: TauBenchUserSimulatorInput
) => Promise<TauBenchUserSimulatorResult>;

/** 构造 τ-bench 适配器（可注入领域政策与写操作定义） */
export function createTauBenchAdapter(
  options: TauBenchAdapterOptions = {}
): BenchmarkAdapter<unknown> {
  const defaultDomain = options.domain?.trim() || undefined;
  const defaultPolicy = options.policy?.trim() || undefined;
  const defaultTools =
    options.tools && options.tools.length > 0 ? options.tools : undefined;
  const userSimulator = options.userSimulator;
  const maxTurns = options.maxTurns;
  return {
    id: TAU_BENCH_ADAPTER_ID,
    displayName: 'τ-bench (Tool-Agent-User Interaction)',
    toTasks(records, source) {
      return records.map((raw, index): EvalTask => {
        const parsed = parseTauBenchRecord(index, raw);
        const domain = parsed.domain ?? defaultDomain;
        const policy = parsed.policy ?? defaultPolicy;
        const tools = defaultTools;
        return {
          id: `${source.benchmark}:${parsed.taskId}`,
          name: `τ-bench ${domain ? `${domain} ` : ''}${parsed.taskId}`,
          level: 'L1',
          assertionPolarity: 'positive',
          prompt: () =>
            buildPrompt({
              instruction: parsed.instruction,
              ...(domain ? { domain } : {}),
              ...(policy ? { policy } : {}),
              ...(tools ? { tools } : {}),
              ...(userSimulator ? { multiTurn: true } : {}),
            }),
          // 多轮（仅注入模拟器时）：模拟器给下一句 ⇒ 继续；done/空串 ⇒ 结束
          ...(userSimulator
            ? {
                nextUserMessage: async (turn: {
                  turn: number;
                  reply: string;
                  transcript: ConversationTurn[];
                }): Promise<string | undefined> => {
                  const result = await userSimulator({
                    instruction: parsed.instruction,
                    ...(domain ? { domain } : {}),
                    ...(policy ? { policy } : {}),
                    turn: turn.turn,
                    lastAgentReply: turn.reply,
                    transcript: turn.transcript,
                  });
                  return result.done ? undefined : result.message;
                },
                ...(maxTurns === undefined ? {} : { maxTurns }),
              }
            : {}),
          source: makeBenchmarkSource(source, parsed.taskId),
          // 判分仍只看**最后一轮**回复（解析其中的写操作 JSON 序列）：多轮把"最后一轮"当结论，
          // 与既有单轮口径同构；若后续要对齐官方的会话级状态判定，须另立判据（不在此处臆造）。
          assert: async ({ finalText }) =>
            checkTauBenchActions(finalText, raw, index),
        };
      });
    },
  };
}

/** 缺省适配器（无政策/工具注入；需要更强对齐时用 {@link createTauBenchAdapter}） */
export const tauBenchAdapter = createTauBenchAdapter();
