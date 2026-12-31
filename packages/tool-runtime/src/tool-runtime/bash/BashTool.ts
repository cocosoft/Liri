import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
/**
 * Bash 工具
 *
 * 提供安全的 Shell 命令执行功能
 * 对标CC源码 src/tools/BashTool/BashTool.ts 实现
 */

import { z } from 'zod';
import { BaseTool } from '@openliri/tool-base';
// P0-3（#1818）：shell 超时策略单一事实源（模型可设/宿主上限/统一文案）
import {
  ABSOLUTE_SHELL_TIMEOUT_CAP_MS,
  DEFAULT_SHELL_COMMAND_TIMEOUT_MS,
  describeShellTimeoutParam,
  formatShellTimeoutError,
  resolveShellTimeoutPolicy,
  validateShellTimeoutRequest,
} from '@openliri/infra/config/shellTimeoutPolicy';
import type {
  ToolParam,
  ToolCallProgress,
  ToolValidationResult,
} from '@openliri/infra/utils/toolContract/Tool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import type { PermissionResult } from '@openliri/infra/utils/toolContract/PermissionResult';
import {
  createToolResult,
  ToolExecutionStatus,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { createBashProgress } from '@openliri/infra/utils/toolContract/ToolProgress';
// LRO-10（2026-10-26）：空输出判定/文案落在 `tools/utils/ToolUtils`（与 PowerShellTool 同一口径）
import {
  ToolUtils,
  isEmptyOutput,
  EMPTY_OUTPUT_HINT,
  checkPathAccessibility,
  isDirectoryPath,
  // 2026-12-07（会话取证）：`cwd: "%TEMP%"` 被当作字面目录名 ⇒ 报"工作目录不存在"。
  // 显式 cwd 与文件工具同口径展开 `%VAR%` / `${VAR}`（未定义时保持原样，由校验给可操作错误）。
  expandEnvVarsInPath,
} from '@openliri/tool-base/utils/ToolUtils';
import type { InterruptBehavior } from '@openliri/infra/utils/toolContract/Tool';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import {
  BashSecurityAnalyzer,
  securityIntegrationService,
} from '@openliri/infra/security';
// R-09（2026-12-05）：写能力命令执行前抓控制面快照（内容不变不重复复制）
import { snapshotControlPlaneFiles } from '@openliri/infra/environment/controlPlaneBackup';
import { resolveTempDir } from '@openliri/infra/environment';
import type { ExecOptions } from 'child_process';
import { analyzeBashCommandType, isSilentBashCommand } from './BashSemantics';
// P2-2（2026-11-04）：cmd 内置命令 → 等价命令提示（仅"命令未找到"证据成立时生效）
import {
  buildClientTestEntryHint,
  buildCmdBuiltinHint,
  buildCmdPosixSwitchHint,
  buildFullSuiteTestHint,
  buildNpxOverrideHint,
  buildPosixOnCmdHint,
  buildPowerShellCmdletOnCmdHint,
  buildUnknownCommandOnCmdHint,
  findPowerShellCmdletOnCmd,
  findUnavailablePosixOnCmd,
  isCommandNotFoundError,
} from './cmdBuiltinHint';
import { buildShellHint } from '../shell/shellHints';
import {
  getShellToolDescription,
  getShellToolSearchHint,
} from '../shell/shellGuide';
import { recordShellExecution } from '../shell/shellDiagnostics';
import { buildWrongShellRoutingResult } from '../shell/shellRouting';
import { hasExistingSearchFileTarget, isSearchNoMatch } from './searchNoMatch';
import { isPathNotFound } from './pathNotFound';
// 2026-12-06：沙箱初始化拒绝（G1A_*）的结构化识别（bash / powershell 共用）
import { isSandboxInitDeniedError } from './sandboxErrorAttribution';
// 2026-12-06（P1-B）：运行期命令缺失 ⇒ 反向失效环境快照
// 走子路径：该模块静态依赖 child_process，不能进入启动面的 environment 桶。
import {
  markCommandUnavailable,
  markEnvironmentLimitation,
} from '@openliri/infra/environment/environmentProfile';
// 2026-11-24（会话 session_mwurduuh1b0b38db30 复盘）：`dir` 无匹配（exit 1 + `2>nul` 吞诊断）
// 与 `&&` 短路 —— 前者判为事实结果，后者给可观测性提示（均不改安全判定）
import {
  buildAndChainHint,
  buildStderrSuppressedHint,
  isListingNoMatch,
  isPartialReadonlyListing,
} from './listingNoMatch';
// P1-1（2026-11-06）：检查/测试类命令的非零退出 = 有效证据（不烧熔断 invalid 预算）
// P0-2（2026-11-27）：安装失败 / 命令不存在探测失败 = 环境层阻塞（不按"模型无效"熔断）
import {
  isExpectedNonzeroExit,
  isEnvironmentProbeFailure,
  isNotFoundProbeFailure,
} from './exitSemantics';
// P2-2（2026-11-04）：只读探测被安全门拦截时附"改用 glob / list"的出路提示（**不改判定**）
import { appendReadOnlyProbeHint } from './blockedProbeHint';
// S1-5（2026-10-11）：命令规范化"单一事实源" —— 审批哈希 / 安全拦截层 / 最终 spawn /
// 审批卡展示四处共用 `standardizeCommand()` 的一次性产出（消除 G10/G22 口径漂移）
import {
  standardizeCommand,
  type StandardizedCommand,
} from './commandNormalization';
// G18（2026-10-11）：5 个安全门（硬拦截 ①~④ + 解释器守卫）外移为**纯函数**模块
//（`checkPathSafety`/`checkBashDangerousCommand`/`checkAstAndAnalyzer`/`checkWhitelistAndSandbox`/
// `checkInterpreterGuard`）+ `isPathSafe` 迁入；本文件只负责按序短路调用）
import {
  checkPathSafety,
  checkBashDangerousCommand,
  checkAstAndAnalyzer,
  checkWhitelistAndSandbox,
  checkInterpreterGuard,
  checkApprovalWouldBeBlocked,
} from './bashSecurityGate';
// R-06（2026-12-05）：解释器执行脚本前扫描脚本内容（事故：探针脚本覆盖控制面文件）
import { checkScriptExecutionSafety } from './bashScriptSafety';
// G-07（2026-10-19）：`powershell/pwsh -Command "…"` 包裹的内层脚本不得绕过安全链 ——
// 复用 PowerShellTool 的同一判定入口（不新增第二套危险词表）。
import {
  checkPowerShellWrapper,
  isDelegatedPowerShellCommand,
} from './powerShellWrapper';
// G18：大输出软截断抽至 `./bashOutputTruncate`
import {
  applyBashOutputSoftTruncate,
  BASH_EXEC_MAX_BUFFER_BYTES,
  isBashOutputOverSoftLimit,
} from './bashOutputTruncate';
// INV-EC-O3（2026-12-11）：输出内容完整性（编码损坏 / 截断）检测与归因
import { composeShellOutputWithIntegrity } from '../outputIntegrity';
// G1-A（2026-09-26）：bash 执行的唯一收敛入口 —— 配置显式开启时在 Landlock 域内执行
// （G1-C 的顾问性提示已随之收敛到该入口的"普通路径"分支内）
import {
  collectWorkspaceWriteTargetsForCommand,
  collectEnvWriteTargetsForCommand,
  collectTestRunnerWriteTargetsForCommand,
  execBashCommand,
} from './bashLandlockExec';
import {
  completeSecuritySystem,
  stripSensitiveEnv,
  sanitizeCallerEnv,
  // 2026-11-26（用户裁定）：「非只读命令强制沙箱」的判据 —— 与审批/只读族同一事实源
  isReadOnlyBashCommand,
} from '@openliri/infra/security';
import { feature } from '@openliri/kernel';
// 2026-11-26（用户裁定「沙箱内执行 ⇒ 免审批」）：写隔离是否**真的**生效（与执行门控同源）
import { isShellWriteIsolationEffective } from '@openliri/sandbox';
// 危险命令（不得因"沙箱覆盖"而免审批）—— 与审批卡的档位限制同一事实源
import {
  requiresApprovalDespiteSandbox,
  // S8-c-2（2026-11-28，§7.4）：未登记的基命令不得因"写隔离"免审批（弹卡，不是拒绝）
  isBaseCommandRegistered,
} from '@openliri/infra/permission/commandPatterns';

// G18（2026-10-11）：K-5 输出截断常量/函数已抽至 `./bashOutputTruncate`（**纯搬迁**，语义不变）。
// 工具执行审批链路（P0-4 / S1-1）：已批准命令放行缓存
import {
  ApprovedCommandRegistry,
  getApprovedCommandRegistry,
  // P2（2026-11-04，§3.3）：任务档审批 —— 查询放行缓存时带上活跃长程任务
  getActiveTaskId,
  hashCommandForExecution,
  hashEnvForApproval,
  type ApprovalScope,
  type ApprovalSnapshot,
} from '@openliri/infra/permission';

import { getLogger } from '@openliri/infra/monitoring';
// Q1（2026-11-30）：向执行层注册"发卡前可执行性预检"（与批准后重放同一判据）
import { registerApprovalPreview } from '../approvalPreviewRegistry';
import { previewBashApproval } from './approvalPreview';

const logger = getLogger('tools:bash:BashTool');

// Q1（真机 `session_mx1oo7p87e3cdfc741`）：`for` 命令被工具级审批发卡 → 批准后仍被白名单硬拦。
// 模块加载即注册预检 ⇒ 执行层在"发卡前"就能判定"批准也执行不了"，从而不发卡。
registerApprovalPreview('bash', previewBashApproval);

/**
 * 第九轮审查 §七 建议 5（2026-10-09）：**不让安全开关在缺少告警的情况下长期停留默认关闭**。
 *
 * 进程内**首次构造** BashTool 时打印一次"仍有 Bash 安全开关处于灰度（默认关）"的告警，
 * 使当前安全姿态可见。A2 已翻转为安全基线（默认开）；**A5 于 2026-10-31 翻为安全基线**
 * （`BASH_APPROVAL_STRICT` 默认开）⇒ 只剩 A4 仍在灰度。
 * 启用条件 / 回退条件 / 迁移期限：`.trae/specs/default-off-switches-review-gates.md §2.2`。
 */
let graySwitchWarningEmitted = false;

/** 灰度开关清单（单一事实源；A2 / A5 已翻为安全基线，不在其中） */
const GRAY_SECURITY_SWITCHES = ['BASH_INTERPRETER_GUARD'] as const;

/**
 * 打印一次"灰度开关"告警（**模块私有**；外部只暴露 `resetGraySwitchWarningForTest`）。
 *
 * 可观测性由**日志**承担（`logger.warn`，module=`tools\bash\BashTool`）—— 单测经
 * 「构造 BashTool + 日志断言」验证，**不扩大导出面**。
 */
function warnGraySecuritySwitchesOnce(): void {
  if (graySwitchWarningEmitted) return;
  graySwitchWarningEmitted = true;
  const gray = GRAY_SECURITY_SWITCHES.filter((f) => !feature(f));
  if (gray.length > 0) {
    logger.warn('[Bash 安全姿态] 以下安全开关仍处**灰度（默认关）**', {
      switches: gray,
      note: '启用条件 / 回退 / 迁移期限见 .trae/specs/default-off-switches-review-gates.md §2.2',
    });
  }
}

/** 仅测试用：重置"一次性告警"标记 */
export function resetGraySwitchWarningForTest(): void {
  graySwitchWarningEmitted = false;
}

/**
 * G2（2026-11-03）：安全读取进程工作目录。
 *
 * 进程启动目录被删除/移走后，`process.cwd()` 在部分平台直接抛 `ENOENT`（并非返回旧路径）。
 * spawn 时若不显式给 cwd，实际使用的就是它 ⇒ 读取失败与"cwd 不存在"是同一类失败，
 * 必须由调用方统一按"不可用"处理，而不是让异常从别处冒出去污染报文。
 *
 * @returns 读取成功返回路径；失败返回 `undefined`（调用方决定失败或降级）
 */
export function safeProcessCwd(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

/**
 * BashTool 输入模式 - 对标CC Zod校验
 * 安全审计修复：移除 skipSecurityCheck 参数，安全检查强制运行，不可绕过
 */
const BashInputSchema = z.strictObject({
  command: z.string().min(1, '命令不能为空').describe('要执行的Bash命令'),
  timeout: z
    .number()
    .int()
    .positive()
    .max(ABSOLUTE_SHELL_TIMEOUT_CAP_MS)
    .optional()
    .describe(
      `执行超时时间（毫秒；默认 ${DEFAULT_SHELL_COMMAND_TIMEOUT_MS}，绝对上限 ${ABSOLUTE_SHELL_TIMEOUT_CAP_MS}；当前宿主上限见 settings.shellTimeout.maxTimeoutMs，超限会被拒绝）`
    ),
  cwd: z.string().optional().describe('工作目录'),
  env: z.record(z.string()).optional().describe('环境变量'),
}).superRefine((value, ctx) => {
  // #2781：参数校验阶段按当前宿主上限 fail-fast，避免模型传大值后才在 execute 被拒
  const message = validateShellTimeoutRequest(value.timeout);
  if (message) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  }
});

// G18（2026-10-11）：`DANGEROUS_COMMANDS` / `DANGEROUS_PATTERNS` / `ALLOWED_COMMANDS` /
// `isBaseCommandAllowed` / `HIGH_CAPABILITY_INTERPRETERS` / `isHighCapabilityInterpreter`
// 已抽至 `./bashCommandPolicy`（**纯搬迁**，语义不变）并在顶部导入。

// G18（2026-10-11）：沙箱安全检查器实例 + `isPathSafe()` 已抽至 `./bashSecurityGate`
// （**纯搬迁**，语义不变）—— 见该模块的 `checkWhitelistAndSandbox` / `checkPathSafety`。

// G18（2026-10-11）：`applyBashOutputSoftTruncate` / `formatBytes` / K-5 阈值常量
// 已抽至 `./bashOutputTruncate`（**纯搬迁**，含日志文案与阈值逐字保持）并在顶部导入。

/**
 * P1-5（2026-10-10）：bash 子进程**最终环境**的**唯一构造点**（纯函数，便于跨层一致性测试断言
 * `env 清洗 → 最终 spawn` 全链，避免测试复制生产逻辑）。
 *
 * 语义（第九轮审查 §五 缺陷 #5）：
 * - 先剥离**父进程**继承的敏感键（`stripSensitiveEnv`，单一事实源 `@openliri/infra/security`）；
 * - 对**调用方 env**（模型可控）施加**同一套**敏感键策略 + 额外剥离**执行控制键**
 *   （`PATH`/`NODE_OPTIONS`/`LD_PRELOAD` 等）⇒ 调用方**不能覆盖**已剥离项，也不能改写执行语义；
 * - Windows 追加 `GIT_SSL_BACKEND=schannel`。
 *
 * @returns `env` 最终环境；`stripped` 被剥离的调用方键（供调用方留痕，不静默丢弃 —— CS03-002）
 */
export function buildBashSpawnEnv(
  callerEnv: NodeJS.ProcessEnv | undefined,
  opts: { isWindows: boolean; parentEnv?: NodeJS.ProcessEnv }
): { env: NodeJS.ProcessEnv; stripped: string[] } {
  const sanitized = sanitizeCallerEnv(callerEnv || {});
  const env: NodeJS.ProcessEnv = {
    ...stripSensitiveEnv(opts.parentEnv ?? process.env),
    ...sanitized.env,
  };
  if (opts.isWindows) {
    env['GIT_SSL_BACKEND'] = 'schannel';
    // issue #2621：TEMP/TMP/TMPDIR 统一指向受管临时目录（与 PowerShell 沙箱一致），
    // 避免 cmd/bash 与 PowerShell 看到不同 TEMP，导致同一写入在 python/bun 判定不一致。
    const windowsTemp = resolveTempDir();
    env['TEMP'] = windowsTemp;
    env['TMP'] = windowsTemp;
    env['TMPDIR'] = windowsTemp;
    // 2026-12-27 Phase 41：Windows 上 Python 默认 stdout 使用控制台代码页（GBK/936），
    // 直接 print 中文会 UnicodeEncodeError；默认注入 UTF-8（显式调用方 env 优先）。
    if (env['PYTHONIOENCODING'] === undefined) {
      env['PYTHONIOENCODING'] = 'utf-8';
    }
    if (env['PYTHONUTF8'] === undefined) {
      env['PYTHONUTF8'] = '1';
    }
  }
  return { env, stripped: sanitized.stripped };
}

/**
 * 2026-12-06（P1-B）：从失败回执里提取"没找到的命令名"，用于环境快照反向失效。
 *
 * 只提取命令名（不是做状态判断）；提取不到 ⇒ 不更新。
 */
function extractMissingCommandName(message: string): string | undefined {
  const match = message.match(
    /['"`]?([A-Za-z0-9_.-]+)['"`]?\s+(?:is not recognized|不是内部或外部命令|command not found|not found)/i
  );
  return match?.[1];
}

/**
 * P2-1：是否为内联代码形态（`python -c` / `node -e` / 多行 shell）。
 * 按命令形态判定，不解析报错文案（CS02）。
 */
function isInlineCodeCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/\r?\n/.test(trimmed)) return true;
  return /^(?:python[0-9.]*|py|node)\s+(?:-c|-e|-p)\b/i.test(trimmed);
}

export class BashTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.bash;

  /**
   * 出参契约（P1-3 A 档，2026-09-28）。
   *
   * ⚠️ **刻意不复用**本文件内 `{ stdout, stderr, exitCode }` 的 zod schema —— 实测它描述的是
   * **内层** `execBashCommand()` 的返回，而工具出口的 `data` 是**字符串** `output`
   * （见 `createSuccessResult(output, …)`；各错误分支同样传字符串）⇒ 与 `glob` **完全同型**的
   * 契约漂移，强行接线会每次校验失败。故此处按**真实出口**声明：`data` 为**字符串**。
   */
  outputSchema = z.string();

  /**
   * U-03（2026-11-23）：模型可见出参结构 —— 与 `outputSchema` 同口径。
   * `data` **恒为字符串**（stdout + 追加的 stderr / 错误说明）；上方注释已说明
   * `{stdout,stderr,exitCode}` 是**内层执行器**的返回，不是工具出口。
   */
  override outputJsonSchema = {
    type: 'string',
    description:
      '命令输出（stdout；有 stderr 时追加 stderr 段）；失败为错误说明（含退出码/stdout 摘要）',
  };

  /** 是否为 Windows 平台 */
  private isWindows = process.platform === 'win32';

  /**
   * 描述：**平台无关**（2026-10-19 CI 修复）。
   *
   * `prompts/zh-CN/tool-descriptions.json` 是跨平台冻结物，且 `resolveToolDescription()`
   * 中**包内资源优先于源码描述** ⇒ 若此处按平台二选一，Linux 会解析到 Windows 文案
   * （模型被告知用 cmd.exe），反之亦然；CI 的 `descriptions:check`（ubuntu 生成）
   * 也永远对不上 Windows 生成物。
   * 现改为**同时说明两平台**：信息不丢，资源在任一平台生成都一致。
   */
  override get description(): string {
    return getShellToolDescription('bash', 'zh-CN');
  }

  override tags = [ToolTag.CODE];

  /** A-4（2026-10-18）：能力声明位 —— 执行任意 shell 命令（调用方不再按工具名分支） */
  override sandboxLevel = 'execution' as const;

  /**
   * S6（2026-11-28）：**隔离自证**（权限层 `default` 档据此把 shell 风险从"默认放行"
   * 改为 ask）。免问依据只有两种：① 本次是**只读**命令（不需要隔离）；② 执行门控
   * 确认写隔离覆盖（`executionSandboxCoversAsk`，与 `execute` 同一实现）。
   *
   * 权限层拿到的是**原始命令**（未经 Windows 预处理）⇒ 与执行期可能略有差异；
   * 差异只会让结论更保守（多弹卡），不会放宽任何硬拦截。
   *
   * @param dangerProbeCommand 执行期传入的"危险命令探测串"（默认同 `input.command`）
   */
  sandboxCoversAsk(
    input: Record<string, unknown>,
    dangerProbeCommand?: string
  ): boolean {
    const command =
      typeof input['command'] === 'string' ? input['command'] : '';
    if (command.trim().length === 0) return false;
    // 只读命令：本来就不进写隔离 ⇒ 没有"未隔离执行会改盘"的风险
    if (isReadOnlyBashCommand(command)) return true;
    return this.executionSandboxCoversAsk(
      command,
      dangerProbeCommand ?? command
    );
  }

  /**
   * 执行期门控（**保持 S8-c-2 语义不变**）：非只读 + 平台写隔离生效 + 基命令已登记 +
   * 不属于"写隔离也挡不住"的危险命令。仅用于 `execute` 内跳过 ask 级卡片。
   */
  private executionSandboxCoversAsk(
    command: string,
    dangerProbeCommand: string
  ): boolean {
    return (
      !isReadOnlyBashCommand(command) &&
      isShellWriteIsolationEffective() &&
      // S8-c-2（2026-11-28，§7.4）：未登记基命令不得被"写隔离"默认收编
      isBaseCommandRegistered(command) &&
      !requiresApprovalDespiteSandbox(dangerProbeCommand)
    );
  }

  params: ToolParam[];

  override aliases = ['sh', 'shell'];
  override searchHint = getShellToolSearchHint('bash');
  // D-14（2026-12-18）：由 100000 收紧到 30000（单条 38K 原始 stdout 曾整条进上下文）。
  override maxResultSizeChars = 30000;
  searchTips = ['execute', 'command', 'shell', 'bash'];

  private securityAnalyzer: BashSecurityAnalyzer;

  /** 已批准命令放行缓存（P0-4）：危险命令经审批批准后跳过安全拦截 */
  private approvedRegistry: ApprovedCommandRegistry;

  constructor(
    approvedRegistry: ApprovedCommandRegistry = getApprovedCommandRegistry()
  ) {
    super();
    this.approvedRegistry = approvedRegistry;
    // 第九轮审查 §七 建议 5：一次性的"灰度开关"告警（进程内只打一次）
    warnGraySecuritySwitchesOnce();

    // 动态参数描述（2026-10-19：改为**平台无关**文本 —— 资源 `prompts/zh-CN/tool-params.json`
    // 是跨平台冻结物，原 Windows 专用文案会让 Linux 运行时解析到错误说明，且 CI 的
    // `params:check`（在 ubuntu 生成）与 Windows 生成物必然漂移 ⇒ 改为同时覆盖两平台的说明。
    const commandParamDesc =
      '要执行的命令（按当前平台默认 shell 执行：Windows 使用 cmd.exe —— 路径用 \\、环境变量用 %VAR%；Unix 使用 /bin/sh）';
    const commandParamExample = this.isWindows ? 'dir C:\\Users' : 'ls -la';
    const timeoutPolicy = resolveShellTimeoutPolicy();

    this.params = [
      {
        name: 'command',
        type: 'string',
        description: commandParamDesc,
        required: true,
        default: '',
        example: commandParamExample,
      },
      {
        name: 'timeout',
        type: 'number',
        description: describeShellTimeoutParam('超时时间'),
        required: false,
        default: timeoutPolicy.defaultTimeoutMs,
      },
      {
        name: 'cwd',
        type: 'string',
        description: '工作目录',
        required: false,
        default: undefined,
      },
      {
        name: 'env',
        type: 'object',
        description: '环境变量',
        required: false,
        default: undefined,
      },
    ];

    this.securityAnalyzer = new BashSecurityAnalyzer();
  }

  /**
   * 解析「本次是否免审批」（2026-11-07 真机：命令级白名单批了不生效）。
   *
   * 两个来源，任一命中 ⇒ `bypassAsk`（仅免"重复弹 ask 卡"，硬拦截层照旧全跑）：
   * - `approvedRegistry`：`approve` / `approve_session` 写入的命令哈希缓存；
   * - 持久化规则（`tool_rules.json`，`allowlist_command` / `allowlist_tool` 写入）：
   *   由 `PermissionChecker.isToolAllowed` 按 `contentPattern` / 工具级匹配。
   */
  private async resolveApprovalState(
    command: string,
    sessionId: string | undefined,
    approvalScope: ApprovalScope
  ): Promise<{
    hash: string;
    bypassAsk: boolean;
    source: 'registry' | 'rule' | 'none';
  }> {
    const hash = hashCommandForExecution(command);
    // 2026-11-24：本会话内「该工具都允许」（`allowlist_tool_session`）⇒ 不再重复弹卡。
    // P4 收紧：只覆盖「批准时那条命令的前缀」与「只读命令（含纯只读串联）」；
    // 其余命令照旧走审批。硬拦截（危险命令 / 路径 / 沙箱）仍由下方安全层逐条执行。
    if (
      this.approvedRegistry.isCommandAllowedForSession(
        sessionId,
        'bash',
        command
      )
    ) {
      return { hash, bypassAsk: true, source: 'registry' };
    }
    const registryHit = this.approvedRegistry.isApproved(
      sessionId || '',
      hash,
      approvalScope,
      getActiveTaskId(sessionId)
    );
    if (registryHit) return { hash, bypassAsk: true, source: 'registry' };

    const { isCallAllowedByPersistedRules } =
      await import('@openliri/infra/permission/PermissionManager');
    // G3：带上工作区根 —— 命令级「本工作区永久信任」规则只在同一根下命中
    // 2026-11-14（CI 回归修复）：必须走 `safeProcessCwd()` —— 裸 `process.cwd()` 在
    // "进程工作目录已被删除/移走"时会直接抛 ENOENT，从审批指纹路径冒出去，
    // 绕过下方 cwd 先验的「无法确定工作目录」友好失败（macOS/Windows CI 实测复现）。
    // 取不到根 ⇒ 传空列表：规则不命中 ⇒ 不放行（fail-closed）。
    const processRoot = safeProcessCwd();
    const ruleHit = isCallAllowedByPersistedRules(
      'bash',
      { command },
      undefined,
      processRoot ? [processRoot] : [],
      // F2：会话级暂停时，审批规则不得再折算成"免审批"（否则暂停形同虚设）
      sessionId
    );
    return { hash, bypassAsk: ruleHit, source: ruleHit ? 'rule' : 'none' };
  }

  override async execute(
    input: Record<string, unknown>,
    context: ToolUseContext,
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult<unknown>> {
    const startTime = Date.now();
    // B 类可观测性缺口 ②（2026-10-25）：catch 作用域访问不到 try 块内的 `command`，
    // 故在执行前预存命令摘要，供异常分支落 app.log（含命令预览 + sessionId）。
    let executedCommandPreview: string | undefined;
    // P2-2（2026-11-04）：catch 里需要**完整**命令（`command` 是 try 块内 let，作用域不可见）
    // 才能判断首个 token 是否为 cmd 内置命令。
    let executedCommand: string | undefined;
    // P0-3（#1818）：超时失败文案需要知道本次生效超时值
    let executedTimeoutMs: number | undefined;

    try {
      // 对标CC：Zod输入验证
      const parsedInput = BashInputSchema.safeParse(input);
      if (!parsedInput.success) {
        const errors = parsedInput.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ');
        return createToolResult(`Bash输入验证失败: ${errors}`, {
          newMessages: [
            {
              role: 'system',
              content: `Error: ${errors}`,
            },
          ],
        });
      }

      let { command, cwd, env } = parsedInput.data;
      // P0-3（#1818）：默认值/宿主上限统一取策略单一事实源；超限在安全门/执行前快速失败
      const timeoutPolicy = resolveShellTimeoutPolicy();
      const timeout =
        parsedInput.data.timeout ?? timeoutPolicy.defaultTimeoutMs;
      const timeoutValidationError = validateShellTimeoutRequest(
        timeout,
        timeoutPolicy.maxTimeoutMs
      );
      if (timeoutValidationError) {
        return createToolResult(timeoutValidationError, {
          status: ToolExecutionStatus.FAILURE,
          error: timeoutValidationError,
          failureKind: 'tool_error',
          newMessages: [
            { role: 'system', content: `Error: ${timeoutValidationError}` },
          ],
        });
      }
      executedTimeoutMs = timeout;

      // S1-5（2026-10-11）：**一次性**规范化 —— 审批哈希 / 安全拦截层 / 最终 spawn /
      // 审批卡展示四处共用同一 `StandardizedCommand`（消除 G10/G22 口径漂移）。
      // - `preprocessed` = 最终 spawn 字符串（保留多行/引号原语义）；
      // - `normalized`   = 审批哈希与展示口径（`normalizeCommand` 会折叠换行 ⇒ **不可 spawn**）；
      // - Windows 改写（/tmp→%TEMP%、/dev/null→NUL、全角冒号加引号）**只在 `standardizeCommand` 内发生一次**。
      const wrongShellResult = buildWrongShellRoutingResult(
        this.isWindows ? 'windows-cmd' : 'posix-bash',
        command
      );
      if (wrongShellResult) return wrongShellResult;
      const std: StandardizedCommand = standardizeCommand(command, {
        isWindows: this.isWindows,
      });
      if (std.warnings.some((w) => w.includes('禁止'))) {
        if (isInlineCodeCommand(command)) {
          markEnvironmentLimitation('inline-code-blocked');
        }
        const warningMsg = `BashTool 命令预处理警告:\n${std.warnings.join('\n')}`;
        // LRO-09 步骤 4（2026-10-26）：预处理"禁止"分支**不再返回 success** ——
        // 该分支的命令从未执行，返回成功会让模型误以为已生效、也让熔断器把它当"有推进"。
        // 分类走结构化字段（`safety_blocked`），不解析文案（CS02）。
        return createToolResult(warningMsg, {
          status: ToolExecutionStatus.FAILURE,
          error: warningMsg,
          failureKind: 'safety_blocked',
          newMessages: [
            {
              role: 'system',
              content: `Error: ${warningMsg}`,
            },
          ],
        });
      }
      command = std.preprocessed;
      // B 类可观测性缺口 ②：预存最终 spawn 字符串摘要（见 `executedCommandPreview` 声明处）
      executedCommandPreview = command.slice(0, 200);
      executedCommand = command;
      // 自动修正 cwd 中的 Unix 路径
      if (this.isWindows && cwd) {
        cwd = this.translateWindowsPath(cwd);
      }

      // P0-2（2026-12-08，真机 `session_mxene16h360a2fef4b`）：Windows cmd 下使用
      // `tail/head/wc/sed/awk/xargs/tee` 等 POSIX 工具**执行前**直接拒绝，
      // 给出等价写法，不 spawn。此前是失败后才提示，模型连续白跑 3 轮。
      // ⚠️ 必须放在安全门**之后**：危险命令（如 `rm -rf /`）要先得到 safety_blocked
      // 归类，不能被「命令不存在」提前吞掉（否则安全测试/审计会失真）。

      // W1（2026-10-19）：把工作区信任级别透传给分析器。
      // `analyze(command, trustLevel)` 的信任分级（development/work 下非危险命令不硬拒）
      // 此前在工具路径上恒为 `undefined`（本门只传 command）⇒ 该分支是死代码，
      // 导致受信任工作区里的 `node --version` 等只读命令仍被 allowlist 硬拒。
      // G2（2026-11-03）：进程 cwd 不可读时不得让异常从此处冒出（会掩盖后文真正的
      // "工作目录不可用"报文）；按空路径降级，信任级别回落到默认（保守）。
      const trustLevel = securityIntegrationService.getTrustLevelForPath(
        cwd ?? context?.options?.cwd ?? safeProcessCwd() ?? ''
      );

      // 2026-11-26（用户裁定「沙箱内执行 ⇒ 免审批」）：本次命令**会不会真的进写隔离**。
      // - 判据与执行门控同源：非只读（`isReadOnlyBashCommand`）+ 平台写隔离能力就绪；
      // - 「写隔离也挡不住」的那一类（删除/提权/系统配置…）**仍要人工确认**，见
      //   `requiresApprovalDespiteSandbox`（危险命令减去内联代码形态）；
      // - 只把「ask 级」卡片降级为放行；`deny` / 硬拦截层照旧全跑（见下方 `skipAsk`）。
      const sandboxRequired = !isReadOnlyBashCommand(std.effectiveCommand);
      // S6：执行期只认"非只读 + 写隔离覆盖"（`command` 是危险命令探测串）
      const sandboxCoversAsk = this.executionSandboxCoversAsk(
        std.effectiveCommand,
        command
      );

      // 报告开始执行
      onProgress?.({
        toolUseID: context.toolUseId || 'bash-tool',
        data: createBashProgress('', '', undefined, true, false),
      });

      // S1-1（2026-10-11）：审批绑定执行作用域 + 审批快照（S1-5：快照取自同一 `std`）。
      // - scope：同一命令在不同 cwd / 调用方 env / 平台下**不得**复用同一次批准
      //   （env 仅取**已清洗**调用方 env 的摘要，不落明文）；
      // - snapshot：记录"原始命令 / 规范化命令 / 改写项"，使审批卡与实际执行字符串可对账
      //   （Windows 改写见 `commandNormalization.preprocessWindowsCommand`）。
      const approvalScope: ApprovalScope = {
        platform: process.platform,
        cwd: cwd ?? context?.options?.cwd,
        envDigest: hashEnvForApproval(sanitizeCallerEnv(env || {}).env),
      };
      const approvalSnapshot: ApprovalSnapshot = {
        originalCommand: std.raw,
        normalizedCommand: std.normalized,
        rewrites: std.rewrites,
      };

      // P0-4: 已批准命令放行通道 —— 用户审批批准的命令放行
      // （保留 Zod 输入校验 L333 + Windows 预处理 L351 + 审计日志，见下）
      // P0-2: 统一用 hashCommandForExecution（与提交审批端一致，幂等于已预处理命令）
      const approval = await this.resolveApprovalState(
        command,
        context.sessionId,
        approvalScope
      );
      const approvedHash = approval.hash;
      // S1-2（2026-10-11，G11）：**硬拦截层无条件执行**（下方花括号块恒定进入）。
      // 原实现 `if (!isApproved || revalidateApproved)` 允许"已批准 + 灰度关"整体跳过本层
      // ⇒ 只要把 `FEATURE_BASH_APPROVED_REVALIDATE` 置 false，DENY/危险命令即可被绕过
      //（安全基线可被灰度开关回退）。现语义收敛为：
      // - 硬拦截（路径 / 危险命令 / 危险模式 / AST-危险 / deny / 白名单 / 沙箱）：**恒执行，开关关不掉**；
      // - `bypassAsk` 仅豁免"重复弹 ask 卡"（已批准命令不再重复确认）；
      // - 「复检」= 上面的硬拦截层，**恒定执行**，与批准无关。
      //
      // P0-3（2026-11-06 真机 `session_mw4sdx7ma4abe32ea4`）：原式
      // `isApproved && !feature('BASH_APPROVED_REVALIDATE')` 与 `featureFlags.ts` A2 的
      // 文档语义**相反** —— 默认开（安全基线）⇒ `bypassAsk` 恒 false ⇒ 批准后立刻
      // 重弹同一张 ask 卡（09:44:04 批准 → 30ms 后 `security_analyzer_ask` → 再弹卡），
      // 形成"批准 → 恢复 → 再弹卡"的无限审批环，长任务永远无法推进。
      // 现口径与 A2 文档一致：**批准即免审批交互**；硬拦截一层不少。
      const bypassAsk = approval.bypassAsk;
      // 2026-11-09（真机：用户选「全自动」仍弹命令审批）：权限层的放宽档已在执行入口
      // 自动放行（`policyContext.autoApproved`），但 bash 安全闸的 ask **独立于权限层**。
      // 口径：放宽档下跳过 **ask 级**拦截（analyzer ask / 白名单 ask / 解释器确认），
      // **deny / 危险命令 / 路径越界 / 沙箱白名单等硬拦截一律照跑**。
      const policyAutoApproved = context.policyContext?.autoApproved === true;
      // 2026-11-26（用户裁定「沙箱内执行 ⇒ 免审批」）：命令将在写隔离内执行 ⇒ 同样只跳过
      // **ask 级**拦截（即带审批标记的结果）。deny / 危险命令 / 路径越界 / 沙箱二次校验
      // 等硬拦截**照旧全跑**，因此这不构成"沙箱内可以执行任意命令"。
      const skipAskByPolicy = (block: unknown): boolean =>
        (policyAutoApproved || sandboxCoversAsk) &&
        typeof block === 'object' &&
        block !== null &&
        (block as { requireApproval?: unknown }).requireApproval === true;
      if (sandboxCoversAsk) {
        logger.info('bash: sandbox_covers_approval', {
          sessionId: context.sessionId,
          commandPreview: command.slice(0, 200),
          note: '命令将在平台写隔离内执行 ⇒ 跳过 ask 级卡片；deny/危险命令/硬拦截照旧',
        });
      }
      // P0-4: 放行即需审计记录（session + hash + 命令）确保可追溯
      if (bypassAsk) {
        logger.info('已批准命令放行', {
          sessionId: context.sessionId,
          hash: approvedHash,
          command: command.slice(0, 500),
          bypassAsk,
          approvalSource: approval.source,
          hardBlocksEnforced: true,
        });
      }

      // ── 硬拦截层（S1-2：**恒定执行**，无门禁；已批准仅豁免 ask 分支，不豁免任何硬拦截）──
      // G18（2026-10-11）：原为一个 ~185 行的花括号块，现按"单职责"下沉为 4 个**纯函数**
      //（`./bashSecurityGate`，逐字搬迁、语义不变）：
      //   ① `checkPathSafety`（S1-5 统一口径 `std.paths` + G22 Windows fail-closed）
      //   ② `checkBashDangerousCommand`（危险命令列表 + 危险模式）
      //   ③ `checkAstAndAnalyzer`（安全分析器 + AST + deny/ask；AST 不确定 ⇒ fail-closed 转人工）
      //   ④ `checkWhitelistAndSandbox`（白名单 F3 + 沙箱二次校验 F2）
      // P3-2（复杂度清理）：硬拦截层 4 门 + 解释器守卫按序短路，整体外移为
      // `this.runSecurityGates(...)`（**逐字搬迁**，判定顺序与日志不变）。
      const securityBlock = this.runSecurityGates({
        std,
        command,
        cwd: cwd ?? context?.options?.cwd,
        trustLevel,
        bypassAsk,
        approvalScope,
        approvalSnapshot,
        sessionId: context.sessionId,
        skipAskByPolicy,
        permissionMode: context.policyContext?.permissionMode,
      });
      if (securityBlock) {
        // P2-1：内联代码被硬拦截（非审批卡）⇒ 记入环境快照限制，下次提示直接改道
        if (
          securityBlock.requireApproval !== true &&
          isInlineCodeCommand(command)
        ) {
          markEnvironmentLimitation('inline-code-blocked');
          // #2688：给出结构化可执行替代，避免只剩“命令包含危险操作”而反复试错
          const baseError =
            (securityBlock as { error?: string }).error ??
            '安全检查失败：内联代码被安全策略硬拦截';
          const alternative =
            '提示（可执行替代）：请改用 file_write 将代码写入临时脚本文件，再执行 `python <file.py>` / `node <file.js>`；' +
            '不要使用 `python -c` / `node -e`。如确需内联执行，请在权限/沙箱配置中显式调整策略。';
          const combined = `${baseError}\n${alternative}`;
          return createToolResult(combined, {
            status: ToolExecutionStatus.FAILURE,
            error: combined,
            failureKind: 'safety_blocked',
            newMessages: [{ role: 'system', content: `Error: ${combined}` }],
            metadata: {
              ...((securityBlock as { metadata?: Record<string, unknown> })
                .metadata ?? {}),
              inlineCodeAlternative: 'file_write_then_python_file',
            },
          });
        }
        return securityBlock;
      }

      // P0-2（2026-12-08）：安全门通过后再做 POSIX-on-cmd 预检（不在安全判定之前，
      // 避免把 `rm -rf /` 这类危险命令误归为 env_unavailable）；命中即不 spawn。
      const unavailablePosix = findUnavailablePosixOnCmd(
        std.effectiveCommand,
        this.isWindows ? 'win32' : process.platform
      );
      if (unavailablePosix) {
        // P2-1：Windows cmd 预检确认本机不可用的 POSIX 命令 ⇒ 反向失效环境快照
        markCommandUnavailable(unavailablePosix.token);
        const msg =
          `命令未执行：${buildShellHint({
            shell: 'windows-cmd',
            code: 'wrong_shell',
            command: std.effectiveCommand,
          })}\n` +
          '本工具的**输出已自动截断**，直接运行命令即可，不要用 `| tail` / `| head` 截取。' +
          '按名字找文件优先用 glob 工具，读文件用 file_read，搜索用 grep 工具。';
        logger.info('bash: posix_on_cmd_preflight', {
          sessionId: context.sessionId,
          commandPreview: command.slice(0, 200),
          token: unavailablePosix.token,
        });
        return createToolResult(msg, {
          status: ToolExecutionStatus.FAILURE,
          error: msg,
          failureKind: 'env_unavailable',
          newMessages: [
            {
              role: 'system',
              content: `Error: ${msg}`,
            },
          ],
        });
      }

      // G18 下沉（2026-10-11）：审计 + env 构建 + 执行 + 截断 + 成功结果构造，抽为
      // `this.runCommandAndBuildResult(...)`（逐字搬迁）；其内**不吞异常** ⇒ 仍由本方法
      // 外层 `catch` 统一处理（错误路径语义不变）。
      return await this.runCommandAndBuildResult({
        command,
        cwd,
        env,
        timeout,
        context,
        startTime,
        sandboxRequired,
        // 2026-11-26（fail-closed 配套）：本命令是否已因"沙箱覆盖"免掉审批卡
        approvalSkipped: sandboxCoversAsk,
        onProgress,
        // 2026-12-07：由 `execute`（`std` 在作用域内）预先推导，避免下层重新解析命令
        // 2026-12-15（P0-5）：补相对路径与脚本内字面路径（工作区子目录既有标签不随父目录继承）
        writeTargetDirs: sandboxRequired
          ? (() => {
              const effectiveTargetCwd = expandEnvVarsInPath(
                cwd ?? context?.options?.cwd ?? process.cwd()
              );
              return [
                ...new Set([
                  ...collectWorkspaceWriteTargetsForCommand(
                    command,
                    std.paths,
                    effectiveTargetCwd
                  ),
                  ...collectEnvWriteTargetsForCommand(env, effectiveTargetCwd),
                  ...collectTestRunnerWriteTargetsForCommand(
                    command,
                    effectiveTargetCwd
                  ),
                ]),
              ];
            })()
          : undefined,
      });
    } catch (error) {
      // P3-2（复杂度清理）：失败收尾整体外移（**逐字搬迁**，分类/日志/文案不变）
      const failureResult = this.buildExecuteFailureResult({
        error,
        startTime,
        context,
        executedCommand,
        executedCommandPreview,
        timeoutMs: executedTimeoutMs,
        onProgress,
      });
      recordShellExecution({
        shell: process.platform === 'win32' ? 'windows-cmd' : 'posix-bash',
        status: 'error',
        failureKind:
          (failureResult as { failureKind?: string }).failureKind ===
          'expected_nonzero_exit'
            ? 'expected_nonzero_exit'
            : 'tool_error',
        code: 'bash_error',
        durationMs: ToolUtils.calculateExecutionTime(startTime),
      });
      return failureResult;
    }
  }

  /**
   * P3-2（复杂度清理）：`execute` 的**失败收尾**（从 `execute` 的 catch 逐字外移）。
   *
   * 分支顺序与语义未变：检索无匹配 → 路径不存在 → （补退出码/stdout 事实 + ENOENT 提示
   * + cmd 内置命令提示）→ 检查类命令非零退出分类 → 日志（info / error）→ 失败结果。
   */
  private buildExecuteFailureResult(params: {
    error: unknown;
    startTime: number;
    context: ToolUseContext;
    executedCommand: string | undefined;
    executedCommandPreview: string | undefined;
    timeoutMs?: number;
    onProgress?: ToolCallProgress<any>;
  }): ToolResult<unknown> {
    const {
      error,
      startTime,
      context,
      executedCommand,
      executedCommandPreview,
      onProgress,
    } = params;
    const executionTime = ToolUtils.calculateExecutionTime(startTime);
    const rawMsg = error instanceof Error ? error.message : String(error);
    const stderr = (error as { stderr?: string }).stderr;
    // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：AppError 的 `G1A_*` 是**结构化错误码**，
    // 不是退出码；旧实现直接当 `exitCode` 打印（「退出码: G1A_WIN_INTEGRITY_BLOCKED」）。
    const rawCode = (error as { code?: unknown }).code;
    const sandboxInitDenied = isSandboxInitDeniedError(error);
    const exitCode = typeof rawCode === 'number' ? rawCode : undefined;
    const stdout = (error as { stdout?: string }).stdout;
    // 2026-12-06（近期会话复查）：沙箱写拒绝此前落 `tool_error` ⇒ `classifyTurn` 计 invalid。
    // 由执行层给出**结构化标记**（不解析文案），与安全门同口径归 `safety_blocked`。
    const sandboxWriteDenied =
      (error as { sandboxDenied?: string }).sandboxDenied === 'write';
    // P0-3（#1818）：超时按结构化信号（killed / ETIMEDOUT）识别，不解析输出文案；
    // 给出可行动文案（缩小范围 / 调大 timeout / 改用 task_list-task_output）。
    const isTimeoutFailure =
      (error as { killed?: boolean }).killed === true ||
      rawCode === 'ETIMEDOUT';
    if (isTimeoutFailure) {
      const timeoutMsg = formatShellTimeoutError(params.timeoutMs);
      logger.warn('bash: timeout', {
        sessionId: context.sessionId,
        commandPreview: executedCommandPreview ?? '',
        timeoutMs: params.timeoutMs,
      });
      onProgress?.({
        toolUseID: context.toolUseId || 'bash-tool',
        data: createBashProgress('', timeoutMsg, 1, false, true),
      });
      return ToolUtils.createFailureResult(timeoutMsg, {
        executionTime,
        errorOutput: stderr || timeoutMsg,
        toolName: 'bash',
        executionId: ToolUtils.generateExecutionId('bash'),
        timestamp: Date.now(),
        failureKind: 'tool_error',
        newMessages: [{ role: 'system', content: `Error: ${timeoutMsg}` }],
      });
    }
    // P3（2026-11-04，前端会话跟踪）：**检索无匹配 ≠ 执行失败**。
    // 实测 `dir /b /s /ad 2>nul | findstr /i "mario"` —— findstr 无匹配的约定退出码就是 1，
    // stdout/stderr 均空，却被计为工具失败（3 次即触发 `all-tools-failed` 熔断），
    // 模型只能重复同一调用。判据收窄见 `./searchNoMatch`（exit=1 + 双空 + 末段为检索命令）。
    if (
      isSearchNoMatch({
        command: executedCommand,
        exitCode,
        stdout,
        stderr,
        // 2026-11-09：无管道时，只有"目标文件确实存在"才判无匹配（缺文件仍算失败）
        hasExistingFileTarget: hasExistingSearchFileTarget(
          executedCommand ?? '',
          context?.options?.cwd
        ),
      })
    ) {
      const noMatchMsg =
        '检索无匹配（退出码 1；findstr/grep 的约定：没有匹配项即退出码 1，不是执行失败）';
      logger.info('bash: search_no_match', {
        sessionId: context.sessionId,
        commandPreview: executedCommandPreview ?? '',
      });
      onProgress?.({
        toolUseID: context.toolUseId || 'bash-tool',
        data: createBashProgress('', '', 0, false, true),
      });
      return ToolUtils.createSuccessResult(noMatchMsg, {
        output: noMatchMsg,
        errorOutput: '',
        executionTime,
        toolName: 'bash',
        executionId: ToolUtils.generateExecutionId('bash'),
        timestamp: Date.now(),
        metadata: { emptyResult: true, searchNoMatch: true },
        newMessages: [
          {
            role: 'system',
            content: `Command executed successfully in ${executionTime}ms (no match)`,
          },
        ],
      });
    }
    // F5（2026-11-04，前端会话跟踪）：**路径不存在 ≠ 执行失败**（只读列举类）。
    // 实测 `dir output` / `dir /s /b /ad "…*01_work*"` 全是 `File Not Found`（exit 1），
    // 却被判失败并计入 `all-tools-failed`。判据见 `./pathNotFound`（exit=1 + 缺失文案 + 只读命令）。
    if (
      isPathNotFound({
        command: executedCommand,
        exitCode,
        stderr,
        message: rawMsg,
      })
    ) {
      const missingMsg = buildShellHint({
        shell: this.isWindows ? 'windows-cmd' : 'posix-bash',
        code: 'path_not_found',
        command: executedCommand,
      });
      logger.info('bash: path_not_found', {
        sessionId: context.sessionId,
        commandPreview: executedCommandPreview ?? '',
      });
      onProgress?.({
        toolUseID: context.toolUseId || 'bash-tool',
        data: createBashProgress('', '', 0, false, true),
      });
      return ToolUtils.createSuccessResult(missingMsg, {
        output: missingMsg,
        errorOutput: '',
        executionTime,
        toolName: 'bash',
        executionId: ToolUtils.generateExecutionId('bash'),
        timestamp: Date.now(),
        metadata: { emptyResult: true, pathNotFound: true },
        newMessages: [
          {
            role: 'system',
            content: `Command executed successfully in ${executionTime}ms (path not found)`,
          },
        ],
      });
    }
    // 2026-11-24（会话 session_mwurduuh1b0b38db30 复盘）：**`dir` 无匹配/空目录 ≠ 执行失败**。
    // 实测 `dir /b /s "...\app\src\*SessionStateMachine*" 2>nul` —— 目标确实没有匹配
    // （文件实际在 `packages/infra`），cmd 报 `File Not Found` + exit 1，而 `2>nul` 把唯一
    // 诊断吞掉 ⇒ stdout/stderr 双空；`searchNoMatch`（末段须为检索命令）与 `pathNotFound`
    // （须有 File Not Found 文案）都不命中 ⇒ 被记成工具失败，模型误判"路径不存在"并反复重试。
    if (
      isListingNoMatch({
        command: executedCommand,
        exitCode,
        stdout,
        stderr,
        cwd: context?.options?.cwd,
      })
    ) {
      const listingMsg =
        '列举无匹配（退出码 1；dir 在"没有匹配项/目录为空"时即返回 1，不是执行失败）。' +
        '注意：命令里的 `2>nul` 丢弃了错误输出，无法完全排除"路径不可访问"——' +
        '需要确认时去掉 `2>nul`，或改用 glob 工具按名字搜索。';
      logger.info('bash: listing_no_match', {
        sessionId: context.sessionId,
        commandPreview: executedCommandPreview ?? '',
      });
      onProgress?.({
        toolUseID: context.toolUseId || 'bash-tool',
        data: createBashProgress('', '', 0, false, true),
      });
      return ToolUtils.createSuccessResult(listingMsg, {
        output: listingMsg,
        errorOutput: '',
        executionTime,
        toolName: 'bash',
        executionId: ToolUtils.generateExecutionId('bash'),
        timestamp: Date.now(),
        metadata: { emptyResult: true, listingNoMatch: true },
        newMessages: [
          {
            role: 'system',
            content: `Command executed successfully in ${executionTime}ms (no match)`,
          },
        ],
      });
    }
    // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：**复合只读列举部分成功**。
    // 真机 `dir … 2>nul & echo ==== & dir … 2>nul` 有有效 stdout，却因 exit 1 被判
    // tool_error，模型把"部分成功"读成"全部失败"。这里保留 stdout 并标注事实。
    if (
      isPartialReadonlyListing({
        command: executedCommand,
        exitCode,
        stdout,
        stderr,
      })
    ) {
      const stdoutText = (stdout ?? '').trim();
      const partialMsg =
        '部分列举成功（退出码 1 来自其中一段无匹配/路径不存在；以下为已成功列举的内容）。' +
        '命令含 `2>nul`，无法区分权限错误；需要确认时去掉 `2>nul` 重试。\n' +
        stdoutText;
      logger.info('bash: partial_readonly_listing', {
        sessionId: context.sessionId,
        commandPreview: executedCommandPreview ?? '',
      });
      return ToolUtils.createSuccessResult(partialMsg, {
        output: partialMsg,
        errorOutput: '',
        executionTime,
        toolName: 'bash',
        executionId: ToolUtils.generateExecutionId('bash'),
        timestamp: Date.now(),
        metadata: { partialReadonly: true },
        newMessages: [
          {
            role: 'system',
            content: `Command partially succeeded in ${executionTime}ms (partial readonly listing)`,
          },
        ],
      });
    }
    // 2026-10-31：非 0 退出时**必须**把退出码与 stdout 摘要交回模型。
    // 真机 app.log 单窗口 `bash: execute_error` 120 次，其中大量是
    // `findstr` 无匹配（退出码 1、stdout 为空、stderr 为空）——原消息只有
    // `Command failed: <cmd>`，模型无法区分「检索无命中」与「命令真的失败」，
    // 只能重复同一调用。此处只**补充事实**（退出码 / stdout），不做语义猜测。
    // 注意：stderr 已由 `commandFailedError` 拼进 `rawMsg`（同形 exec 语义）
    // ⇒ 此处只补退出码与 stdout，避免重复。
    const detail = [
      exitCode !== undefined ? `退出码: ${exitCode}` : '',
      stdout?.trim() ? `stdout: ${stdout.trim().slice(0, 300)}` : '',
    ]
      .filter(Boolean)
      .join('；');
    // P0（2026-11-03）：spawn ENOENT 的双因提示 —— cwd 已在执行前校验，仍出现 ENOENT
    // 时最可能是 shell/可执行文件缺失或竞态删除；给出明确分流，避免再次把人带偏。
    const enoentHint =
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? '\n提示: spawn ENOENT 可能来自「cwd 不存在」或「shell 可执行文件缺失」；' +
          '本工具已在执行前校验 cwd，若仍失败请检查 shell 与 PATH。'
        : '';
    // 2026-12-08：命令未找到是**环境事实**，后续分类必须优先于「检查类非零退出」。
    // 反例：`cd app && bun test | tail -40` 里 `bun test` 命中 expected-nonzero，
    // 旧实现会把真正原因（`tail` 不存在）误标成 expected_nonzero_exit。
    const commandNotFound = isCommandNotFoundError(
      exitCode,
      `${rawMsg}\n${stderr ?? ''}`
    );
    // P2-2（2026-11-04）：Windows 上把 cmd 内置命令当 bash 命令用（`dir /b` 等）时给出等价写法。
    // **只在"命令未找到"证据成立时**提示 —— 实测同类命令也有 exit 1（路径不存在）的形态，
    // 那种情况加"这是 cmd 内置命令"会误导模型。
    const cmdHint = buildCmdBuiltinHint(executedCommand, { commandNotFound });
    // 2026-11-24（会话 session_mwurduuh1b0b38db30）：反方向 —— 在 cmd.exe 上写 POSIX 命令
    // （`pwd` / `… | head -3`）没有出路信息，模型只能换写法重试。只认 cmd 专属"未找到"文案。
    const posixHint = buildPosixOnCmdHint(executedCommand, { message: rawMsg });
    // #1840：区分「已知 POSIX 工具缺失（环境层）」与「PowerShell cmdlet/未知命令写错 shell/拼写」
    const unavailablePosixOnCmd = commandNotFound
      ? findUnavailablePosixOnCmd(
          executedCommand,
          this.isWindows ? 'win32' : process.platform
        )
      : null;
    const powershellCmdlet = commandNotFound
      ? findPowerShellCmdletOnCmd(executedCommand, `${rawMsg}\n${stderr ?? ''}`)
      : null;
    const unknownCommand =
      commandNotFound && !unavailablePosixOnCmd && !powershellCmdlet;
    const powershellCmdletHint = powershellCmdlet
      ? buildPowerShellCmdletOnCmdHint(
          executedCommand,
          `${rawMsg}\n${stderr ?? ''}`
        )
      : '';
    const unknownCommandHint = unknownCommand
      ? buildUnknownCommandOnCmdHint({
          command: executedCommand,
          message: `${rawMsg}\n${stderr ?? ''}`,
        })
      : '';
    // P1-4（2026-12-08）：`npx` 命中 npm overrides 冲突 ⇒ 指向 bunx / 仓库脚本
    const npxHint = buildNpxOverrideHint(executedCommand, rawMsg);
    // R4（2026-12-08）：全量测试失败 ⇒ 先跑定向用例（真机同一轮跑了 3 次全量）
    const fullSuiteHint = buildFullSuiteTestHint(executedCommand, exitCode);
    // R7（2026-12-08）：手拼 node_modules/.bin 失败 ⇒ 指向客户端仓库脚本
    const clientTestHint = buildClientTestEntryHint(
      executedCommand,
      `${rawMsg}\n${stderr ?? ''}`
    );
    // 2026-12-06：`dir -la` 这类 POSIX 开关误用（cmd 会报 File Not Found）⇒ 不判"路径不存在"，
    // 在失败回执里给出等价写法。
    const posixSwitchHint = buildCmdPosixSwitchHint(executedCommand);
    // 2026-11-24（会话 session_mwurduuh1b0b38db30）：两条**只补事实**的提示 ——
    // ① `2>nul` 吞掉 stderr ⇒ 无法区分无匹配/权限错误；② `&&` 前段非 0 会跳过其后所有段。
    // 均不改判定（真失败照旧失败），只避免模型把"未执行/无输出"读成"不存在"。
    const suppressedHint = buildStderrSuppressedHint({
      command: executedCommand,
      exitCode,
      stderr,
    });
    const andChainHint = buildAndChainHint({
      command: executedCommand,
      exitCode,
    });
    // 2026-12-06：沙箱初始化/写隔离失败不是命令失败，不能让模型误读成"命令退出码"
    const sandboxInitHint = sandboxInitDenied
      ? '\n提示: 这是沙箱初始化/写隔离失败（不是命令退出码）。请按上面的修复建议处理后重试；' +
        '不要为了绕过失败而切换到无隔离执行。'
      : '';
    // 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：写被沙箱拒绝时旧回执只有堆栈，
    // 模型只能反复同一写法。与 PowerShell 侧同口径补**可照抄**的落点说明（A4）。
    const sandboxWriteHint = sandboxWriteDenied
      ? '\n提示: 写操作被命令沙箱拒绝（仅授权 cwd 与受管落点 ' +
        '`~/.pyapp/{output,downloads,temp,attachments}`）。把产物改写到这些目录；' +
        '`~/.pyapp/media` 不在命令沙箱可写范围 —— 媒体请用 image_generate / media_* 工具产出，' +
        '或写入 temp/output 后用 image_analysis 读取；要改仓库文件请用 file_write（受工作区边界约束）。'
      : '';
    if (sandboxWriteDenied) {
      // P2-1：写拒绝记入环境快照限制（下次系统提示直接说明改道）
      markEnvironmentLimitation('sandbox-write-denied');
    }
    // 2026-12-27 Phase 41：maxBuffer 超限不再只回裸错误 —— 给出可操作改道提示。
    const maxBufferExceeded =
      rawCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
      /stdout maxBuffer length exceeded/i.test(rawMsg);
    const maxBufferHint = maxBufferExceeded
      ? '\n提示: 命令输出超过 16MB 上限已被中止。请缩小目录/文件范围；' +
        '列举或检索文件改用 glob/grep，读文件用 file_read，避免把大量内容直接打印到 stdout。'
      : '';
    const msg =
      (detail ? `${rawMsg}\n（${detail}）` : rawMsg) +
      enoentHint +
      cmdHint +
      posixHint +
      powershellCmdletHint +
      unknownCommandHint +
      npxHint +
      fullSuiteHint +
      clientTestHint +
      posixSwitchHint +
      suppressedHint +
      andChainHint +
      sandboxInitHint +
      sandboxWriteHint +
      maxBufferHint;

    // P1-1（2026-11-06，熔断根因簇）：检查/测试类命令的非零退出是**有效结果**。
    // `tsc` / `bun test` / `eslint` 的"未通过"本来就以非零退出表达；旧实现统一按
    // 工具失败处理 ⇒ 计入 `consecutiveInvalidTurns` ⇒ 真机连续 3 次 tsc 报错即熔断。
    // 这里只改**分类**（失败状态照旧，UI/日志仍可见），供 `classifyTurn()` 判为 progress。
    // 2026-12-08：命令未找到时不得判成 expected_nonzero_exit（优先级修正）。
    const expectedNonzeroExit =
      !commandNotFound &&
      isExpectedNonzeroExit({
        command: executedCommand,
        exitCode,
      });
    // P0-2（2026-11-27，真机 `session_mwz477wj251057474e`）：安装失败 / `where` 探测无此命令
    // ⇒ **环境层**阻塞（本机缺依赖），不得按"模型无效输出"烧 invalid 预算（3 轮即 circuit_breaker）。
    // 判据为命令族 + 非零退出（结构化），不解析错误文案（CS02）。
    const envProbeFailure =
      isEnvironmentProbeFailure({
        command: executedCommand,
        exitCode,
        output: `${rawMsg}\n${stdout ?? ''}\n${stderr ?? ''}`,
      }) ||
      // 2026-12-01（真机 `session_mx4fjfgf793972603c`）：Windows 上 POSIX 工具
      // （`sort` / `uniq` / `head` …）根本不存在 ⇒ `'sort' 不是内部或外部命令`。
      // 这是**本机缺件**，不是模型输出无效 ⇒ 归 `env_unavailable`。
      // 2026-12-08：`commandNotFound` 已包含 exit 127 / cmd 文案，优先于 expected-nonzero。
      // #1840：只把已知 POSIX 工具缺失归环境层；PowerShell cmdlet / 未知命令归 tool_error。
      (!expectedNonzeroExit && unavailablePosixOnCmd !== null);
    // 2026-12-06（P1-B）：命令缺失 ⇒ 环境快照反向失效（下次提示词不再推荐它）
    if (!sandboxInitDenied) {
      const missing = extractMissingCommandName(`${rawMsg}\n${stderr ?? ''}`);
      if (missing) {
        markCommandUnavailable(missing);
      } else if (
        envProbeFailure &&
        executedCommand &&
        /^(?:where|which)\b/i.test(executedCommand.trim())
      ) {
        const name = executedCommand.trim().split(/\s+/)[1];
        if (name) markCommandUnavailable(name);
      }
    }
    // 2026-12-01（真机 `session_mx4j0bqj027f79a7d0`）：`git ls-files --error-unmatch <path>`
    // 非零退出 = **该路径未被跟踪**（事实性结论）⇒ 归 `not_found`，不停留未分类。
    const notFoundProbe =
      !expectedNonzeroExit &&
      !envProbeFailure &&
      isNotFoundProbeFailure({ command: executedCommand, exitCode });

    // B 类可观测性缺口 ②（2026-10-25）：执行异常此前**零 app.log** —— 只返回 failureResult
    // 给模型，排查"命令为什么失败"只能翻会话消息。现补日志（含命令摘要 + stderr 截断）。
    const errorLogMeta = {
      sessionId: context.sessionId,
      commandPreview: executedCommandPreview ?? '',
      error: rawMsg.slice(0, 500),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(sandboxInitDenied ? { errorCode: String(rawCode) } : {}),
      ...(stderr ? { stderr: stderr.slice(0, 300) } : {}),
    };
    if (sandboxInitDenied) {
      // 沙箱初始化/写隔离失败：安全姿态拦截，不按"命令执行失败"统计
      logger.warn('bash: sandbox_init_denied', errorLogMeta);
    } else if (expectedNonzeroExit) {
      logger.info('bash: expected_nonzero_exit', errorLogMeta);
    } else if (envProbeFailure) {
      // 环境层失败单独一条（可统计"本机缺依赖"频次，且不与真实工具故障混在一起）
      logger.warn('bash: env_unavailable', errorLogMeta);
    } else if (notFoundProbe) {
      // 目标不存在是事实性结论（不是工具故障），单独留痕便于统计"模型在猜路径"
      logger.info('bash: not_found_probe', errorLogMeta);
    } else {
      logger.error('bash: execute_error', errorLogMeta);
    }

    // 报告执行错误
    onProgress?.({
      toolUseID: context.toolUseId || 'bash-tool',
      data: createBashProgress('', msg, 1, false, true),
    });

    return ToolUtils.createFailureResult(msg, {
      executionTime,
      errorOutput: stderr || msg,
      toolName: 'bash',
      executionId: ToolUtils.generateExecutionId('bash'),
      timestamp: Date.now(),
      // 2026-12-01（真机 `session_mx4j7x0gb232b2c97b`）：其余真实执行失败兜底 `tool_error`
      // （此前落空 ⇒ 事件层归因缺口；与 ToolResultEntry 的兜底同口径）。
      ...(sandboxInitDenied
        ? { failureKind: 'safety_blocked' as const }
        : sandboxWriteDenied
          ? // P0-2（2026-12-08）：命令已执行（有输出），只是部分写入被沙箱拒绝 ⇒
            // 与"执行前拦截"区分，避免被 steering 判成"未真正执行"。
            { failureKind: 'sandbox_write_denied' as const }
          : expectedNonzeroExit
            ? { failureKind: 'expected_nonzero_exit' as const }
            : envProbeFailure
              ? { failureKind: 'env_unavailable' as const }
              : notFoundProbe
                ? { failureKind: 'not_found' as const }
                : { failureKind: 'tool_error' as const }),
      newMessages: [
        {
          role: 'system',
          content: `Error: ${msg}`,
        },
      ],
    });
  }

  /**
   * P3-2（复杂度清理）：硬拦截层 4 门 + 解释器守卫，按序短路（从 `execute` **逐字外移**）。
   *
   * 判定顺序、日志 key/字段、`skipAskByPolicy` 的"只跳 ask 不跳 deny"口径均未变：
   * ① `checkPathSafety` → ② `checkBashDangerousCommand` → ③ PowerShell 包裹（G-07）
   * → ④ `checkAstAndAnalyzer` → ⑤ `checkWhitelistAndSandbox` → ⑥ `checkInterpreterGuard`。
   *
   * @returns 需中断执行的拦截结果；`null` ⇒ 全部放行。
   */
  private runSecurityGates(params: {
    std: StandardizedCommand;
    command: string;
    /** 已回退的生效 cwd（工具参数优先，其次上下文） */
    cwd: string | undefined;
    trustLevel: string | undefined;
    bypassAsk: boolean;
    approvalScope: ApprovalScope;
    approvalSnapshot: ApprovalSnapshot;
    sessionId: string | undefined;
    skipAskByPolicy: (block: unknown) => boolean;
    /** B1（2026-11-18）：会话权限档（仅 default 档做「读/搜走专用工具」纠正） */
    permissionMode?: string;
  }): ToolResult<unknown> | null {
    const {
      std,
      command,
      cwd,
      trustLevel,
      bypassAsk,
      approvalScope,
      approvalSnapshot,
      sessionId,
      skipAskByPolicy,
      permissionMode,
    } = params;

    /**
     * 2026-11-24（真机 `session_mwrf18pu00456e0f2b`）：**审批终局预检**。
     *
     * 返回非 null ⇒ 该命令即便批准也会被后续硬拦截否决 ⇒ 直接返回拦截结果（不发审批卡）。
     * 口径与"批准后重放"完全一致（同一 `checkWhitelistAndSandbox`，仅 `bypassAsk=true`）。
     */
    const approvalPreflight = (
      candidate: ToolResult<unknown>
    ): ToolResult<unknown> | null => {
      if (candidate.requireApproval !== true) return null;
      const blocked = checkApprovalWouldBeBlocked({
        command,
        std,
        approvalScope,
        approvalSnapshot,
        // S3/A1（2026-11-30）：与"批准后重放"同源 —— 分析器 / 路径 / 危险命令 / PS 包裹
        // 一并预检（此前只跑白名单 + 沙箱，`find -exec` 等仍会白批一次）。
        analyzer: this.securityAnalyzer,
        ...(cwd ? { cwd } : {}),
        ...(trustLevel ? { trustLevel } : {}),
      });
      if (!blocked) return null;
      logger.warn('bash: approval_preflight_blocked', {
        sessionId,
        commandPreview: command.slice(0, 200),
        reason: blocked.metadata?.['reason'],
      });
      return blocked;
    };

    const pathBlock = checkPathSafety(std);
    if (pathBlock) {
      // 2026-10-25（预存台账 B 类可观测性缺口）：拦截事件此前**零日志** —— 只落会话消息、
      // 不进 app.log（用户会话 `session_mvl0d0a3d6e2e9a764` 实证），排查"命令被安全策略拦截"
      // 只能翻 messages.jsonl。现按 `powershell_wrapper_blocked` 先例补 warn，
      // 字段同构：sessionId + commandPreview + reason。
      logger.warn('bash: security_gate_blocked', {
        sessionId,
        commandPreview: command.slice(0, 200),
        reason: pathBlock.metadata?.['reason'],
      });
      return appendReadOnlyProbeHint(pathBlock, command);
    }

    const dangerBlock = checkBashDangerousCommand(command);
    if (dangerBlock) {
      logger.warn('bash: security_gate_blocked', {
        sessionId,
        commandPreview: command.slice(0, 200),
        reason: dangerBlock.metadata?.['reason'],
      });
      return appendReadOnlyProbeHint(dangerBlock, command);
    }

    // G-07（2026-10-19）：`powershell/pwsh -Command "…"` 的内层脚本复用 PowerShellTool
    // 的安全链（分析器 → 白名单 → 沙箱）；`-EncodedCommand` 等不可检查形态 fail-closed。
    const psWrapperBlock = checkPowerShellWrapper(
      command,
      cwd,
      // 2026-10-31：把同一信任级别交给内层 PowerShell 安全链（口径一致）
      trustLevel
    );
    if (psWrapperBlock) {
      if (skipAskByPolicy(psWrapperBlock)) {
        logger.info('bash: policy_auto_skip_ask', {
          sessionId,
          commandPreview: command.slice(0, 200),
          reason: 'powershell_wrapper_ask',
        });
      } else {
        logger.warn('bash: powershell_wrapper_blocked', {
          sessionId,
          commandPreview: command.slice(0, 200),
        });
        // 2026-11-24：升级确认前先预检"批准后是否真能执行"（壳包裹 PowerShell 会被硬拦截④否决）
        const preflightBlock = approvalPreflight(psWrapperBlock);
        if (preflightBlock)
          return appendReadOnlyProbeHint(preflightBlock, command);
        return psWrapperBlock;
      }
    }

    const analysisBlock = checkAstAndAnalyzer({
      command,
      bypassAsk,
      approvalScope,
      approvalSnapshot,
      analyzer: this.securityAnalyzer,
      trustLevel,
      cwd,
      ...(permissionMode ? { permissionMode } : {}),
      // FIX-15：单条 PowerShell 包裹已由上一道闸（G-07）用 PowerShell 安全链判定过；
      // 2026-11-09：委托范围扩到「只读 `cd` 前缀 + 单条包裹」（见 `isDelegatedPowerShellCommand`）
      delegatedSinglePowerShell: isDelegatedPowerShellCommand(command),
    });
    if (analysisBlock) {
      // 2026-10-25（与 path/danger 分支同源补日志）：分析器 deny / AST 拦截事件落 app.log，
      // 字段同构（reason 区分 deny 与 ask/inconclusive 等来源）。
      const skip = skipAskByPolicy(analysisBlock);
      if (skip) {
        logger.info('bash: policy_auto_skip_ask', {
          sessionId,
          commandPreview: command.slice(0, 200),
          reason: analysisBlock.metadata?.['reason'],
        });
      } else {
        logger.warn('bash: security_gate_blocked', {
          sessionId,
          commandPreview: command.slice(0, 200),
          reason: analysisBlock.metadata?.['reason'],
        });
      }
      if (!skip) {
        // 2026-11-24：审批卡只在"批准后真能执行"时出现（详见 `approvalPreflight`）
        const preflightBlock = approvalPreflight(analysisBlock);
        if (preflightBlock)
          return appendReadOnlyProbeHint(preflightBlock, command);
        return appendReadOnlyProbeHint(analysisBlock, command);
      }
    }

    const whitelistBlock = checkWhitelistAndSandbox(command, std, {
      // N-19（2026-11-07）：沙箱的"解释器内联执行"从硬拒改为升级人工确认
      bypassAsk,
      approvalScope,
      approvalSnapshot,
    });
    if (whitelistBlock) {
      // 2026-10-25（B 类可观测性缺口 ①）：白名单 F3 / 沙箱二次校验 F2 拦截事件此前**零日志**
      // —— 只落会话消息、不进 app.log（用户会话 `session_mvl0d0a3d6e2e9a764` 实证"bash 命令
      // 被安全策略拦截"无迹可查）。与 path/danger/ast 三分支同构补齐。
      const skip = skipAskByPolicy(whitelistBlock);
      if (skip) {
        logger.info('bash: policy_auto_skip_ask', {
          sessionId,
          commandPreview: command.slice(0, 200),
          reason: whitelistBlock.metadata?.['reason'],
        });
      } else {
        logger.warn('bash: security_gate_blocked', {
          sessionId,
          commandPreview: command.slice(0, 200),
          reason: whitelistBlock.metadata?.['reason'],
        });
      }
      if (!skip) return appendReadOnlyProbeHint(whitelistBlock, command);
    }

    // R-06（2026-12-05 事故 `session_mxa7h10r0a91d1ba17`）：解释器执行脚本前扫描脚本内容。
    // 事故链条：`bun run output/il-probe40.ts` 的脚本遍历 `~/.pyapp` 并把每个文件覆盖成 1 字节；
    // 命令层判据看不到脚本正文 ⇒ 这里对“解释器 + 脚本文件”形态补一层内容门（命中转人工确认）。
    const scriptBlock = checkScriptExecutionSafety({
      command,
      ...(cwd ? { cwd } : {}),
      ...(sessionId ? { sessionId } : {}),
      isApproved: bypassAsk,
      approvalScope,
      approvalSnapshot,
    });
    if (scriptBlock) {
      const scriptReason = String(
        scriptBlock.metadata?.['reason'] ?? 'script_destructive'
      );
      if (skipAskByPolicy(scriptBlock)) {
        logger.info('bash: policy_auto_skip_ask', {
          sessionId,
          commandPreview: command.slice(0, 200),
          reason: scriptReason,
        });
      } else {
        logger.warn('bash: security_gate_blocked', {
          sessionId,
          commandPreview: command.slice(0, 200),
          reason: scriptReason,
        });
        // 2026-12-06（审批可执行性契约）：脚本内容门也是 ask 出口 ⇒ 先预检
        // "批准后是否仍会被硬拦截"；会则直接返回硬拦截，避免空转审批卡。
        return approvalPreflight(scriptBlock) ?? scriptBlock;
      }
    }

    // A4（2026-10-09）：高能力解释器命令不得仅凭"白名单内"自动放行
    // G18 下沉（2026-10-11）：抽为 `checkInterpreterGuard(...)`（含 O1-B2 观测日志），语义不变。
    const interpreterBlock = checkInterpreterGuard({
      std,
      isApproved: bypassAsk,
      approvalScope,
      approvalSnapshot,
      sessionId,
    });
    if (interpreterBlock) {
      if (!skipAskByPolicy(interpreterBlock)) return interpreterBlock;
      logger.info('bash: policy_auto_skip_ask', {
        sessionId,
        commandPreview: command.slice(0, 200),
        reason: 'interpreter_confirm_ask',
      });
    }

    return null;
  }

  /**
   * 审计 + 环境构建 + **执行** + 输出截断 + 成功结果构造（G18 下沉，2026-10-11）。
   *
   * ⚠️ 本方法**不捕获异常** —— 由 `execute` 的外层 `catch` 统一处理（错误路径语义不变）。
   * 逐字搬迁自原 `execute` 尾部，含：F5/A1 审计、G3 cwd 回退、A3/§五 env 清洗（单一事实源
   * `buildBashSpawnEnv`）、K-5 maxBuffer 硬防线、R21 取消信号、K-5 二次软截断。
   */
  private async runCommandAndBuildResult(params: {
    command: string;
    cwd: string | undefined;
    env: Record<string, string> | undefined;
    timeout: number;
    context: ToolUseContext;
    startTime: number;
    /** 2026-11-26：非只读命令强制写隔离（由 `execute` 前段统一判定，避免两处口径漂移） */
    sandboxRequired: boolean;
    /** 2026-11-26：审批卡是否已因"沙箱覆盖"免掉（执行期无法隔离时按 fail-closed 拒绝） */
    approvalSkipped: boolean;
    /** 2026-12-07：命令路径推导出的工作区既有目录（Windows 写隔离补授权） */
    writeTargetDirs?: string[];
    onProgress?: ToolCallProgress<any>;
  }): Promise<ToolResult<unknown>> {
    const {
      command,
      cwd,
      env,
      timeout,
      context,
      startTime,
      sandboxRequired,
      approvalSkipped,
      writeTargetDirs,
      onProgress,
    } = params;

    // R-09（2026-12-05）：写能力命令执行前建立控制面恢复基线（去重；失败不阻断执行）。
    if (sandboxRequired) {
      try {
        await snapshotControlPlaneFiles();
      } catch (error) {
        // @ignore-catch 备份失败不阻断命令（安全兜底由授权门禁/脚本门负责）
        logger.warn('bash: control-plane-pre-shell-snapshot-failed', {
          sessionId: context.sessionId,
          error: String(error),
        });
      }
    }

    // F5 修复：操作审计日志
    // A1（2026-10-09）：sessionId 必须取 context.sessionId（此前误用 toolUseId，
    // 导致 CompleteSecuritySystem 按会话归集/检索失效）。
    completeSecuritySystem.auditAction({
      sessionId: context.sessionId || 'unknown',
      action: 'bash_execute',
      actor: 'system',
      target: command.substring(0, 200),
      result: 'allowed',
      level: 1,
      details: `BashTool execute: ${command.substring(0, 100)}`,
    });

    // 对标CC：支持 cwd 参数（env / timeout 由 execBashCommand 直接接收，不再经 execOptions）
    const execOptions: ExecOptions = {};

    if (cwd) {
      // 2026-12-07：展开 `%VAR%` / `${VAR}` 后再交给 spawn（否则只在先验时常量展开，
      // 实际 spawn 仍拿字面 `%TEMP%` ⇒ ENOENT）。
      execOptions.cwd = expandEnvVarsInPath(cwd);
    } else if (context?.options?.cwd) {
      // G3：cwd 隔离——工具参数未指定 cwd 时，回退上下文 options.cwd
      //（worktree 隔离 / 会话工作目录），使 bash 在隔离目录内执行。
      execOptions.cwd = context.options.cwd;
    }

    // P0（2026-11-03，`dev_docs/20261103/工具cwd无效根因与修复方案-20261103.md`）：
    // **spawn 前 cwd 先验**。会话/项目工作目录指向不存在的路径时，`exec` 的 spawn 会抛
    // `ENOENT … uv_spawn 'C:\Windows\system32\cmd.exe'` —— 把"cwd 无效"误报成"可执行文件缺失"，
    // 实测一次会话里因此连续失败 ≥12 次并带偏排查方向。这里复用统一的可访问性判定
    // （含"盘符不一致 / 上级目录缺失"诊断），在 spawn 之前给出**可操作**的失败。
    // **不**静默降级到别的目录执行：那会在错误目录产生副作用（LRO-06 的同类事故）。
    // `ExecOptions.cwd` 的类型是 `string | URL`；本工具只写字符串 ⇒ 这里收窄
    //
    // G2（2026-11-03）：**显式 cwd 缺省时不可跳过校验**。此时 spawn 实际使用进程工作目录
    // （`process.cwd()`）；进程启动目录被移走/删除后它仍返回旧路径，spawn 同样抛
    // `ENOENT … uv_spawn`（导出记录里「未指定 cwd ⇒ 也 ENOENT」的对照实验即此形态）。
    // ⇒ 两种情况一并先验；连 `process.cwd()` 都读不到时按不可用处理（不猜默认目录）。
    const explicitCwd =
      typeof execOptions.cwd === 'string'
        ? expandEnvVarsInPath(execOptions.cwd)
        : undefined;
    // 显式 cwd 缺省 ⇒ 实际生效的是进程工作目录（读不到时 `safeProcessCwd` 返回 undefined，
    // 交给下方失败分支，不猜默认目录）
    const effectiveCwd = explicitCwd ?? safeProcessCwd();
    const cwdLabel = explicitCwd ? 'Bash 工作目录' : 'Bash 进程工作目录';
    const cwdRetryHint = explicitCwd
      ? '可用 cwd 参数指定真实存在的目录后重试'
      : '当前进程的工作目录已失效，请显式传 cwd 参数或重启服务';

    if (!effectiveCwd) {
      const message =
        'Bash 无法确定工作目录：显式 cwd 为空且进程工作目录不可读（原目录可能已被删除或移走）' +
        `\n（这不是 cmd.exe 缺失：${cwdRetryHint}）`;
      logger.warn('bash: cwd_inaccessible', {
        sessionId: context.sessionId,
        cwd: '',
        reason: 'process cwd unreadable',
      });
      return createToolResult(message, {
        status: ToolExecutionStatus.FAILURE,
        error: message,
        failureKind: 'tool_error',
        newMessages: [{ role: 'system', content: `Error: ${message}` }],
      });
    }

    {
      const cwdCheck = checkPathAccessibility(effectiveCwd, cwdLabel);
      // 存在性（checkPathAccessibility）+ **可作 cwd**（必须是目录）两道；缺任一道都会让
      // spawn 抛 ENOENT / ENOTDIR，且报错指向 shell 而不是路径。
      const exists = cwdCheck.accessible;
      const usableAsCwd = exists && isDirectoryPath(cwdCheck.resolvedPath);
      if (!usableAsCwd) {
        const suggestions = cwdCheck.suggestions?.length
          ? `\n建议: ${cwdCheck.suggestions.join('; ')}`
          : '';
        const message =
          (exists
            ? `${cwdLabel}不是目录: ${cwdCheck.resolvedPath}`
            : (cwdCheck.reason ??
              (explicitCwd ? '工作目录不可访问' : '进程工作目录不可访问'))) +
          suggestions +
          `\n（这不是 cmd.exe 缺失：${cwdRetryHint}）`;
        logger.warn('bash: cwd_inaccessible', {
          sessionId: context.sessionId,
          cwd: effectiveCwd,
          reason: cwdCheck.reason ?? '',
        });
        return createToolResult(message, {
          status: ToolExecutionStatus.FAILURE,
          error: message,
          // 可恢复：模型可用显式 cwd 重试 ⇒ 走 invalid 预算，避免熔断把恢复机会掐掉
          failureKind: 'tool_error',
          newMessages: [{ role: 'system', content: `Error: ${message}` }],
        });
      }
    }

    // 构建环境变量：Windows 上设置 git SSL 后端为 schannel
    // A3（2026-10-09）：剥离父进程继承的敏感 env（*_API_KEY / *SECRET* / *TOKEN* /
    // SSH_AUTH_SOCK / 云凭据等），避免密钥泄露进子进程。
    // 剥离清单**单一事实源**：`@openliri/infra/security` 的 stripSensitiveEnv（与 hooks 侧同源，避免第二份）。
    //
    // 第九轮审查 §五（2026-10-09，缺陷 #5 修复）：**调用方显式传入的 env 不再直接合并**
    // —— 原 `{ ...stripSensitiveEnv(process.env), ...(env || {}) }` 允许调用方（模型可控输入）
    // **覆盖**已剥离项。现对调用方 env 施加**同一套策略**（敏感键）+ 额外剥离**执行控制键**
    // （PATH / NODE_OPTIONS / PYTHONPATH / BASH_ENV / LD_PRELOAD … ⇒ 命令文本不变但实际
    // 执行语义改变）。被剥离项**留痕**（debug），不静默丢弃（CS03-002）。
    const { env: mergedEnv, stripped: strippedCallerEnv } = buildBashSpawnEnv(
      env,
      { isWindows: this.isWindows }
    );
    if (strippedCallerEnv.length > 0) {
      logger.warn('bash: caller env 含受保护键，已剥离', {
        sessionId: context.sessionId,
        stripped: strippedCallerEnv,
      });
    }

    // K-5 P1 内存治理：硬 maxBuffer 防线（防止 child_process 内部无限制 buffer 暴涨）
    // 调用方显式传的 maxBuffer 优先（测试/特殊场景可调），否则默认 16MB
    const maxBuffer = Number.isFinite(
      (execOptions as { maxBuffer?: number }).maxBuffer
    )
      ? (execOptions as { maxBuffer: number }).maxBuffer
      : BASH_EXEC_MAX_BUFFER_BYTES;

    // 2026-11-26（用户裁定）：**凡「非只读」命令一律强制进平台沙箱**（不再由 bashEnabled 决定）。
    // 判定在 `execute` 前段统一算出（`sandboxRequired`，与审批豁免同源），此处只接线：
    // `python -c …` / `rmdir …` / 写命令都进沙箱；`dir` / `ls` / `git status` 等只读不进。
    // 沙箱不可用 ⇒ 降级 plain（保留审批卡）+ `bash: sandbox_required_unavailable` 告警。
    const { stdout: rawStdout, stderr: rawStderr } = await execBashCommand({
      command,
      cwd: typeof execOptions.cwd === 'string' ? execOptions.cwd : undefined,
      ...(writeTargetDirs && writeTargetDirs.length > 0
        ? { writeTargetDirs }
        : {}),
      env: mergedEnv,
      timeoutMs: timeout,
      maxBufferChars: maxBuffer,
      sandboxRequired,
      approvalSkipped,
      // R21（2026-10-09）：把会话取消信号接入执行链 ⇒ 取消/中断时强杀**进程树**
      //（否则 shell 与孙进程会继续运行成为孤儿；信号来源见 `ToolUseContext.abortController`）
      ...(context?.abortController?.signal
        ? { signal: context.abortController.signal }
        : {}),
    });
    // K-5 P1 二次软截断：即使 exec maxBuffer 没触发（Unicode 多字节/流式拆分），
    // 也在此按字节 slice 到 2MB + 末尾 20KB，避免 LLM 上下文和 ToolResultBudget 爆掉
    // INV-EC-O3（2026-12-11）：截断与编码损坏都必须**归因**。截断判据取阈值模块的
    // 同一实现（不在此复写阈值），编码损坏由 `composeShellOutputWithIntegrity` 检测
    //（U+FFFD 替换字符 = 解码已损坏的硬指纹）。
    const truncatedStreams: Array<'stdout' | 'stderr'> = [];
    if (isBashOutputOverSoftLimit(rawStdout)) truncatedStreams.push('stdout');
    if (isBashOutputOverSoftLimit(rawStderr)) truncatedStreams.push('stderr');
    const stdout = applyBashOutputSoftTruncate(rawStdout as string, 'stdout');
    const stderr = applyBashOutputSoftTruncate(rawStderr as string, 'stderr');

    const { output, integrity } = composeShellOutputWithIntegrity({
      stdout,
      stderr,
      truncatedStreams,
    });
    const executionTime = ToolUtils.calculateExecutionTime(startTime);

    // LRO-10（2026-10-26）：成功但完全无输出 ⇒ 结构化标记 + 提示（状态仍是成功）
    const emptyResult = isEmptyOutput(stdout, stderr);
    if (emptyResult) {
      logger.info('bash: empty_result', {
        sessionId: context?.sessionId,
        commandPreview: command.slice(0, 200),
      });
    }
    if (integrity.encodingDamaged) {
      // 归因留痕：真机排查时需要知道"哪条命令、坏在哪一段、坏了多少"
      logger.warn('bash: output_encoding_damaged', {
        sessionId: context?.sessionId,
        commandPreview: command.slice(0, 200),
        replacementCount: integrity.replacementCount,
        damagedStreams: integrity.damagedStreams,
        replacementSourceAmbiguous: integrity.replacementSourceAmbiguous,
      });
    }

    // 报告执行完成
    onProgress?.({
      toolUseID: context.toolUseId || 'bash-tool',
      data: createBashProgress(stdout, stderr, 0, false, true),
    });

    recordShellExecution({
      shell: process.platform === 'win32' ? 'windows-cmd' : 'posix-bash',
      status: 'success',
      failureKind: 'success',
      code: 'ok',
      durationMs: executionTime,
    });
    // 对标CC：返回元数据丰富的结果
    return ToolUtils.createSuccessResult(
      emptyResult ? EMPTY_OUTPUT_HINT : output,
      {
        output: emptyResult ? EMPTY_OUTPUT_HINT : output,
        errorOutput: stderr,
        executionTime,
        toolName: 'bash',
        executionId: ToolUtils.generateExecutionId('bash'),
        timestamp: Date.now(),
        // INV-EC-O3：截断以工具结果既有结构化标记表达（与 GrepTool 同口径）
        ...(integrity.truncated ? { truncated: true } : {}),
        // LRO-10：空输出是**事实标记**，不是失败（前端/审计可据此区分"跑了但没信息"）
        // INV-EC-O3：内容完整性同样落 metadata（命令跑完 ⇒ success 仍为 true，
        // 但"内容坏过/被截断"不得静默）
        ...(emptyResult || integrity.encodingDamaged || integrity.truncated
          ? {
              metadata: {
                ...(emptyResult ? { emptyResult: true } : {}),
                ...(integrity.encodingDamaged || integrity.truncated
                  ? { contentIntegrity: integrity }
                  : {}),
              },
            }
          : {}),
        newMessages: [
          {
            role: 'system',
            content: emptyResult
              ? `Command executed successfully in ${executionTime}ms (no output)`
              : `Command executed successfully in ${executionTime}ms`,
          },
        ],
      }
    );
  }

  // G18（2026-10-11）：5 个安全门（`checkPathSafety` / `checkDangerousCommand` / `checkAstAndAnalyzer` /
  // `checkWhitelistAndSandbox` / `checkInterpreterGuard`）已整体外移为 `./bashSecurityGate` 的**纯函数**
  //（**逐字搬迁**，语义不变；`checkAstAndAnalyzer` 的分析器由 `execute` 以参数传入）。

  /**
   * 检查命令是否安全
   */
  checkSecurity(command: string) {
    return this.securityAnalyzer.analyze(command);
  }

  /**
   * 检查是否为只读命令
   */
  override isReadOnly(input?: Record<string, unknown>): boolean {
    const command = input?.command as string;
    return this.securityAnalyzer.isReadOnlyCommand(command);
  }

  /**
   * 检查是否并发安全
   */
  override isConcurrencySafe(input?: Record<string, unknown>): boolean {
    return false;
  }

  /**
   * 检查是否是搜索或读取命令
   */
  override isSearchOrReadCommand(input: Record<string, unknown>): {
    isSearch: boolean;
    isRead: boolean;
    isList?: boolean;
  } {
    const command = input?.command as string;
    if (!command) {
      return { isSearch: false, isRead: false };
    }

    const classification = analyzeBashCommandType(command);
    return {
      isSearch: classification.isSearch,
      isRead: classification.isRead,
      isList: classification.isList,
    };
  }

  /**
   * 准备权限匹配器
   */
  override async preparePermissionMatcher(
    input: Record<string, unknown>
  ): Promise<(pattern: string) => boolean> {
    const command = (input?.command as string) || '';
    return (pattern: string) => {
      const regexPattern = pattern.replace(/\*/g, '.*');
      const regex = new RegExp(`^${regexPattern}$`);
      return regex.test(command);
    };
  }

  /**
   * 获取用户可见的工具名称
   */
  override userFacingName(input?: Partial<Record<string, unknown>>): string {
    const command = (input?.command as string) || '';
    if (command) {
      return `Bash: ${command}`;
    }
    return this.name;
  }

  /**
   * 获取工具用于自动分类器的输入
   */
  override toAutoClassifierInput(input: Record<string, unknown>): unknown {
    return (input?.command as string) || '';
  }

  /**
   * 获取工具完整信息 - 对标CC源码 getInfo 实现
   */
  override getInfo(): {
    name: string;
    description: string;
    params: ToolParam[];
    aliases?: string[];
    searchTips?: string[];
    enabled: boolean;
    readOnly: boolean;
    destructive: boolean;
    concurrencySafe: boolean;
    deferred: boolean;
    alwaysLoad: boolean;
    interruptBehavior: InterruptBehavior;
    maxResultSizeChars?: number;
  } {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      aliases: this.aliases,
      searchTips: this.searchTips,
      enabled: this.isEnabled(),
      readOnly: this.isReadOnly(),
      destructive: this.isDestructive ? this.isDestructive() : false,
      concurrencySafe: this.isConcurrencySafe(),
      deferred: this.shouldDefer || false,
      alwaysLoad: this.alwaysLoad || false,
      interruptBehavior: 'block' as const,
      maxResultSizeChars: this.maxResultSizeChars,
    };
  }

  /**
   * 翻译 Unix 绝对路径为 Windows 路径
   */
  private translateWindowsPath(unixPath: string): string {
    let result = unixPath;
    if (result.startsWith('/tmp')) {
      result = result.replace(
        /^\/tmp/,
        process.env['TEMP'] || 'C:\\Windows\\Temp'
      );
    } else if (result.startsWith('/home/') || result.startsWith('/Users/')) {
      result = result.replace(
        /^\/(home|Users)\/[^/]+/,
        process.env['USERPROFILE'] || 'C:\\Users\\Default'
      );
    }
    return result;
  }
}
