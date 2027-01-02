import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * CodeRunnerTool — code_run 工具（CM-1）
 *
 * 模型通过 code_run 提交编排代码（TypeScript，零 import），在受限沙箱中执行。
 *
 * 执行流程：
 *   1. 参数校验（code 必填/体积上限）
 *   2. 静态校验（validateCodeRunnerCode）→ 降级分类：
 *        - forbidden-import/forbidden-global/forbidden-call → security-rejected（不进迭代循环）
 *        - syntax-error → compiled-error（立即降级不重试）
 *   3. 轮次计数（RoundTracker，sessionId 维度，超限拒绝）
 *   4. 构建 RPC 桥接（callTool 工具级权限链路 + 显式白名单 + ask 拒绝）
 *   5. runCodeRunner（跨平台受限子进程）
 *   6. 结果分类映射（completed/failed/compiled-error/security-rejected/timeout）
 *
 * 依赖注入：readContext/writeEvent 由模块级 configureCodeRunner 注册
 * （避免 tools 层依赖 ChatManager 具体类）；executeTool 内部走
 * getToolRegistry() + PermissionManager.getInstance()。
 */

import { BaseTool } from '@openliri/tool-base';
import type {
  ToolParam,
  ToolResult,
  ToolUseContext,
} from '@openliri/infra/utils/toolContract';
import { getLogger } from '@openliri/infra/monitoring';
import { getToolRegistry } from '@openliri/tool/ToolRegistry';
import { getRuntimeConfig } from '@openliri/infra/config';
// P0-3（#1818）：宿主命令超时上限单一事实源（模型自报 timeoutMs 不得越界）
import {
  resolveShellTimeoutPolicy,
  validateShellTimeoutRequest,
} from '@openliri/infra/config/shellTimeoutPolicy';
import { feature } from '@openliri/kernel';
import {
  verdictFromScanStatus,
  type DeepScanStatus,
} from '@openliri/infra/security';

import { validateCodeRunnerCode } from './staticValidation';
import { runCodeRunnerSafely } from './LinuxSandboxRunner';
// S6（2026-11-28）：隔离自证（写隔离生效 + failClosed 才成立）
import {
  isShellWriteIsolationEffective,
  readLandlockConfig,
} from '@modules/sandbox';
import { CodeRunnerBridge } from './RuntimeBridge';
import { roundTracker } from './roundTracker';
import { PtcSubcallScheduler } from './ptcScheduler';
import {
  PTC_DEFAULT_TIMEOUT_MS,
  PTC_DESCRIPTION_MAX_CHARS,
  PTC_MAX_PARALLEL_SUBCALLS,
  PTC_MAX_SUBCALLS,
  PTC_MAX_TIMEOUT_MS,
  resolvePtcToolNames,
} from './ptcProtocol';
import { resolveCodeRunMaxRssMb } from './memoryGuard';
import { validatePythonPtcCode } from './pythonValidation';
import { resolvePythonRuntime } from './pythonRuntime';
import type { CodeRunInput, CodeRunResult } from './types';

const logger = getLogger('tools:CodeRunner:tool');

/** code 参数体积上限（字节） */
const CODE_MAX_BYTES = 64 * 1024;
/** assistant/code_run 事件 output 截断上限（字符；防事件日志膨胀，模型结果不受影响） */
export const CODE_RUN_EVENT_OUTPUT_MAX_CHARS = 10_000;
/** 默认超时（ms） */
const CODE_RUNNER_TOOL_DEFAULT_TIMEOUT_MS = 60_000;

/**
 * **Tier1**（默认启用）：本地只读文件检索 —— 沙箱的默认能力面。
 */
export const TIER1_TOOL_WHITELIST: ReadonlySet<string> = new Set([
  'file_read',
  'grep',
  'glob',
]);

/**
 * **Tier2**（**默认关**，需显式开启）：只读扩展集。
 *
 * 开启方式：`CODE_MODE_TOOL_TIER=2`（env 统一出入口 `configManager.env`，R05-012）。
 * 成员口径 = 任务计划 §12 T-2② 裁定（2026-10-05）：
 * 网络检索 / 工具与技能元数据 / 跨会话读取 / 本地媒介·项目只读。
 *
 * 注意：**Tier3（写 / 执行类）永不入白名单** —— 那些工具必须走主循环逐次审批。
 */
export const TIER2_TOOL_WHITELIST: ReadonlySet<string> = new Set([
  // 网络检索（**出网**：参数/上下文会发往外部服务）
  'web_fetch',
  'web_search',
  // 工具与技能元数据（纯元数据查询）
  'tool_search',
  // P1（2026-10-30）：`skills_list` / `skill_view` 并入 `skill`（op=list|view 为纯元数据查询）
  'skill',
  // 跨会话读取（读会话/消息内容）
  'sessions',
  // 本地媒介 / 项目只读（与 Tier1 同性质）
  'media_info',
  'media_pdf_extract',
  'media_qr_decode',
  'read_project_file',
]);

/** 工具层级：1 = 仅 Tier1（默认）；2 = Tier1 ∪ Tier2 */
export type CodeModeToolTier = 1 | 2;

/** 清单内单条工具描述的截断上限（控制 token 成本） */
const MANIFEST_TOOL_DESC_MAX = 120;

/** 解析层级档位（纯函数，可单测）：缺省 / 非法 / <2 ⇒ **1**（收紧，不放开） */
export function parseCodeModeToolTier(
  raw: string | undefined
): CodeModeToolTier {
  return raw !== undefined && Number(raw) >= 2 ? 2 : 1;
}

/** 某档位对应的**生效白名单**（Tier2 恒为 Tier1 的超集） */
export function whitelistForTier(tier: CodeModeToolTier): ReadonlySet<string> {
  return tier >= 2
    ? new Set([...TIER1_TOOL_WHITELIST, ...TIER2_TOOL_WHITELIST])
    : TIER1_TOOL_WHITELIST;
}

/**
 * 当前**生效**的工具白名单：运行期注入优先（宿主/测试覆盖）→ 否则按
 * `CODE_MODE_TOOL_TIER` 档位解析（缺省 Tier1）。
 */
export function resolveCodeRunnerToolWhitelist(): ReadonlySet<string> {
  if (runtimeDeps.toolWhitelist) return runtimeDeps.toolWhitelist;
  return whitelistForTier(
    parseCodeModeToolTier(getRuntimeConfig<string>('tools.codeModeToolTier'))
  );
}

/**
 * 构建沙箱内**可调用工具的轻量清单**（"SDK 声明"，T-2 ①，2026-10-05）。
 *
 * 背景：沙箱只暴露 `__liriRuntime.callTool(name, args)` —— 模型此前**无从得知有哪些
 * 工具可调、参数形状如何**，只能靠猜测（与本仓「懒加载注册的工具模型侧不可见」同源）。
 * 本函数把清单由**工具注册表**按**生效白名单**生成，直接拼进 `code_run` 的描述
 * （即模型读取工具契约的位置）。
 *
 * **不编造**（CS06）：白名单项在注册表查不到 ⇒ 跳过；一条都取不到 ⇒ 返回空串（不写清单段）。
 */
export function buildCodeRunnerToolManifest(): string {
  const registry = getToolRegistry();
  if (!registry) return '';

  const entries: string[] = [];
  for (const name of resolveCodeRunnerToolWhitelist()) {
    const tool = registry.getTool(name);
    if (!tool) continue;
    const params = (tool.params ?? [])
      .map((p) => `${p.name}${p.required ? '' : '?'}: ${p.type}`)
      .join(', ');
    const description = (tool.description ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MANIFEST_TOOL_DESC_MAX);
    entries.push(
      `- ${name}(${params})${description ? ` — ${description}` : ''}`
    );
  }
  if (entries.length === 0) return '';

  return (
    '\n\n沙箱内可通过 __liriRuntime.callTool(name, args) 调用的工具：\n' +
    entries.join('\n')
  );
}

/** 会话上下文读取器注入点 */
export interface CodeRunnerRuntimeDeps {
  /** 读取会话上下文（EventLogStorage 查询，由 ChatManager 注入） */
  readContext?: (opts?: { limit?: number }) => Promise<unknown>;
  /** 写事件（ChatManagerInterface.appendStreamEvent 引用） */
  writeEvent?: (type: string, data: unknown) => Promise<unknown>;
  /** 从会话事件流读取已用轮次数（CM-1 持久化重建，首次调用时惰性执行） */
  loadUsedRounds?: () => Promise<number>;
  /** 工具白名单（默认只读工具） */
  toolWhitelist?: ReadonlySet<string>;
  /**
   * PTC（2026-12-25）：**子调用执行端口**（由 app 注入 = ToolExecutionService.executeSubToolCall）。
   * 复用完整权限/审批/边界/回滚/图像守卫管线；未注入 ⇒ fail-closed。
   */
  executeSubTool?: (req: {
    sessionId: string;
    parentToolCallId: string;
    parentContext: ToolUseContext;
    toolName: string;
    args: Record<string, unknown>;
    toolCallId: string;
    approvalWaitTimeoutMs?: number;
    onProgress?: (progress: {
      toolUseID: string;
      data: Record<string, unknown>;
    }) => void;
  }) => Promise<{
    ok: boolean;
    result?: unknown;
    error?: string;
    errorCode?: string;
    failureKind?: string;
  }>;
}

let runtimeDeps: CodeRunnerRuntimeDeps = {};

/**
 * 配置 CodeRunner 运行期依赖（由 ChatManager/启动接线时调用）
 */
export function configureCodeRunner(deps: CodeRunnerRuntimeDeps): void {
  runtimeDeps = { ...runtimeDeps, ...deps };
  logger.info('CodeRunner runtime deps configured', {
    hasReadContext: typeof runtimeDeps.readContext === 'function',
    hasWriteEvent: typeof runtimeDeps.writeEvent === 'function',
  });
}

/**
 * U-03（2026-10-19）：`code_run` 的**模型可见出参结构**（JSON Schema）。
 *
 * 出口按分支合并：`completed` 带 `output/toolCalls/durationMs/scanStatus`；
 * 失败/超时带 `error/structuredError/logs/toolCalls`；
 * 静态拒绝（`security-rejected` / `compiled-error`）带 `issues` 或 `reason`。
 * ⇒ `status` 恒存在，其余按分支可选。
 */
const CODE_RUN_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: [
        'completed',
        'failed',
        'compiled-error',
        'security-rejected',
        'timeout',
        'canceled',
      ],
      description: '执行状态',
    },
    round: { type: 'number', description: '本轮迭代序号（同一会话内递增）' },
    output: {
      description:
        'PTC：inspect 捕获的文本输出；旧模式：done(result) 携带的结构化结果（可为 null）',
    },
    outputValue: {
      description: 'PTC：done(result) 携带的结构化结果（可选）',
    },
    ok: { type: 'boolean', description: '是否成功（PTC 结构化成功位）' },
    truncated: { type: 'boolean', description: 'PTC：inspect 输出是否被截断' },
    errorCode: {
      type: 'string',
      description: '结构化错误码（如 APPROVAL_REQUIRED / UNKNOWN_TOOL）',
    },
    toolCalls: {
      type: 'array',
      description: '沙箱内工具调用摘要',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '被调用工具名' },
          argsHash: { type: 'string', description: '入参摘要哈希' },
          truncatedResult: { type: 'string', description: '截断后的结果预览' },
          ok: { type: 'boolean', description: '该次调用是否成功' },
          errorCode: {
            type: 'string',
            description: '该次调用的结构化错误码',
          },
        },
        required: ['name', 'argsHash', 'ok'],
      },
    },
    durationMs: { type: 'number', description: '执行耗时（毫秒）' },
    scanStatus: {
      type: 'string',
      enum: ['ran', 'skipped', 'failed'],
      description: '深静态扫描状态（skipped/failed ≠ 扫描通过）',
    },
    error: { type: 'string', description: '错误信息（失败分支）' },
    structuredError: {
      type: 'object',
      description: '结构化错误（顶层异常帧）',
      properties: {
        type: { type: 'string', description: '错误类型' },
        message: { type: 'string', description: '错误消息' },
        stack: { type: 'string', description: '堆栈（可选）' },
      },
      required: ['type', 'message'],
    },
    logs: {
      type: 'array',
      items: { type: 'string' },
      description: '用户脚本日志（失败分支，保留最近 50 条）',
    },
    issues: {
      type: 'array',
      description: '静态校验问题（security-rejected / compiled-error 分支）',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', description: '问题类别' },
          message: { type: 'string', description: '问题描述' },
          line: { type: 'number', description: '行号（可定位时）' },
        },
        required: ['kind', 'message'],
      },
    },
    reason: {
      type: 'string',
      description: '拒绝原因（security-rejected 分支）',
    },
  },
  required: ['status'],
};

/**
 * S6/S7-b（2026-11-29）：code_run 的**隔离自证**判据（纯函数，便于无环境依赖断言）。
 *
 * 只有「平台写隔离真的生效」且「`failClosed=true`」才成立：`failClosed=false` 时
 * helper 初始化失败会降级为无约束执行 ⇒ 不得以"已隔离"为由免审批。
 */
export function isCodeRunIsolationProvable(
  shellWriteIsolationEffective: boolean,
  failClosed: boolean
): boolean {
  return shellWriteIsolationEffective && failClosed;
}

export class CodeRunnerTool extends BaseTool<Record<string, unknown>> {
  name = TOOL_NAME_CONSTANTS.code_run;

  /** U-03（2026-10-19）：模型可见出参结构（status 恒在，其余按分支） */
  override outputJsonSchema = CODE_RUN_OUTPUT_JSON_SCHEMA;

  /** 基础契约（2026-10-07 起随 schema 口径改中文，与既有工具描述同风格）；工具清单段由 getter 动态拼接 */
  private static readonly BASE_DESCRIPTION =
    '在受限沙箱中执行 TypeScript 编排代码。' +
    '代码不得包含任何 import/require 语句；能力通过全局 ' +
    '__liriRuntime API（callTool/readContext/writeOutput/emitEvent/done）提供。' +
    // P2-3（2026-12-05）：进程 cwd 是临时沙箱目录 —— 相对路径读不到工作区文件，必须走 callTool
    "进程 cwd 是临时沙箱目录，访问项目文件请用 __liriRuntime.callTool('file_read'/'file_write', …)。" +
    '完成时调用 __liriRuntime.done(result)。用于复杂的多步骤任务。';

  /**
   * 工具描述 = 基础契约 + **沙箱内可调用工具清单**（T-2 ①，2026-10-05）。
   *
   * 必须用 **getter** 而非字段：模型每轮的工具定义取自
   * `ToolRegistry.getToolSchemas() → tool.getInfo()`（`ToolRegistry.ts:282`），getter 才能
   * 反映**运行期**注册表（含懒加载后新注册的工具）。
   */
  get description(): string {
    if (feature('CODE_MODE_PTC')) {
      const approvalText = feature('CODE_MODE_PTC_APPROVAL_WAIT')
        ? '命中审批会提交 Inbox 审批卡并在超时内等待结果：批准后继续，拒绝/超时返回 APPROVAL_REQUIRED（也可改用原生工具调用发起审批）。'
        : '程序内不能等待审批：需要审批的调用请改用原生工具调用。';
      return (
        CodeRunnerTool.BASE_DESCRIPTION +
        '\n\nPTC：程序内可用 `await tools.<工具名>(args)` 调用本轮可见工具（同名 wire 名；' +
        '可用工具由本轮工具面固定，未暴露/不可用会返回 UNKNOWN_TOOL / APPROVAL_REQUIRED 等结构化错误）；' +
        '用 `inspect(...values)` 输出摘要（只有 inspect 的内容回传模型）。' +
        '`language=python`（需 CODE_MODE_PTC_PYTHON）时 `tools.<name>(args)` 为同步调用（不加 await）。' +
        approvalText
      );
    }
    return CodeRunnerTool.BASE_DESCRIPTION + buildCodeRunnerToolManifest();
  }
  params: ToolParam[] = [
    {
      name: 'code',
      type: 'string',
      description:
        'TypeScript 编排代码。不允许任何 import。使用 globalThis.__liriRuntime 或 PTC 的 tools.* / inspect。',
      required: true,
    },
    {
      name: 'description',
      type: 'string',
      description: '一句话说明程序做什么（PTC；仅日志/摘要，不参与权限）',
      required: false,
      maxLength: PTC_DESCRIPTION_MAX_CHARS,
    },
    {
      name: 'timeoutMs',
      type: 'number',
      description: `超时（毫秒，可选；范围 5000-${PTC_MAX_TIMEOUT_MS}，默认 ${PTC_DEFAULT_TIMEOUT_MS}）`,
      required: false,
      minimum: 5_000,
      maximum: PTC_MAX_TIMEOUT_MS,
    },
    {
      name: 'language',
      type: 'string',
      description:
        '语言（默认：ts；python 为实验性入口，需 CODE_MODE_PTC_PYTHON 开启）',
      required: false,
      enum: ['ts', 'python'],
      default: 'ts',
    },
    {
      name: 'round',
      type: 'number',
      description: '轮次标记（仅用于日志，无状态）',
      required: false,
      minimum: 1,
      maximum: 10,
    },
  ];

  override searchHint = 'Execute restricted TypeScript orchestration code';
  override sandboxLevel = 'execution' as const;

  /**
   * S6（2026-11-28）/ S7-b（2026-11-29）：隔离自证 —— code_run 的沙箱在
   * `failClosed=false` 时**允许降级为无约束执行** ⇒ 只有「写隔离真的生效 +
   * failClosed=true」才算自证；否则权限层弹卡。
   */
  sandboxCoversAsk(): boolean {
    return isCodeRunIsolationProvable(
      isShellWriteIsolationEffective(),
      readLandlockConfig().failClosed
    );
  }

  /**
   * P2-4/G9（2026-11-22）：显式声明结果上限（与 `bash` 一致 100000）。
   * 内部只对 stderr / 预览做截断，缺统一出参上限 ⇒ 治理矩阵以 acceptedGap 挂着。
   */
  override maxResultSizeChars = 100000;

  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult> {
    const sessionId = context.sessionId ?? 'unknown';
    const {
      code,
      description,
      language,
      timeoutMs: requestedTimeoutMs,
      round,
    } = input as unknown as CodeRunInput;
    const ptcEnabled = feature('CODE_MODE_PTC');

    // 1. 参数校验
    if (typeof code !== 'string' || code.trim().length === 0) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'code is required and must be a non-empty string',
      };
    }
    if (Buffer.byteLength(code, 'utf8') > CODE_MAX_BYTES) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `code exceeds ${CODE_MAX_BYTES} bytes limit`,
      };
    }
    const languageKind: 'ts' | 'python' =
      language === 'python' ? 'python' : 'ts';
    if (language && language !== 'ts' && language !== 'python') {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'language must be ts or python',
      };
    }
    if (languageKind === 'python') {
      if (!feature('CODE_MODE_PTC') || !feature('CODE_MODE_PTC_PYTHON')) {
        return {
          failureKind: 'tool_error',
          success: false,
          data: {
            status: 'failed',
            ok: false,
            errorCode: 'CODE_RUN_UNAVAILABLE',
          },
          error:
            '[CODE_RUN_UNAVAILABLE] Python PTC is disabled (requires CODE_MODE_PTC + CODE_MODE_PTC_PYTHON)',
        };
      }
    }
    if (
      description !== undefined &&
      (typeof description !== 'string' ||
        description.length > PTC_DESCRIPTION_MAX_CHARS)
    ) {
      return {
        failureKind: 'tool_error',
        success: false,
        data: { status: 'failed', ok: false, errorCode: 'INVALID_ARGS' },
        error: `description must be a string <= ${PTC_DESCRIPTION_MAX_CHARS} chars`,
      };
    }
    // P0-3（#1818）：工具自报范围 + 宿主上限（默认 300s，可用 settings.shellTimeout.maxTimeoutMs 调大）
    const timeoutValidationError =
      requestedTimeoutMs !== undefined &&
      (typeof requestedTimeoutMs !== 'number' ||
        !Number.isFinite(requestedTimeoutMs) ||
        requestedTimeoutMs < 5_000 ||
        requestedTimeoutMs > PTC_MAX_TIMEOUT_MS)
        ? `timeoutMs must be a number in [5000, ${PTC_MAX_TIMEOUT_MS}]`
        : validateShellTimeoutRequest(
            requestedTimeoutMs,
            Math.min(
              resolveShellTimeoutPolicy().maxTimeoutMs,
              PTC_MAX_TIMEOUT_MS
            )
          );
    if (timeoutValidationError) {
      return {
        failureKind: 'tool_error',
        success: false,
        data: { status: 'failed', ok: false, errorCode: 'INVALID_ARGS' },
        error: timeoutValidationError,
      };
    }
    const timeoutMs =
      requestedTimeoutMs ??
      (ptcEnabled
        ? PTC_DEFAULT_TIMEOUT_MS
        : CODE_RUNNER_TOOL_DEFAULT_TIMEOUT_MS);

    // 2. 静态校验 → 降级分类（Python 为 regex 扫描，深扫状态如实记 skipped）
    const validation =
      languageKind === 'python'
        ? validatePythonPtcCode(code)
        : validateCodeRunnerCode(code);
    if (!validation.ok) {
      const hasForbidden = validation.issues.some(
        (i) =>
          i.kind === 'forbidden-import' ||
          i.kind === 'forbidden-global' ||
          i.kind === 'forbidden-call'
      );
      const messages = validation.issues.map((i) => i.message).join('; ');
      if (hasForbidden) {
        return {
          failureKind: 'safety_blocked',
          success: false,
          error: `[security-rejected] ${messages}`,
          data: {
            status: 'security-rejected' as const,
            issues: validation.issues,
          },
        };
      }
      return {
        failureKind: 'tool_error',
        success: false,
        error: `[compiled-error] ${messages}`,
        data: { status: 'compiled-error' as const, issues: validation.issues },
      };
    }

    // 2.1 P0-3（`security-decision-verdict.md` §3.4）：**深扫未完成不得折叠为"扫描通过"**。
    // scanStatus='skipped'（原生缺失）/'failed'（解析失败或抛错）在默认姿态下为 INDETERMINATE，
    // 在 `CODE_RUN_DEEP_SCAN_STRICT` 开启时为 REQUIRE_REVIEW。
    const strictDeepScan = feature('CODE_RUN_DEEP_SCAN_STRICT');
    const scanVerdict = verdictFromScanStatus(
      validation.scanStatus,
      strictDeepScan
    );
    if (scanVerdict === 'REQUIRE_REVIEW') {
      // 本入口无交互审批链 ⇒ 按 fail-closed 拒绝（不执行），原因可读、状态可核
      logger.warn('code_run deep scan not completed ⇒ rejected (strict)', {
        sessionId,
        scanStatus: validation.scanStatus,
      });
      return {
        failureKind: 'safety_blocked',
        success: false,
        error: `[security-rejected] deep static scan not completed (scanStatus=${validation.scanStatus}); CODE_RUN_DEEP_SCAN_STRICT requires review`,
        data: {
          status: 'security-rejected' as const,
          scanStatus: validation.scanStatus,
        },
      };
    }
    if (scanVerdict === 'INDETERMINATE') {
      // 默认姿态：不收紧（零行为变更），但**如实留痕**（深扫未完成 ≠ 扫描通过）
      logger.warn('code_run deep scan not executed; proceeding (non-strict)', {
        sessionId,
        scanStatus: validation.scanStatus,
      });
    }

    // 2.2 Python 运行时解析（fail-closed：缺失即不消耗轮次/不建子进程）
    let pythonRuntimePath: string | undefined;
    let pythonReadPaths: string[] | undefined;
    if (languageKind === 'python') {
      const py = await resolvePythonRuntime();
      if (!py.available || !py.path) {
        return {
          failureKind: 'env_unavailable',
          success: false,
          data: {
            status: 'failed',
            ok: false,
            errorCode: 'CODE_RUN_UNAVAILABLE',
          },
          error: `[CODE_RUN_UNAVAILABLE] ${py.reason ?? 'Python runtime unavailable'}`,
        };
      }
      pythonRuntimePath = py.path;
      if (py.readPaths) pythonReadPaths = py.readPaths;
    }

    // 3. 轮次计数（超限拒绝）；首次调用从事件流重建基线（CM-1 持久化）
    if (!roundTracker.has(sessionId) && runtimeDeps.loadUsedRounds) {
      try {
        const used = await runtimeDeps.loadUsedRounds();
        roundTracker.setBaseline(sessionId, used);
        logger.info('code_run round baseline rebuilt from events', {
          sessionId,
          used,
        });
      } catch (error) {
        logger.warn('code_run round baseline rebuild failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (roundTracker.isExceeded(sessionId)) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `code_run round limit exceeded (used ${roundTracker.current(sessionId)})`,
        data: {
          status: 'security-rejected' as const,
          reason: `round limit exceeded (used ${roundTracker.current(sessionId)})`,
        },
      };
    }
    const roundNumber = roundTracker.consume(sessionId);

    // 4. 构建桥接（PTC：冻结本轮可见工具面 pin；排除自身/交互/发现入口）
    const legacyWhitelist = resolveCodeRunnerToolWhitelist();
    let toolWhitelist: ReadonlySet<string> = legacyWhitelist;
    let ptcToolNames: string[] | undefined;
    if (ptcEnabled) {
      const rawPinned = resolvePtcToolNames(
        context.visibleToolNames !== undefined
          ? context.visibleToolNames
          : [...legacyWhitelist]
      );
      const registry = getToolRegistry();
      ptcToolNames = rawPinned.filter((name) =>
        Boolean(registry?.getTool(name))
      );
      toolWhitelist = new Set(ptcToolNames);
    }

    let subcallSeq = 0;
    let subcallCount = 0;
    let programStartedAt = 0;
    const parentToolUseId = context.toolUseId ?? 'code_run';
    const scheduler = new PtcSubcallScheduler(PTC_MAX_PARALLEL_SUBCALLS);
    const runSubcall = async (name: string, args: Record<string, unknown>) => {
      const seq = ++subcallSeq;
      const startedAt = Date.now();
      // 审批等待上界取**程序剩余超时**（不叠加上限：避免等待期超过 runCodeRunner 的 deadline）
      const elapsed =
        programStartedAt > 0 ? Math.max(0, startedAt - programStartedAt) : 0;
      const remainingTimeoutMs = Math.max(0, timeoutMs - elapsed);
      const outcome = await executeWhitelistedTool(
        name,
        args,
        sessionId,
        context,
        seq,
        remainingTimeoutMs
      );
      logger.debug('code_run:ptc-subcall', {
        sessionId,
        parentToolUseId,
        subcallId: `${parentToolUseId}:ptc:${seq}`,
        toolName: name,
        ok: outcome.ok,
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        durationMs: Date.now() - startedAt,
      });
      return outcome;
    };
    const bridge = new CodeRunnerBridge({
      sessionId,
      executeTool: async (name, args) => {
        if (ptcEnabled) {
          if (subcallCount >= PTC_MAX_SUBCALLS) {
            logger.warn('code_run:ptc-subcall-limit', {
              sessionId,
              parentToolUseId,
              limit: PTC_MAX_SUBCALLS,
            });
            return {
              ok: false,
              error: `sub-call limit exceeded (max ${PTC_MAX_SUBCALLS} per program)`,
              errorCode: 'SUB_CALL_LIMIT_EXCEEDED',
            };
          }
          subcallCount += 1;
          const tool = getToolRegistry()?.getTool(name);
          const safe = tool?.isConcurrencySafe?.(args) === true;
          return scheduler.run(safe, () => runSubcall(name, args));
        }
        return runSubcall(name, args);
      },
      readContext:
        runtimeDeps.readContext ??
        (async () => ({ unavailable: true, reason: 'readContext not wired' })),
      writeEvent:
        runtimeDeps.writeEvent ??
        (async () => {
          /* 未接线时忽略（CM-5 后接入） */
        }),
      toolWhitelist,
    });

    // 5. 执行（安全选择器：Linux landlock → 跨平台降级）
    programStartedAt = Date.now();
    const result = await runCodeRunnerSafely({
      sessionId,
      code,
      bridge,
      language: languageKind,
      timeoutMs,
      maxRssMb: resolveCodeRunMaxRssMb(
        getRuntimeConfig<string>('tools.codeModeMaxRssMb')
      ),
      ...(pythonRuntimePath ? { runtimePath: pythonRuntimePath } : {}),
      ...(pythonReadPaths ? { runtimeReadPaths: pythonReadPaths } : {}),
      ...(context.abortController
        ? { signal: context.abortController.signal }
        : {}),
      ...(ptcEnabled ? { ptc: { toolNames: ptcToolNames ?? [] } } : {}),
    });

    if (ptcEnabled) {
      const errorCodes: Record<string, number> = {};
      let failedSubcalls = 0;
      for (const call of result.toolCalls) {
        if (!call.ok) failedSubcalls += 1;
        if (call.errorCode) {
          errorCodes[call.errorCode] = (errorCodes[call.errorCode] ?? 0) + 1;
        }
      }
      // 只记计数/耗时/错误码（不记 description/schema/参数原文）
      logger.info('code_run:ptc-summary', {
        sessionId,
        status: result.status,
        ok: result.status === 'completed',
        subcallCount: result.toolCalls.length,
        failedSubcalls,
        errorCodes,
        durationMs: result.durationMs,
        outputChars: result.ptcOutput?.length ?? 0,
        truncated: result.ptcTruncated === true,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      });
    }

    // 5.5 事件落盘（CM-5）：assistant/code_run（内部调用摘要不逐条落 tool_call；
    //    round 序号供轮次计数事件流重建）
    if (runtimeDeps.writeEvent) {
      const rawEventOutput = result.ptcOutput ?? result.output;
      const eventOutputTruncated =
        typeof rawEventOutput === 'string' &&
        rawEventOutput.length > CODE_RUN_EVENT_OUTPUT_MAX_CHARS;
      const eventOutput = eventOutputTruncated
        ? rawEventOutput.slice(0, CODE_RUN_EVENT_OUTPUT_MAX_CHARS)
        : rawEventOutput;
      try {
        await runtimeDeps.writeEvent('assistant/code_run', {
          code,
          ...(description ? { description } : {}),
          round: roundNumber,
          status: result.status,
          output: eventOutput,
          ...(result.ptcTruncated || eventOutputTruncated
            ? { truncated: true }
            : {}),
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          error: result.error,
          structuredError: result.structuredError,
          toolCalls: result.toolCalls,
          logs: result.logs.slice(-20),
          durationMs: result.durationMs,
        });
      } catch (error) {
        logger.warn('code_run event write failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 6. 结果分类映射
    return mapRunResult(result, roundNumber, validation.scanStatus);
  }
}

/**
 * 白名单工具执行：经宿主注入的完整执行端口（Phase 0）
 *
 * 修复前：本函数只调 `authorizeToolCall`（上下文不完整）后直调 `ToolRegistry.executeTool`
 * ⇒ 绕过 ToolExecutionService 的边界/回滚/图像守卫/审批策略。
 * 修复后：统一走 `runtimeDeps.executeSubTool`（完整管线）；未注入 ⇒ fail-closed。
 */
async function executeWhitelistedTool(
  name: string,
  input: Record<string, unknown>,
  sessionId: string,
  context: ToolUseContext,
  seq: number,
  approvalWaitTimeoutMs: number
): Promise<{
  ok: boolean;
  result?: unknown;
  error?: string;
  errorCode?: string;
}> {
  const executeSubTool = runtimeDeps.executeSubTool;
  if (!executeSubTool) {
    return {
      ok: false,
      error: 'subcall executor not wired (fail-closed)',
      errorCode: 'TOOL_REGISTRY_UNAVAILABLE',
    };
  }
  const parentToolCallId = context.toolUseId ?? 'code_run';
  try {
    const outcome = await executeSubTool({
      sessionId,
      parentToolCallId,
      parentContext: context,
      toolName: name,
      args: input,
      toolCallId: `${parentToolCallId}:ptc:${seq}`,
      approvalWaitTimeoutMs,
    });
    return {
      ok: outcome.ok,
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.errorCode !== undefined
        ? { errorCode: outcome.errorCode }
        : {}),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      errorCode: 'CODE_RUN_FAILED',
    };
  }
}

/** CodeRunResult → ToolResult 映射 */
function mapRunResult(
  result: CodeRunResult,
  round: number,
  scanStatus: DeepScanStatus
): ToolResult {
  const status = result.status;
  const hasPtcOutput = result.ptcOutput !== undefined;
  if (status === 'completed') {
    return {
      success: true,
      data: {
        status,
        ok: true,
        round,
        output: hasPtcOutput
          ? (result.ptcOutput ?? '')
          : (result.output ?? null),
        ...(hasPtcOutput || result.output !== undefined
          ? { outputValue: result.output ?? null }
          : {}),
        ...(result.ptcTruncated ? { truncated: true } : {}),
        toolCalls: result.toolCalls,
        durationMs: result.durationMs,
        // P0-3：深扫状态随结果带出（skipped/failed ≠ 扫描通过，供上层/模型识别）
        scanStatus,
      },
      output: hasPtcOutput
        ? (result.ptcOutput ?? '')
        : result.output !== undefined
          ? `CodeRunner completed in ${result.durationMs}ms`
          : `CodeRunner completed in ${result.durationMs}ms (no output)`,
    };
  }
  // 失败类统一（error 前缀携带结构化码/status，供上层/模型识别）
  const errorTag = result.errorCode ?? status;
  return {
    failureKind:
      result.errorCode === 'CODE_RUN_UNAVAILABLE'
        ? 'env_unavailable'
        : 'tool_error',
    success: false,
    error: `[${errorTag}] ${result.structuredError?.message ?? result.error ?? 'code runner failed'}`,
    data: {
      status,
      ok: false,
      round,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      ...(hasPtcOutput ? { output: result.ptcOutput } : {}),
      ...(result.ptcTruncated ? { truncated: true } : {}),
      error: result.error,
      structuredError: result.structuredError,
      logs: result.logs.slice(-50),
      toolCalls: result.toolCalls,
      durationMs: result.durationMs,
      scanStatus,
    },
  };
}

export function createCodeRunnerTool(): CodeRunnerTool {
  return new CodeRunnerTool();
}
