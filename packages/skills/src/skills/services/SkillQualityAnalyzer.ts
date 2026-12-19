// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';

/**
 * SkillQualityAnalyzer（P1-2 续，2026-12-08）
 *
 * 从**会话事件流**（单一事实源）派生每技能的质量读数：
 * 平均工具调用数、工具成功率、返工次数。
 *
 * 归因规则（窗口 = 一次 skill 执行 → 下一条 user/message 或会话结束）：
 * - 仅 `skill` 工具且 `op` 缺省/为 `run` 计入执行（`view` / `list` 不计）；
 * - 窗口内其余 `assistant/tool_call` 归因给该技能，`tool/result.isError` 决定成功/失败；
 * - 返工 = 窗口内同一「工具名 + 参数」重复出现（含失败后重试）；
 * - 验收（2026-12-08）：`doc-workflow` / `office-generate` 要求窗口内出现
 *   `office-verify` / `pdf` / `soffice|officecli|pdfinfo|pdftoppm` 等验收动作，
 *   否则记 `verification='missing'`（按技能汇总为 `unverifiedCount`）。
 *
 * 事件名/字段按 `LiriEventType` 的结构契约读取，但**不导入** session 类型，
 * 保持 skills 包不反向依赖会话层（R00-001）。
 */

/** 分析输入的最小事件形状（结构兼容 `LiriEvent`） */
export interface SkillQualityEvent {
  type: string;
  data?: unknown;
}

/** 单次技能执行的质量读数 */
export interface SkillInvocationQuality {
  skillName: string;
  /** 归因窗口内的工具调用数（不含本次 skill 调用） */
  toolCallCount: number;
  /** 已拿到结果（成功或失败）的工具调用数 */
  toolCompletedCount: number;
  toolFailureCount: number;
  /** 工具成功率（0–1）；无已完成调用 ⇒ null（不伪造 0） */
  toolSuccessRate: number | null;
  /** 返工次数：同一「工具名 + 参数」在窗口内重复出现 */
  reworkCount: number;
  /**
   * 验收状态（2026-12-08，P1-2 验收项）：
   * - `ran`：窗口内执行了验收（office-verify / pdf / soffice 等）；
   * - `missing`：技能要求产出验收（doc-workflow / office-generate）但窗口内未执行；
   * - `n/a`：该技能不要求验收。
   */
  verification: 'ran' | 'missing' | 'n/a';
  /**
   * 触发方式：`run` = 正式执行；`view` = 只读取技能流程后按其执行
   * （仅要求验收的技能会被 view 触发，避免把普通浏览计入执行）。
   */
  trigger: 'run' | 'view';
}

/** 按技能聚合的质量读数 */
export interface SkillAggregateQuality {
  skillName: string;
  invocationCount: number;
  /** 每次执行的平均工具调用数（保留 1 位小数） */
  avgToolCalls: number;
  /** 总体工具成功率（0–1）；无已完成调用 ⇒ null */
  toolSuccessRate: number | null;
  reworkCount: number;
  /** 产出未过验收的执行次数（仅对要求验收的技能累计） */
  unverifiedCount: number;
}

/** 单会话的技能质量报告 */
export interface SkillSessionQuality {
  sessionId: string;
  invocations: SkillInvocationQuality[];
  bySkill: SkillAggregateQuality[];
}

interface CallRecord {
  toolCallId: string;
  name: string;
  argsKey: string;
  completed: boolean;
  failed: boolean;
  /** 是否属于「验收」动作（2026-12-08） */
  isVerification: boolean;
}

interface AttributionWindow {
  skillName: string;
  trigger: 'run' | 'view';
  calls: CallRecord[];
}

// 与 tool-agent 的 SKILL_TOOL_NAME 同值但**不同名**：skills 包不反向依赖 tool-agent
//（前者是后者的依赖），且 lint:consts 的同名常量棘轮不允许跨包重名。
const SKILL_RUN_TOOL = TOOL_NAME_CONSTANTS.skill;
const EVENT_USER_MESSAGE = 'user/message';
const EVENT_TOOL_CALL = 'assistant/tool_call';
const EVENT_TOOL_RESULT = 'tool/result';

/** 要求「产出必须过验收」的技能（见各技能 prompt 的收尾步骤） */
const VERIFICATION_REQUIRED_SKILLS: ReadonlySet<string> = new Set([
  'doc-workflow',
  'office-generate',
  'office-docx',
  'office-xlsx',
  'office-pptx',
]);

/** 验收技能名（doc-workflow 阶段④ / office-generate 收尾都指向它） */
const OFFICE_VERIFY_SKILL = 'office-verify';

/** 2026-12-19 Phase 2：验收可用真实工具（模块工具不在 TOOL_NAME_CONSTANTS） */
const DOC_INSPECT_TOOL = 'doc_inspect';
const DOCUMENT_RENDER_TOOL = 'document_render';

/** 验收命令指纹（office-verify 的 bash fallback：soffice / officecli / pdfinfo / pdftoppm） */
const VERIFICATION_COMMAND_RE = /\b(soffice|officecli|pdfinfo|pdftoppm)\b/i;

/**
 * 判断一次工具调用是否属于「验收」（2026-12-08；2026-12-19 接入真实工具）。
 *
 * 覆盖六种真实形态：
 * - `skill` 调用 `office-verify`（view/run 都算 —— 模型常先读技能再执行其步骤）；
 * - `doc_inspect`（跨格式结构/页数概览）；
 * - `document_render`（页面渲染抽查）；
 * - `pdf` 工具；
 * - `file_convert` 且 `target_format` 为 `pdf`/`xlsx`（PDF 导出校验 / 公式重算校验）；
 * - `bash` / `powershell` 命中 soffice / officecli / pdfinfo / pdftoppm（fallback）。
 */
function isVerificationCall(toolName: string, rawArgs: unknown): boolean {
  if (toolName === SKILL_RUN_TOOL) {
    const args = asRecord(rawArgs);
    return args?.['name'] === OFFICE_VERIFY_SKILL;
  }
  if (
    toolName === DOC_INSPECT_TOOL ||
    toolName === DOCUMENT_RENDER_TOOL ||
    toolName === TOOL_NAME_CONSTANTS.pdf
  ) {
    return true;
  }
  if (toolName === TOOL_NAME_CONSTANTS.file_convert) {
    const args = asRecord(rawArgs);
    const target = args?.['target_format'];
    return target === 'pdf' || target === 'xlsx';
  }
  if (
    toolName === TOOL_NAME_CONSTANTS.bash ||
    toolName === TOOL_NAME_CONSTANTS.powershell
  ) {
    const args = asRecord(rawArgs);
    const command =
      typeof args?.['command'] === 'string' ? args['command'] : '';
    return VERIFICATION_COMMAND_RE.test(command);
  }
  return false;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 识别一次真实的技能执行，返回技能名；非执行（`view`/`list`/非 skill 工具）返回 null。
 * 导出仅供门禁用例断言。
 */
export function readSkillRunName(
  toolName: string,
  rawArgs: unknown
): string | null {
  if (toolName !== SKILL_RUN_TOOL) return null;
  const args = asRecord(rawArgs);
  if (!args) return null;
  const op = typeof args.op === 'string' ? args.op : 'run';
  if (op !== 'run') return null;
  return typeof args.name === 'string' && args.name.length > 0
    ? args.name
    : null;
}

/**
 * 识别「要求验收的技能被以 view 方式使用」。
 *
 * 真机（2026-12-08）：模型常 `skill(op=view, name=office-generate)` 读取流程后
 * 直接调用 `doc_generate`，不再 `op=run`。若只认 run，这类产出永远不会进入质量读数，
 * 「未过验收」也就无从识别。此处仅对要求验收的技能开放 view 起始，普通浏览不计入执行。
 */
function readWorkflowViewName(
  toolName: string,
  rawArgs: unknown
): string | null {
  if (toolName !== SKILL_RUN_TOOL) return null;
  const args = asRecord(rawArgs);
  if (!args) return null;
  const op = typeof args['op'] === 'string' ? args['op'] : 'run';
  if (op !== 'view') return null;
  const name = typeof args['name'] === 'string' ? args['name'] : '';
  return VERIFICATION_REQUIRED_SKILLS.has(name) ? name : null;
}

/** 参数指纹：用于识别窗口内的重复调用（失败后重试也计入返工） */
function argsFingerprint(args: unknown): string {
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return '';
  }
}

function finalizeWindow(
  window: AttributionWindow,
  out: SkillInvocationQuality[]
): void {
  const completed = window.calls.filter((call) => call.completed);
  const failures = completed.filter((call) => call.failed).length;

  const seen = new Set<string>();
  let reworkCount = 0;
  for (const call of window.calls) {
    const key = `${call.name}\u0000${call.argsKey}`;
    if (seen.has(key)) {
      reworkCount += 1;
    } else {
      seen.add(key);
    }
  }

  const requiresVerification = VERIFICATION_REQUIRED_SKILLS.has(
    window.skillName
  );
  const verification: SkillInvocationQuality['verification'] =
    !requiresVerification
      ? 'n/a'
      : window.calls.some((call) => call.isVerification)
        ? 'ran'
        : 'missing';

  out.push({
    skillName: window.skillName,
    toolCallCount: window.calls.length,
    toolCompletedCount: completed.length,
    toolFailureCount: failures,
    toolSuccessRate:
      completed.length > 0 ? 1 - failures / completed.length : null,
    reworkCount,
    verification,
    trigger: window.trigger,
  });
}

function aggregateBySkill(
  invocations: readonly SkillInvocationQuality[]
): SkillAggregateQuality[] {
  const acc = new Map<
    string,
    {
      invocationCount: number;
      calls: number;
      completed: number;
      failures: number;
      rework: number;
      unverified: number;
    }
  >();

  for (const invocation of invocations) {
    const item = acc.get(invocation.skillName) ?? {
      invocationCount: 0,
      calls: 0,
      completed: 0,
      failures: 0,
      rework: 0,
      unverified: 0,
    };
    item.invocationCount += 1;
    item.calls += invocation.toolCallCount;
    item.completed += invocation.toolCompletedCount;
    item.failures += invocation.toolFailureCount;
    item.rework += invocation.reworkCount;
    if (invocation.verification === 'missing') item.unverified += 1;
    acc.set(invocation.skillName, item);
  }

  return [...acc.entries()]
    .map(([skillName, item]) => ({
      skillName,
      invocationCount: item.invocationCount,
      avgToolCalls: Math.round((item.calls / item.invocationCount) * 10) / 10,
      toolSuccessRate:
        item.completed > 0 ? 1 - item.failures / item.completed : null,
      reworkCount: item.rework,
      unverifiedCount: item.unverified,
    }))
    .sort((a, b) => a.skillName.localeCompare(b.skillName));
}

/**
 * 分析一个会话事件流，得到每技能的质量读数。
 * @param sessionId 会话 ID（仅回填报告）
 * @param events 事件流（须包含 user/message、assistant/tool_call、tool/result）
 */
export function analyzeSkillSessionQuality(
  sessionId: string,
  events: readonly SkillQualityEvent[]
): SkillSessionQuality {
  const invocations: SkillInvocationQuality[] = [];
  let window: AttributionWindow | null = null;

  const closeWindow = (): void => {
    if (window) {
      finalizeWindow(window, invocations);
      window = null;
    }
  };

  for (const event of events) {
    const data = asRecord(event.data) ?? {};

    if (event.type === EVENT_USER_MESSAGE) {
      closeWindow();
      continue;
    }

    if (event.type === EVENT_TOOL_CALL) {
      const toolName = typeof data.name === 'string' ? data.name : '';
      const skillName = readSkillRunName(toolName, data.args);
      if (skillName) {
        closeWindow();
        window = { skillName, trigger: 'run', calls: [] };
        continue;
      }
      // 2026-12-08：要求验收的技能常以 view 使用；无活动窗口时以 view 起始归因
      const viewedWorkflow = readWorkflowViewName(toolName, data.args);
      if (viewedWorkflow && !window) {
        window = { skillName: viewedWorkflow, trigger: 'view', calls: [] };
        continue;
      }
      const toolCallId =
        typeof data.toolCallId === 'string' ? data.toolCallId : '';
      if (window && toolCallId) {
        window.calls.push({
          toolCallId,
          name: toolName,
          argsKey: argsFingerprint(data.args),
          completed: false,
          failed: false,
          isVerification: isVerificationCall(toolName, data.args),
        });
      }
      continue;
    }

    if (event.type === EVENT_TOOL_RESULT && window) {
      const toolCallId =
        typeof data.toolCallId === 'string' ? data.toolCallId : '';
      const call = window.calls.find((item) => item.toolCallId === toolCallId);
      if (call) {
        call.completed = true;
        call.failed = data.isError === true;
      }
    }
  }

  closeWindow();

  return { sessionId, invocations, bySkill: aggregateBySkill(invocations) };
}
