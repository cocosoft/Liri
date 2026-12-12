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

/**
 * SkillRun 工具（P2 阶段 2，2026-12-08）
 *
 * 在**平台沙箱**内执行可执行技能包（`~/.pyapp/skills-executable/<name>/skill.json`）的入口脚本。
 *
 * 治理边界（缺一不可）：
 * - 默认关闭：`EXECUTABLE_SKILLS=false` 时工具不注册，执行入口也会二次校验；
 * - 风险档 `shell`：`sandboxLevel='execution'` ⇒ 走与 `bash`/`code_run` 同一审批链；
 * - 只执行**已通过清单校验**的包（`loadExecutableSkillPacks`），且 cwd 固定为包根目录；
 * - 复用 REPL 的三平台沙箱 spawn 规划（Landlock / Seatbelt / Windows Low IL）；
 * - 环境变量白名单（不继承宿主 `.env`），stdout/stderr 截断，超时强杀。
 */

import { spawn } from 'node:child_process';
import { z } from 'zod';
import { BaseTool } from '@openliri/tool-base';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import { feature } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import {
  planReplSandboxSpawn,
  type ReplSandboxPlan,
} from '@openliri/tool-code';
import type {
  ToolParam,
  ToolResult,
  ToolUseContext,
  ToolValidationResult,
  ToolFailureKind,
} from '@openliri/infra/utils/toolContract';
import {
  ErrorLevel,
  ToolExecutionStatus,
  warnErrorLevelDeprecated,
} from '@openliri/infra/utils/toolContract/ToolResult';

// §7-D5（2026-12-12）：`errorLevel` 已废弃（失败归因唯一事实源 = failureKind）；观察期后迁移
warnErrorLevelDeprecated('tool-agent/SkillRunTool');
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import { loadExecutableSkillPacks } from '@modules/skills';
import type { ExecutableSkillPacksResult } from '@modules/skills';
import {
  SKILL_RUN_DEFAULT_TIMEOUT_MS,
  SKILL_RUN_MAX_OUTPUT_CHARS,
  SKILL_RUN_MAX_TIMEOUT_MS,
} from './defaults';

const logger = getLogger('tools:SkillRunTool');

/** 允许透传给子进程的环境变量（不继承宿主 `.env` 等敏感变量） */
const ENV_ALLOWLIST = [
  'PATH',
  'SystemRoot',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'SHELL',
] as const;

const SkillRunInputSchema = z.strictObject({
  name: z.string().min(1, '技能包名称不能为空'),
  args: z.record(z.unknown()).optional(),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(SKILL_RUN_MAX_TIMEOUT_MS)
    .optional(),
});

export interface SkillRunInput {
  name: string;
  args?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface SkillRunResult {
  skill: string;
  version: string;
  runtime: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  sandboxMode: string;
  sandboxWarning?: string;
  durationMs: number;
}

interface ProcessOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

function failure(
  message: string,
  failureKind: ToolFailureKind,
  errorLevel: ErrorLevel = ErrorLevel.RECOVERABLE
): ToolResult<SkillRunResult> {
  return {
    status: ToolExecutionStatus.FAILURE,
    error: message,
    output: message,
    failureKind,
    errorLevel,
    newMessages: [{ role: 'system', content: `Error: ${message}` }],
  };
}

/** 构造子进程环境（白名单 + 本次技能上下文） */
export function buildSkillRunEnv(
  skillName: string,
  skillRoot: string,
  args: Record<string, unknown>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.LIRI_SKILL_NAME = skillName;
  env.LIRI_SKILL_ROOT = skillRoot;
  env.LIRI_SKILL_ARGS = JSON.stringify(args);
  return env;
}

/** 拼接输出并截断（防止大输出塞爆上下文） */
function appendCapped(
  current: string,
  chunk: Buffer
): { text: string; truncated: boolean } {
  if (current.length >= SKILL_RUN_MAX_OUTPUT_CHARS) {
    return { text: current, truncated: true };
  }
  const next = current + chunk.toString('utf-8');
  return next.length > SKILL_RUN_MAX_OUTPUT_CHARS
    ? { text: next.slice(0, SKILL_RUN_MAX_OUTPUT_CHARS), truncated: true }
    : { text: next, truncated: false };
}

/** 按沙箱计划执行一次子进程（超时强杀） */
export function runPlannedProcess(
  plan: ReplSandboxPlan,
  cwd: string,
  timeoutMs: number
): Promise<ProcessOutcome> {
  return new Promise<ProcessOutcome>((resolve, reject) => {
    const child = spawn(plan.command, plan.args, {
      cwd,
      env: plan.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      const next = appendCapped(stdout, chunk);
      stdout = next.text;
      truncated = truncated || next.truncated;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const next = appendCapped(stderr, chunk);
      stderr = next.text;
      truncated = truncated || next.truncated;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, truncated, timedOut });
    });
  });
}

export class SkillRunTool extends BaseTool<SkillRunInput, SkillRunResult> {
  /**
   * 包清单加载器（可注入：用例注入临时目录，生产用默认目录）。
   */
  constructor(
    private readonly loadPacks: () => ExecutableSkillPacksResult = loadExecutableSkillPacks
  ) {
    super();
  }

  name = TOOL_NAME_CONSTANTS.skill_run;
  description =
    '在平台沙箱内执行已登记的可执行技能包（~/.pyapp/skills-executable/<name>/skill.json）。默认关闭（EXECUTABLE_SKILLS=false）；启用后每次调用仍需审批。';
  override outputJsonSchema = {
    type: 'object' as const,
    properties: {
      skill: { type: 'string' },
      version: { type: 'string' },
      runtime: { type: 'string' },
      exitCode: { type: 'number' },
      stdout: { type: 'string' },
      stderr: { type: 'string' },
      truncated: { type: 'boolean' },
      timedOut: { type: 'boolean' },
      sandboxMode: { type: 'string' },
      sandboxWarning: { type: 'string' },
      durationMs: { type: 'number' },
    },
    required: [
      'skill',
      'version',
      'runtime',
      'exitCode',
      'stdout',
      'stderr',
      'truncated',
      'timedOut',
      'sandboxMode',
      'durationMs',
    ],
  };

  override tags = [ToolTag.CODE];
  /** 与 bash / code_run 同档：`execution` ⇒ 派生 `shell` 风险 + 审批 */
  override sandboxLevel = 'execution' as const;
  override maxResultSizeChars = SKILL_RUN_MAX_OUTPUT_CHARS;
  override shouldDefer = true;
  override searchHint =
    'Run a registered executable skill pack inside the sandbox';

  params: ToolParam[] = [
    {
      name: 'name',
      type: 'string',
      description: '技能包名称（对应 skills-executable 下的 skill.json name）',
      required: true,
      default: '',
    },
    {
      name: 'args',
      type: 'object',
      description:
        '传给入口脚本的参数对象（以 LIRI_SKILL_ARGS 环境变量提供 JSON）',
      required: false,
      default: {},
    },
    {
      name: 'timeoutMs',
      type: 'number',
      description: '超时时间（毫秒，默认 120000，最大 600000）',
      required: false,
      default: SKILL_RUN_DEFAULT_TIMEOUT_MS,
    },
  ];

  override validateInput(input: unknown): ToolValidationResult {
    const parsed = SkillRunInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        result: false,
        message: `SkillRun 输入验证失败: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      };
    }
    return { result: true };
  }

  async execute(
    input: SkillRunInput,
    _context?: ToolUseContext
  ): Promise<ToolResult<SkillRunResult>> {
    if (!feature('EXECUTABLE_SKILLS')) {
      return failure(
        '可执行技能包已关闭（EXECUTABLE_SKILLS=false）。请先显式开启该开关。',
        'env_unavailable'
      );
    }

    const { packs, invalid } = this.loadPacks();
    const pack = packs.find((item) => item.name === input.name);
    if (!pack) {
      const known = packs.map((item) => item.name).join(', ') || '（无）';
      const broken = invalid.map((item) => item.pack).join(', ');
      return failure(
        `未找到可执行技能包 '${input.name}'。已就绪：${known}${broken ? `；校验失败：${broken}` : ''}`,
        'not_found'
      );
    }

    const args = input.args ?? {};
    const timeoutMs = input.timeoutMs ?? SKILL_RUN_DEFAULT_TIMEOUT_MS;
    const env = buildSkillRunEnv(pack.name, pack.rootPath, args);
    const startedAt = Date.now();

    let plan: ReplSandboxPlan;
    try {
      plan = await planReplSandboxSpawn({
        command: pack.runtime,
        args: [pack.entry],
        cwd: pack.rootPath,
        env,
      });
    } catch (error) {
      logger.warn('技能执行沙箱规划失败', {
        skill: pack.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return failure(
        `沙箱规划失败：${error instanceof Error ? error.message : String(error)}`,
        'env_unavailable'
      );
    }

    if (plan.mode === 'refuse') {
      return failure(
        plan.message ??
          '本机无法施加写隔离，已按 fail-closed 拒绝执行可执行技能包。',
        'env_unavailable'
      );
    }

    try {
      await plan.acquire?.();
      const outcome = await runPlannedProcess(plan, pack.rootPath, timeoutMs);
      const durationMs = Date.now() - startedAt;
      const data: SkillRunResult = {
        skill: pack.name,
        version: pack.version,
        runtime: pack.runtime,
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        truncated: outcome.truncated,
        timedOut: outcome.timedOut,
        sandboxMode: plan.mode,
        sandboxWarning: plan.warning,
        durationMs,
      };

      if (outcome.timedOut) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: `技能 '${pack.name}' 执行超时（${timeoutMs}ms），已强制终止。`,
          output: outcome.stdout,
          errorOutput: outcome.stderr,
          failureKind: 'tool_error',
          errorLevel: ErrorLevel.RECOVERABLE,
          data,
          executionTime: durationMs,
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      const success = outcome.exitCode === 0;
      return {
        status: success
          ? ToolExecutionStatus.SUCCESS
          : ToolExecutionStatus.FAILURE,
        error: success ? undefined : `exit code ${outcome.exitCode}`,
        output: outcome.stdout,
        errorOutput: outcome.stderr,
        failureKind: success ? undefined : 'tool_error',
        errorLevel: success ? undefined : ErrorLevel.RECOVERABLE,
        data,
        executionTime: durationMs,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      logger.warn('技能执行失败', {
        skill: pack.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return failure(
        `技能 '${pack.name}' 执行失败：${error instanceof Error ? error.message : String(error)}`,
        'tool_error'
      );
    } finally {
      await plan.release?.();
    }
  }
}

/** 创建实例（注册表 thunk 使用） */
export function createSkillRunTool(): SkillRunTool {
  return new SkillRunTool();
}
