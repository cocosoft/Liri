/**
 * Bash 安全分析器
 *
 * 参考 cc_code/backend/tools/BashTool/bashSecurity.ts 实现
 * 提供多层次的命令安全检查
 *
 * 使用Rust原生库进行高性能模式匹配（编译时零依赖C FFI）
 * 当原生库不可用时自动降级为TypeScript模式匹配
 */

import { checkBashAllowlist } from './BashAllowlistMatcher';
import {
  checkCompoundReadOnly,
  type CompoundReadOnlyVerdict,
} from './compoundReadOnly';
// P3-2/T2b（2026-11-16）：先剥壳再判定（`bash -lc` / `sh -c` / `cmd /c` / `env`）
import { unwrapShellCommand } from './shellUnwrap';

/** 剥壳递归上限（`env bash -lc "…"` 这类双层已足够；再深一律按原判） */
const MAX_SHELL_UNWRAP_DEPTH = 2;

/**
 * 原生分析器句柄。**三态**：`undefined` = 未尝试加载；`null` = 加载失败/不可用；函数 = 可用。
 *
 * ⚠️ 第九轮审查 §十-1（2026-10-09，**缺陷 #1 的跨层同类**）：原实现把哨兵**初始化为 `null`**、
 * 却用 `=== undefined` 判定 ⇒ 条件**恒假** ⇒ `lazyInitNative()` 永远直接返回 `null` ⇒
 * **原生分析器从未被使用**（永远走 TS 降级），且 `getNativeStatus()` 因 `nativeDegraded` 默认
 * `false` 而**谎报"未降级"**。此处与 `security/bash/BashAST.ts` 同款三态修正。
 *
 * 由 `app/tests/security/crossLayerSecurityConsistency.test.ts` 守护（专项 A #7）。
 */
let nativeAnalyzeSave: ((command: string) => object | null) | null | undefined;

/** 原生加载是否失败（供可观测/测试；与 `BashAST` 的 `nativeLoadFailed` 同义） */
let nativeLoadFailed = false;
/** 原生分析被真实调用次数 */
let nativeCallCount = 0;
/** TS 降级分析次数 */
let tsFallbackCount = 0;

/** 原生分析入口来源（app 启动期经 `wireSecurityNativeBridges` 注入；未注入 ⇒ 按"不可用"降级） */
let nativeAnalyzerLoader:
  | (() => ((command: string) => object | null) | null)
  | null = null;

/**
 * N-16（2026-11-07 真机）：命令里是否存在**引号外**的分号。
 *
 * 原生分析器的 `semicolon_chaining` 只按 `"; "` / ";\n" 子串判定，不区分引号 ⇒
 * `node -e "const a=1; const b=2"`（真机长任务的实际写法）被判"注入攻击"并**硬拒**，
 * 连续两轮后 `turn_blocked (consecutive environment-blocked turn)`。
 *
 * 语义依据：引号内的 `;` 是**参数内容**（整段引号是一个 argv），不构成 shell 链式执行。
 * 只对分号做剥离；`$(...)` / 反引号在双引号内**仍会执行**，故其余注入类型保持原判。
 */
export function hasUnquotedSemicolon(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      // 双引号内的 `\"` 是转义，不结束引号（cmd/POSIX 共有约定）
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ';') return true;
  }
  return false;
}

/**
 * 注入原生分析能力来源（app 启动期调用；`null` = 撤销，测试用）。
 *
 * 注入会**清空**上一次的解析结果与降级状态，避免沿用旧句柄。
 */
export function setNativeBashAnalyzerLoader(
  loader: (() => ((command: string) => object | null) | null) | null
): void {
  nativeAnalyzerLoader = loader;
  nativeAnalyzeSave = undefined;
  nativeLoadFailed = false;
}

function lazyInitNative() {
  if (nativeAnalyzeSave === undefined) {
    if (!nativeAnalyzerLoader) {
      nativeAnalyzeSave = null;
      nativeLoadFailed = true;
      nativeDegraded = true;
      nativeDegradeReason = '未注入原生分析器（app 启动期未接线）';
      logger.warn('Rust原生安全分析器不可用，降级为TypeScript分析', {
        reason: nativeDegradeReason,
      });
      return nativeAnalyzeSave;
    }
    try {
      const analyze = nativeAnalyzerLoader();
      if (typeof analyze === 'function') {
        nativeAnalyzeSave = (command) => {
          try {
            return analyze(command);
          } catch (err) {
            return null;
          }
        };
        nativeLoadFailed = false;
        nativeDegraded = false;
        nativeDegradeReason = null;
      } else {
        nativeAnalyzeSave = null;
        nativeLoadFailed = true;
        nativeDegraded = true;
        nativeDegradeReason =
          '原生模块未加载或导出缺少 analyzeBashCommand 函数';
        logger.warn('Rust原生安全分析器不可用，降级为TypeScript分析', {
          reason: nativeDegradeReason,
        });
      }
    } catch (err) {
      nativeAnalyzeSave = null;
      nativeLoadFailed = true;
      nativeDegraded = true;
      nativeDegradeReason = '原生模块加载失败';
      logger.warn('Rust原生安全分析器不可用，降级为TypeScript分析', {
        reason: nativeDegradeReason,
      });
    }
  }
  return nativeAnalyzeSave;
}

/**
 * 可观测统计（第九轮审查 §八：要求"调用次数与加载失败测试"；与 `getBashAstStats` 同形）。
 *
 * 契约：调用过一次 `analyze()` 后，`nativeLoaded || nativeLoadFailed` **必为真**
 * （哨兵三态一旦被触达，要么成功加载、要么明确标记失败；不会两者皆假）。
 */
export function getBashAnalyzerStats(): {
  nativeLoaded: boolean;
  nativeLoadFailed: boolean;
  nativeCallCount: number;
  tsFallbackCount: number;
  degraded: boolean;
  degradeReason: string | null;
} {
  return {
    nativeLoaded: typeof nativeAnalyzeSave === 'function',
    nativeLoadFailed,
    nativeCallCount,
    tsFallbackCount,
    degraded: nativeDegraded,
    degradeReason: nativeDegradeReason,
  };
}

/** 仅测试用：重置懒加载与统计 */
export function resetBashAnalyzerForTest(): void {
  nativeAnalyzeSave = undefined;
  nativeLoadFailed = false;
  nativeCallCount = 0;
  tsFallbackCount = 0;
  nativeDegraded = false;
  nativeDegradeReason = null;
}

import type {
  SecurityAnalysisResult,
  SecurityPattern,
  SecurityCheckContext,
  SecurityBehavior,
  RiskLevel,
} from './types';
import {
  DANGEROUS_COMMAND_PATTERNS,
  DANGEROUS_BASE_COMMANDS,
  INJECTION_PATTERNS,
  IFS_INJECTION_PATTERNS,
  ENV_INJECTION_PATTERNS,
  ZSH_SPECIFIC_PATTERNS,
  ZSH_DANGEROUS_COMMANDS,
  PRIVILEGE_ESCALATION_COMMANDS,
  SPECIAL_CHAR_PATTERNS,
} from './patterns';
// P2-3（2026-11-03）：快速只读命令清单收敛到 `security/readOnlyCommands.ts`（单一来源）
// P0（2026-11-22）：只读命令的「参数级禁区」同一来源（主链 / 复合 / auto 档共用）
import {
  BASH_QUICK_READ_ONLY_COMMANDS,
  BASH_QUICK_READ_ONLY_STRICT_COMMANDS,
  VERSION_ONLY_QUERY_PATTERN,
  findReadonlyArgViolation,
  isGitReadOnlyCommand,
} from './readOnlyCommands';
import { tokenizeShellCommand } from './shellTokenize';
import { parseCommand, type IParsedCommand } from './bash/ParsedCommand';
import { analyzeBashCommand, type BashAnalysisResult } from './bash/BashAST';
import {
  extractHeredocs,
  hasHeredoc,
  isHeredocSafe,
  type HeredocInfo,
} from './bash/HeredocHandler';
import { classifyCommand, type CommandCategory } from './bash/CommandRegistry';
import { hasUnterminatedQuote, hasShellQuoteBug } from './bash/QuoteHandler';
import {
  PathValidator,
  createDefaultPathValidator,
  isDangerousRemovalPath,
} from './validation/PathValidator.js';
import { configManager } from '@openliri/infra/config';
import type { PermissionConfig } from '@openliri/infra/config/types';
import { loadRules } from '@openliri/infra/config/types';
import { matchesAnyCommandRule } from '@openliri/infra/utils/commandRuleMatch';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('security:bashAnalyzer');

/** 标记原生分析器是否已降级 */
let nativeDegraded = false;
/** 标记原生分析器降级原因 */
let nativeDegradeReason: string | null = null;

const ADDITIONAL_DANGEROUS_COMMANDS = new Set([
  'chgrp',
  'usermod',
  'groupadd',
  'groupdel',
  'passwd',
  'su',
  'sudo',
  'doas',
  'pkexec',
]);

const DEFAULT_SENSITIVE_DIRECTORIES = [
  '/etc',
  '/usr/bin',
  '/usr/sbin',
  '/bin',
  '/sbin',
  '/var',
  '/boot',
  '/lib',
  '/lib64',
];

/**
 * FIX-15（2026-10-27）：单条 PowerShell 包裹命令的放行结论（`analyze` 的委托分支返回）。
 * 取值恒定 ⇒ 模块级冻结常量，避免每次分析新建对象。
 */
const DELEGATED_SINGLE_PS_ALLOW: SecurityAnalysisResult = Object.freeze({
  safe: true,
  behavior: 'allow',
  riskLevel: 'low',
  message: 'PowerShell 包裹命令：内层脚本已由 PowerShell 安全链判定通过',
  matchedPatterns: ['powershell-wrapper-delegated'],
  readOnly: true,
} as SecurityAnalysisResult);

/**
 * G5（2026-11-03）：复合命令被拒时给出**可照抄的单条等价写法**。
 *
 * 真机（导出记录 seq 1279 / 3221）：模型反复重试 `if …` / `node …` 串联，报文只说
 * 「非只读命令（if）」却不给"该拆成单条再单独执行"。与 PowerShell 侧
 * `explainPowerShellNotAllowed` 的五分支等价写法同口径 —— **拒绝必须自带下一步**。
 */
function compoundRejectHint(reason: string, command?: string): string {
  const notReadOnly = /非只读命令（([^）]+)）/i.exec(reason);
  if (notReadOnly) {
    return `等价单条写法：把「${notReadOnly[1]}」单独作为一条命令执行；只读查询也单独执行（如「dir /b」），两次调用不要用 && / | 串联`;
  }
  // 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：`VAR=value cmd` 被判「变量赋值」时
  // 旧文案让人"展开成字面值"，但真正可照抄的做法是把变量放进工具的 `env` 参数。
  // 必须排在 `/变量/` 分支之前（`变量赋值` 也含「变量」）。
  if (/变量赋值/.test(reason)) {
    return (
      '等价单条写法：需要设置环境变量请用工具的 env 参数（不要写 `VAR=value` 前缀）；' +
      '其余命令作为一条单一命令执行'
    );
  }
  if (/变量|命令替换|反引号/.test(reason)) {
    // 2026-12-10（同上会话）：多段里的 `powershell -Command "… $x …"` 被 `$` 判定拒绝时，
    // 旧文案提示「Windows cmd 用 %VAR%」——对 PowerShell 内层是误导。优先指向 powershell 工具。
    if (command && /\bpowershell(?:\.exe)?\b/i.test(command)) {
      return (
        '等价单条写法：PowerShell 命令请整条交给 powershell 工具（不要在 bash 串联里包 ' +
        '`powershell -Command`），并去掉 $ 变量 / $( ) 命令替换'
      );
    }
    return (
      '等价单条写法：把变量/命令替换展开成字面值后，作为一条单一命令重试；' +
      // 2026-12-07（近期会话）：模型反复用 `$VAR`（14 次）——Windows cmd 的变量写法是
      // `%VAR%`，且安全层对 `$` 替换一律硬拒；直接写字面值最省事。
      '注意 Windows cmd 的环境变量写法是 %VAR%（不是 $VAR），本安全层会拒绝 $ 替换'
    );
  }
  if (/重定向（/.test(reason)) {
    // 2026-11-09（会话 `session_mw8fwx3a48ba9e07f9`）：工具**已完整捕获 stdout/stderr**
    // （含退出码），不需要 `>` 把输出重定向到文件；`<` 也不是读文件的手段（有 file_read）。
    // 旧文案只提 `>` 与 file_write ⇒ 模型仍反复 `> _out.txt & type _out.txt` / `find /c /v "" < %f` 撞墙。
    return (
      '等价单条写法：直接执行命令即可（工具已捕获完整输出，**不要**用 > / < 重定向）；' +
      // 2026-11-26（长程真机 session_mwxit4yo1ed382dd8a）：旧文案只说"落盘用 file_write"，
      // 模型据此以为 file_write 可以写到任意路径（真机里尝试写 ~/.pyapp/attachments 之外的
      // 用户目录）。file_write 不受命令沙箱约束，但**受工作区边界 + 审批**约束 ⇒ 必须明说边界，
      // 否则这句提示会被当成"绕过沙箱"的入口。
      '要把结果落盘用 file_write（仅限工作区 / 受管产物目录；越界写会走人工审批）；' +
      '要读文件内容用 file_read；只需过滤输出时用 findstr / Select-String'
    );
  }
  if (/后台执行/.test(reason)) {
    return '等价单条写法：去掉 &，改为逐条单独执行';
  }
  if (/非常规命令名/.test(reason)) {
    return '等价单条写法：只用裸命令名（不带路径前缀/通配），例如「dir /b」';
  }
  return '等价单条写法：改为一条只读的单一命令（不带 && || | ; 与重定向）';
}

/**
 * N-7（2026-11-06）：复合只读判定的拒绝原因里，**只有"非只读命令（x）"属可审批形态**。
 *
 * 其余原因（重定向 / 命令替换 / 变量展开 / 后台执行 / 引号未闭合 / 变量赋值 / 空段 /
 * 非常规命令名）都是**结构风险**，维持硬拒（fail-closed）。
 */
function isNonReadOnlySegmentReason(reason: string): boolean {
  return reason.startsWith('非只读命令（');
}

/**
 * 2026-11-12（真机 `session_mwd6c9ui384f78c969`）：该命令是否会被 Bash 安全层**无条件拒绝**
 * （人工批准也放不了行）。
 *
 * 用来在**建审批卡之前**拦下"批了也跑不了"的命令：`echo x > file` 这类含重定向的写法
 * 审批卡能点「仅这次执行」，执行时仍被"复合命令只允许全段只读"硬拒 ⇒ 用户白批一次。
 *
 * 口径与 `analyze` 的复合分支**逐字一致**（同一 `checkBashAllowlist` / `checkCompoundReadOnly`
 * / `isNonReadOnlySegmentReason`）：只有"含 shell operator 且结构风险（重定向 / 命令替换 /
 * 变量 / 后台执行 / 引号未闭合 / 空段 / 非常规命令名）"才算；"非只读命令（x）"属可审批形态，
 * 返回 false（交人工审批）。
 */
export function isUnconditionallyDeniedBashCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  // P0（2026-11-22）：只读命令带写/执行型开关（`find -exec` / `rg --pre` / `sort -o` …）
  // ⇒ 恒定 deny（见 `analyze` 同源判据），不必再给"批准一次"的入口。
  if (findReadonlyArgViolation(trimmed)) return true;
  const allowlistCheck = checkBashAllowlist(trimmed);
  if (allowlistCheck.safe) return false;
  if (!allowlistCheck.reason.includes('Shell operator')) return false;
  const verdict = checkCompoundReadOnly(trimmed);
  return !verdict.allowed && !isNonReadOnlySegmentReason(verdict.reason);
}

/**
 * FIX-15 不回归：PowerShell 包裹命令多段出现时维持硬拒（内层脚本未经 PowerShell 链判定）。
 * 只有"整条命令仅此一条语句"且调用方显式委托时才放行（见 `delegatedSinglePowerShell`）。
 */
const POWERSHELL_WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'powershell',
  'pwsh',
]);

/**
 * P3-2（2026-11-16，用户裁定）：可剥壳的壳族（与 `shellUnwrap` 支持面一致）。
 *
 * `powershell` / `pwsh` **不在**其中：其内层脚本由 PowerShell 安全链判定
 * （`delegatedSinglePowerShell`），本层不得越权下结论。
 */
const UNWRAPPABLE_SHELLS: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'cmd',
  'env',
]);

/**
 * 壳操作符探针（与 `BashAllowlistMatcher.SHELL_OPERATORS` 同口径）。
 *
 * 用途：**含操作符的复合命令**不走"壳包裹不可解析 ⇒ deny"这条短路，改由复合只读判定
 * 处理（它会区分"全段只读 / 非只读段 / 结构风险"，并给出"等价单条写法"提示）。
 */
const SHELL_OPERATOR_PROBE = /[;&|><`$\r\n]/;

/**
 * P3-2（2026-11-16，用户裁定）：命令是否为「壳包裹形态、但内层**解析不出**」。
 *
 * 动机：剥壳失败时旧实现落回原判定链 ⇒ `bash` / `cmd` 这类外层壳不在只读白名单 ⇒
 * **ask**（一次点击即可放行）。攻击者只要构造"解析不了"的形态（路径壳、
 * 多余位置参数、`cmd /k`、`env -i`、超深嵌套）就能把"未知"变成"可批准"。
 *
 * 口径：能确定是壳族、且参数形态表示**要执行内层命令**时返回壳名；否则返回 null
 * （裸壳名、版本/帮助查询、`env VAR=1` 只打印 —— 这些不构成"内层命令不可证只读"）。
 */
function isUnresolvableShellWrapper(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const sp = trimmed.search(/\s/);
  if (sp < 0) return null; // 裸壳名（`bash` / `env`）：维持原判
  const rawBase = trimmed.slice(0, sp);
  const base = rawBase.toLowerCase();
  const rest = trimmed.slice(sp + 1).trim();
  if (!rest) return null;
  // 版本 / 帮助查询不执行内层命令（解析不出也不升级为 deny）
  if (/^(?:--version|-version|-V|-\?|--help|\/\?)$/i.test(rest)) return null;

  // 路径形态（`/bin/bash`、`C:\Windows\System32\cmd.exe`）：同样是壳执行
  if (/[/\\]/.test(base)) {
    const file = (base.split(/[/\\]/).pop() ?? '').replace(/\.exe$/i, '');
    return UNWRAPPABLE_SHELLS.has(file) ? file : null;
  }
  if (!UNWRAPPABLE_SHELLS.has(base)) return null;

  if (base === 'env') {
    // `env VAR=1`（仅打印）不算内层命令；其余（含 `-i` 等开关）都视为"要执行内层"
    const hasCommand = rest
      .split(/\s+/)
      .some((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
    return hasCommand ? base : null;
  }
  return base;
}

/** 壳包裹不可解析时的统一硬拒结论（fail-closed；带可执行原因） */
function shellWrapperDeny(
  wrapper: string,
  reason: string | undefined
): SecurityAnalysisResult {
  return {
    safe: false,
    behavior: 'deny',
    riskLevel: 'high',
    message:
      `命令被拒绝：疑似壳包裹（${wrapper}）但无法解析内层命令（${reason ?? '形态不支持'}）。` +
      '无法证明内层只读，请改为单条命令直接执行（去掉壳与位置参数）。',
    matchedPatterns: [`shell-wrapper-unresolvable: ${reason ?? 'unsupported'}`],
  } as SecurityAnalysisResult;
}

/** FIX-16（2026-10-27）：单条只读命令的放行结论（与 `compoundReadOnly` 同一只读族）。 */
const SINGLE_READONLY_ALLOW: SecurityAnalysisResult = Object.freeze({
  safe: true,
  behavior: 'allow',
  riskLevel: 'low',
  message: '只读命令放行（命中只读白名单，与复合只读同口径）',
  matchedPatterns: ['readonly-single'],
  readOnly: true,
} as SecurityAnalysisResult);

export class BashSecurityAnalyzer {
  private allPatterns: SecurityPattern[];
  private pathValidator: PathValidator;
  private sensitiveDirectories: string[];
  /** 合并用户黑名单后的危险命令集合 */
  private dangerousCommands: Set<string>;

  constructor() {
    this.allPatterns = [
      ...DANGEROUS_COMMAND_PATTERNS,
      ...INJECTION_PATTERNS,
      ...IFS_INJECTION_PATTERNS,
      ...ENV_INJECTION_PATTERNS,
      ...ZSH_SPECIFIC_PATTERNS,
      ...PRIVILEGE_ESCALATION_COMMANDS,
      ...SPECIAL_CHAR_PATTERNS,
    ];
    this.pathValidator = createDefaultPathValidator();

    // 从用户配置加载敏感目录，未配置时使用默认值
    this.sensitiveDirectories = this.loadSensitiveDirectories();

    // 合并默认危险命令与用户自定义黑名单
    this.dangerousCommands = this.loadCommandRules();
  }

  /**
   * 白名单前置检查：当 config.json 配置了 whitelist 模式时，
   * 只放行匹配白名单的指令，其余直接拒绝
   */
  private checkWhitelistPreCheck(
    command: string
  ): SecurityAnalysisResult | null {
    try {
      const permission =
        configManager.getConfigValue<PermissionConfig>('permission');
      const rules = permission?.customRules?.commandRules;
      if (!rules || rules.mode !== 'whitelist') return null;

      const whitelistPatterns = rules.whitelist || [];
      // Q-16（2026-10-23）：匹配语义单点在 `permission/commandRuleMatch`（prefix 默认 / regex），
      // 不再用 `includes`（`echo dir` 不会命中白名单 `dir`）。
      const matched = matchesAnyCommandRule(command, whitelistPatterns);

      if (matched) {
        return {
          safe: true,
          behavior: 'allow' as SecurityBehavior,
          riskLevel: 'low' as RiskLevel,
          matchedPatterns: [],
        };
      }

      return {
        safe: false,
        behavior: 'deny' as SecurityBehavior,
        riskLevel: 'high' as RiskLevel,
        // F1（2026-10-27）：deny 必须带**可读原因** —— 原实现只给 behavior，
        // 门禁侧兜底成「命令被阻止执行」，模型拿不到任何可执行信息只能盲试（实测 179 次）。
        message: `命令未匹配用户配置的 bash 白名单规则（whitelist），已拒绝执行：${command.slice(0, 120)}`,
        matchedPatterns: [`未匹配白名单规则: ${command}`],
      };
    } catch (err) {
      // 安全修复：白名单检查异常时，熔断为拒绝（而非静默跳过）
      return {
        safe: false,
        behavior: 'deny' as SecurityBehavior,
        riskLevel: 'high' as RiskLevel,
        message:
          'bash 白名单检查异常，按 fail-closed 拒绝执行（请检查白名单配置）',
        matchedPatterns: ['白名单检查异常，已熔断拒绝'],
      };
    }
  }

  /**
   * 从用户配置加载敏感目录列表，未配置时降级到硬编码默认值
   */
  private loadSensitiveDirectories(): string[] {
    try {
      const permission =
        configManager.getConfigValue<PermissionConfig>('permission');
      const blacklist = permission?.customRules?.directoryRules?.blacklist;
      if (blacklist && blacklist.length > 0) {
        const userDirs = blacklist
          .map((r) => r.path)
          .filter((p: string) => p.startsWith('/'));
        return loadRules(
          DEFAULT_SENSITIVE_DIRECTORIES,
          userDirs.length > 0 ? userDirs : undefined
        );
      }
    } catch (err) {
      // config 系统未初始化时静默降级
    }
    return [...DEFAULT_SENSITIVE_DIRECTORIES];
  }

  /**
   * 从用户配置加载命令黑名单，合并到默认危险命令集合
   * 用户配置的 blacklist 会追加到默认危险命令列表末尾
   */
  private loadCommandRules(): Set<string> {
    const merged = new Set<string>([
      ...DANGEROUS_BASE_COMMANDS,
      ...ADDITIONAL_DANGEROUS_COMMANDS,
    ]);

    try {
      const permission =
        configManager.getConfigValue<PermissionConfig>('permission');
      const rules = permission?.customRules?.commandRules;
      if (rules?.blacklist && rules.blacklist.length > 0) {
        for (const rule of rules.blacklist) {
          merged.add(rule.pattern.toLowerCase());
        }
      }
    } catch (err) {
      // config 系统未初始化时静默降级
    }

    return merged;
  }

  /**
   * 分析命令安全性
   * @param command 命令字符串
   * @param trustLevel 信任级别（可选），用于信任工作区场景下行为降级
   * @param options.delegatedSinglePowerShell FIX-15（2026-10-27）：调用方已把**单条**
   *   `powershell|pwsh -Command "…"` 的内层脚本交给 PowerShell 安全链判定通过
   *   （`tools/bash/powerShellWrapper` + `evaluatePowerShellSecurity`）⇒ 不再用 bash
   *   只读族复判整串（`powershell` 不在 bash 只读族 ⇒ 恒 deny，两道闸结论互斥）。
   *   仅当整条命令**只有**这一条语句时由调用方置真；多段形态一律保持原 deny。
   */
  analyze(
    command: string,
    trustLevel?: string,
    options: { delegatedSinglePowerShell?: boolean } = {},
    /** 剥壳递归深度（内部使用；调用方无需传） */
    depth = 0
  ): SecurityAnalysisResult {
    if (!command) {
      return {
        safe: true,
        behavior: 'allow',
        riskLevel: 'low',
        matchedPatterns: [],
      };
    }

    const trimmedCommand = command.trim();

    if (!trimmedCommand) {
      return {
        safe: true,
        behavior: 'allow',
        riskLevel: 'low',
        matchedPatterns: [],
      };
    }

    // P3-2/T2b（2026-11-16）：**先剥壳再判定** —— 分类器此前看的是外层壳
    // （`bash` / `cmd` / `env`），`bash -lc "git log"`、`cmd /c "dir /b"` 因此落
    // 「未知命令 ⇒ 转人工」。剥壳后按**内层命令**走完整的原判定链（只读 / 危险命令 /
    // 审批均不变）；`powershell|pwsh` 不在此剥（由 PowerShell 安全链判定）。
    if (depth < MAX_SHELL_UNWRAP_DEPTH && !options.delegatedSinglePowerShell) {
      const unwrapped = unwrapShellCommand(trimmedCommand);
      if (unwrapped.ok && unwrapped.command.trim() !== trimmedCommand) {
        const inner = this.analyze(
          unwrapped.command,
          trustLevel,
          {},
          depth + 1
        );
        return {
          ...inner,
          message: inner.message
            ? `（经 ${unwrapped.wrapper} 包裹）${inner.message}`
            : inner.message,
          matchedPatterns: [
            ...inner.matchedPatterns,
            `shell-wrapper-unwrapped: ${unwrapped.wrapper}`,
          ],
        };
      }
      // P3-2（2026-11-16，用户裁定）：壳形态但**解析不出内层** ⇒ 硬拒（原先落 ask）。
      // 攻击者可用"路径壳 / 多余位置参数 / cmd /k / env -i"把未知降级为"一次点击可批准"。
      // 含 shell 操作符的复合命令不走这里：交下方复合只读判定（它会给出"等价单条写法"提示）。
      if (!unwrapped.ok && !SHELL_OPERATOR_PROBE.test(trimmedCommand)) {
        const wrapper = isUnresolvableShellWrapper(trimmedCommand);
        if (wrapper) return shellWrapperDeny(wrapper, unwrapped.reason);
      }
    } else if (
      depth >= MAX_SHELL_UNWRAP_DEPTH &&
      !options.delegatedSinglePowerShell
    ) {
      // 超过剥壳上限时内层仍是壳 ⇒ 同样无法证只读，硬拒（不再留 ask 口子）
      if (!SHELL_OPERATOR_PROBE.test(trimmedCommand)) {
        const wrapper = isUnresolvableShellWrapper(trimmedCommand);
        if (wrapper) {
          return shellWrapperDeny(
            wrapper,
            `嵌套深度超过剥壳上限（${MAX_SHELL_UNWRAP_DEPTH} 层）`
          );
        }
      }
    }

    // P0（2026-11-22）：只读命令的「写 / 执行型开关」一律硬拒（不可经审批放行）。
    //
    // 背景（真机五道门实测）：只读族此前按**命令名**放行 ⇒ `find . -exec node evil.js +`、
    // `find . -delete`、`rg --pre sh TODO`、`sort -o out.txt`、`uniq in.txt out.txt`、
    // `tree -o out.txt`、`date -s …` 全部落 allow（零审批），其中前四类可直接执行外部程序。
    // 判据唯一来源：`findReadonlyArgViolation`（主链 / 复合 / auto 档共用）。
    // 复合命令不走这里（首 token 不是被守卫命令），由 `checkCompoundReadOnly` 逐段判定。
    if (!options.delegatedSinglePowerShell) {
      const argViolation = findReadonlyArgViolation(trimmedCommand);
      if (argViolation) {
        return {
          safe: false,
          behavior: 'deny',
          riskLevel: 'high',
          message: argViolation.message,
          matchedPatterns: [`readonly-arg-guard: ${argViolation.command}`],
        } as SecurityAnalysisResult;
      }
    }

    // P3-3: allowlist 前缀匹配 —— 含 shell operator 的复合命令**先做逐段只读判定**
    // （P1-3，2026-10-27）：全段只读 ⇒ 放行；重定向 / 命令替换 / 后台 `&` / 变量展开
    // ⇒ 硬拒；**仅"含非只读段"⇒ 转人工审批**（N-7，2026-11-06：与单条未知命令同口径）。
    // 背景：真机实测 `cd /d X && dir /b`、`dir /s /b *.ts | find /c /v ""` 连审批机会都没有。
    const allowlistCheck = checkBashAllowlist(trimmedCommand);
    let allowlistPendingDeny = false;
    /** N-7（2026-11-06）：转人工审批时的自定义说明（复合命令含非只读段） */
    let allowlistAskMessage: string | undefined;
    let compoundVerdict: CompoundReadOnlyVerdict | null = null;
    if (!allowlistCheck.safe) {
      // FIX-15（2026-11-21 回归）：单条 PowerShell 包裹的结论已由 PowerShell 安全链给出
      // （`checkPowerShellWrapper` → `evaluatePowerShellSecurity`）。此前该委托只放在
      // `isShellOperator` 分支里 ⇒ 只读包裹若**不含** shell 操作符（如
      // `powershell -Command "(Get-Item 'x').Length"`），会落「未知命令 ⇒ 转人工审批」，
      // 与"内层已判只读"自相矛盾（真机 `session_mwpj4amge75a67ec4f` seq 3241）。
      // 委托是调用方对"整条命令仅此一条语句"的显式声明 ⇒ 先于失败原因判定。
      if (options.delegatedSinglePowerShell) return DELEGATED_SINGLE_PS_ALLOW;
      const isShellOperator = allowlistCheck.reason.includes('Shell operator');
      if (isShellOperator) {
        compoundVerdict = checkCompoundReadOnly(trimmedCommand);
        if (!compoundVerdict.allowed) {
          // N-7（2026-11-06 真机）：**结构合法但含非只读段**与"单条未知命令"同口径 ——
          // 整串转人工审批。此前该形态直接硬拒，而单条 `node --check game.js` 只弹审批
          // ⇒ 同一意图两条结论，模型还把归因读成"node 不能跑"而不是"整串需要审批"。
          if (isNonReadOnlySegmentReason(compoundVerdict.reason)) {
            const segmentBases = compoundVerdict.segments.map(
              (seg) => seg.trim().split(/\s+/)[0] ?? ''
            );
            const dangerousSegments = segmentBases.filter(
              (cmd) => cmd !== '' && this.checkDangerousBaseCommand(cmd)
            );
            // FIX-15 不回归：多段里的 PowerShell 包裹**未经 PowerShell 安全链判定**
            // （委托只在"整条命令仅此一条语句"时成立）⇒ 不得转审批，维持硬拒。
            const psWrapperSegments = segmentBases.filter((cmd) =>
              POWERSHELL_WRAPPER_COMMANDS.has(cmd.toLowerCase())
            );
            if (dangerousSegments.length > 0 || psWrapperSegments.length > 0) {
              // 危险段（sudo / passwd / rm …）或未委托的 PS 包裹仍 fail-closed
              return {
                safe: false,
                behavior: 'deny',
                riskLevel: 'high',
                message:
                  psWrapperSegments.length > 0
                    ? `复合命令被拒绝：${compoundVerdict.reason}。多段命令里的 PowerShell 包裹（${psWrapperSegments.join('、')}）未经 PowerShell 安全链判定，请拆成单条执行或改用 powershell 工具。${compoundRejectHint(compoundVerdict.reason, trimmedCommand)}`
                    : `复合命令包含危险命令（${dangerousSegments.join('、')}），已拒绝执行。`,
                matchedPatterns: [
                  `Bash allowlist rejected: ${allowlistCheck.reason}`,
                  `compound-readonly denied: ${compoundVerdict.reason}`,
                  'compound-dangerous-segment',
                ],
              };
            }
            allowlistPendingDeny = true;
            allowlistAskMessage = `复合命令含非只读段（${compoundVerdict.reason}）：整串包含写操作/未知命令，需人工确认后执行。${compoundRejectHint(compoundVerdict.reason, trimmedCommand)}`;
            compoundVerdict = null;
          } else {
            return {
              safe: false,
              behavior: 'deny',
              riskLevel: 'high',
              // F1：给出**可执行的原因**，让模型改命令而不是反复重试同一条
              message: `复合命令被拒绝：${compoundVerdict.reason}。仅允许「全段只读」的串联（&& || | ;），且不得含重定向/命令替换/变量/后台执行。${compoundRejectHint(compoundVerdict.reason, trimmedCommand)}`,
              matchedPatterns: [
                `Bash allowlist rejected: ${allowlistCheck.reason}`,
                `compound-readonly denied: ${compoundVerdict.reason}`,
              ],
            };
          }
        }
      } else {
        // FIX-16（2026-10-27）：**单条只读命令**与"多段只读串联"必须同一口径 ——
        // `compoundReadOnly` 在串联时放行（`dir | find /c`），单独执行时却因基命令不在
        // `ALLOWED_COMMANDS` 而 ask（真机 10:14–10:26Z：`findstr …` / `git log …` /
        // `tasklist /fi …` 各自弹一次审批）。此处复用同一只读族，不再维护第二套。
        if (checkCompoundReadOnly(trimmedCommand).allowed) {
          return SINGLE_READONLY_ALLOW;
        }
        // 不在已知安全列表 — 暂不拦截，等危险命令检测后再决定
        allowlistPendingDeny = true;
      }
    }

    // 前置检查：白名单模式 — 配置了 whitelist 时，只放行匹配的指令
    // （必须**先于** compound 放行：用户显式配置的白名单优先）
    {
      const preCheck = this.checkWhitelistPreCheck(trimmedCommand);
      if (preCheck) return preCheck;
    }

    // P1-3：全段只读的复合命令 ⇒ 直接放行。每段已命中只读白名单；
    // 危险命令 / 路径安全检查仍在调用链的更早位置独立生效。
    if (compoundVerdict) {
      return {
        safe: true,
        behavior: 'allow',
        riskLevel: 'low',
        message: `复合只读命令放行（${compoundVerdict.segments.length} 段，全部命中只读白名单）`,
        matchedPatterns: ['compound-readonly'],
        readOnly: true,
      };
    }

    // 尝试Rust原生安全分析作为第一遍检查
    const nativeAnalyze = lazyInitNative();
    if (nativeAnalyze) {
      nativeCallCount += 1;
      try {
        const nativeResult = nativeAnalyze(trimmedCommand) as any;
        if (nativeResult) {
          const matchedPatterns: string[] = [];
          let highestRiskLevel: RiskLevel = 'low';
          let finalBehavior: SecurityBehavior = 'allow';
          const messages: string[] = [];

          // N-16（2026-11-07 真机）：过滤「引号内分号」假阳性。
          // 原生分析器按 `"; "` 子串判 `semicolon_chaining`，不看引号 ⇒
          // `node -e "const a=1; const b=2"` 这类合法命令被判注入并**硬拒**（连续两轮后 turn_blocked）。
          // 引号内的 `;` 不构成 shell 链式执行（整段是一个参数），故仅在**引号外**存在分号时才认。
          const rawInjections: string[] = Array.isArray(
            nativeResult.injection_types
          )
            ? nativeResult.injection_types
            : [];
          const injectionTypes = rawInjections.filter((inj: string) => {
            if (
              inj === 'semicolon_chaining' &&
              !hasUnquotedSemicolon(trimmedCommand)
            ) {
              return false;
            }
            // 2026-12-07（会话取证）：原生分析器把 `&& curl` / `&& wget` 标成
            // `or_operator_abuse` ⇒ 直接 deny。实测 `cd output && curl -sL -o img/a.jpg URL`
            // 是普通"先切目录再下载"的串联，不是注入。真正的"下载即执行"
            // （`curl … | sh`）由原生危险模式 / `curl_pipe_bash` 单独 deny，不依赖本条。
            // ⇒ 该注入类型一律不采纳（native `security.rs` 的启发式误报）。
            if (inj === 'or_operator_abuse') return false;
            return true;
          });
          // 若"可疑"判定**只**来自被过滤掉的假阳性（且无危险模式命中）⇒ 视同 safe，
          // 否则 `node -e "a; b"` 仍会停在 suspicious/ask（原为 deny）。
          const onlyFalsePositiveInjection =
            rawInjections.length > 0 && injectionTypes.length === 0;
          const effectiveRiskLevel: string =
            nativeResult.risk_level === 'suspicious' &&
            onlyFalsePositiveInjection &&
            (nativeResult.matches?.length ?? 0) === 0
              ? 'safe'
              : nativeResult.risk_level;

          // 映射Rust结果到TS类型
          if (effectiveRiskLevel === 'dangerous') {
            highestRiskLevel = 'high';
            finalBehavior = 'deny';
            messages.push(
              `检测到危险命令: ${nativeResult.matches?.map((m: any) => m.pattern).join(', ') || trimmedCommand}`
            );
            if (nativeResult.matches) {
              for (const m of nativeResult.matches) {
                matchedPatterns.push(m.type || m.pattern);
              }
            }
          } else if (effectiveRiskLevel === 'suspicious') {
            highestRiskLevel = 'medium';
            finalBehavior = 'ask';
            messages.push('命令存在可疑特征');
            if (nativeResult.matches) {
              for (const m of nativeResult.matches) {
                matchedPatterns.push(m.type || m.pattern);
              }
            }
          }

          // 注入类型检测（N-16：已剔除引号内分号的假阳性）
          if (injectionTypes.length > 0) {
            for (const inj of injectionTypes) {
              matchedPatterns.push(`injection:${inj}`);
            }
            highestRiskLevel = 'high';
            finalBehavior = 'deny';
            messages.push(`检测到注入攻击: ${injectionTypes.join(', ')}`);
          }

          // 原生检查通过了，但仍然需要运行TS特有的检查
          const context = this.buildContext(trimmedCommand);
          const augmentedResult = this.runAugmentedChecks(
            trimmedCommand,
            context,
            matchedPatterns,
            highestRiskLevel,
            finalBehavior,
            messages
          );
          return this.applyAllowlistThenTrust(
            augmentedResult,
            trustLevel,
            allowlistPendingDeny,
            allowlistCheck.reason,
            allowlistAskMessage
          );
        }
      } catch (err) {
        // 降级到TypeScript完整分析
      }
    }

    // TypeScript降级：完整分析
    tsFallbackCount += 1;
    const result = this.runFullAnalysis(trimmedCommand);
    return this.applyAllowlistThenTrust(
      result,
      trustLevel,
      allowlistPendingDeny,
      allowlistCheck.reason,
      allowlistAskMessage
    );
  }

  /**
   * 先检查 allowlist，再应用信任级别
   * 保证危险命令(deny)不被信任级别绕过
   */
  private applyAllowlistThenTrust(
    result: SecurityAnalysisResult,
    trustLevel: string | undefined,
    allowlistPendingDeny: boolean,
    allowlistReason: string,
    /** N-7：转审批时的自定义说明（复合命令含非只读段）；缺省走通用文案 */
    askMessage?: string
  ): SecurityAnalysisResult {
    // 危险命令在任何情况下都不被绕过
    if (result.behavior === 'deny') return result;

    // allowlist 标记了"不在已知安全列表" → 根据信任级别处理
    if (allowlistPendingDeny) {
      const askResult: SecurityAnalysisResult = {
        ...result,
        safe: false,
        behavior: 'ask',
        message:
          askMessage ??
          result.message ??
          `命令不在已知安全列表（${allowlistReason}），需人工确认后执行`,
        matchedPatterns: [
          ...(result.matchedPatterns || []),
          `Bash allowlist: ${allowlistReason}`,
        ],
      };
      if (trustLevel === 'work' || trustLevel === 'development') {
        // 信任工作区：降级为 ask，再交给信任级别处理
        return this.applyTrustLevelBehavior(askResult, trustLevel);
      }
      // LRO-D3（2026-10-26）：未受信 ⇒ **转人工审批**，不再静默硬拒。
      // 原实现直接 deny ⇒ 工作区未被登记为受信时，任何不在只读白名单里的命令
      // （`node -v` / `npm -v` / `git add` / `bun test` …）连"批准"的机会都没有
      // ——实测失败窗口 04:15 的三条 `security_analyzer_deny` 即此路径。
      // 危险命令在上方 `result.behavior === 'deny'` 已短路；本分支只覆盖"未知但未判危险"。
      return askResult;
    }

    // 没有 allowlist 问题 → 正常应用信任级别
    return this.applyTrustLevelBehavior(result, trustLevel);
  }

  /**
   * 在Rust原生分析基础上，补充TS特有的安全检查
   */
  private runAugmentedChecks(
    trimmedCommand: string,
    context: SecurityCheckContext,
    matchedPatterns: string[],
    highestRiskLevel: RiskLevel,
    finalBehavior: SecurityBehavior,
    messages: string[]
  ): SecurityAnalysisResult {
    let risk = highestRiskLevel;
    let behavior = finalBehavior;

    if (
      this.checkDangerousBaseCommand(context.baseCommand) &&
      !matchedPatterns.includes('dangerous_base_command')
    ) {
      matchedPatterns.push('dangerous_base_command');
      risk = this.isHigherRisk('high', risk) ? 'high' : risk;
      if (behavior === 'allow') behavior = 'ask';
      messages.push(`检测到危险基础命令: ${context.baseCommand}`);
    }

    if (
      this.checkDangerousPathOperations(trimmedCommand) &&
      !matchedPatterns.includes('dangerous_path_operation')
    ) {
      matchedPatterns.push('dangerous_path_operation');
      risk = this.isHigherRisk('high', risk) ? 'high' : risk;
      if (behavior === 'allow') behavior = 'ask';
      messages.push('检测到危险路径操作，需要路径验证');
    }

    if (
      this.checkSensitiveDirectoryAccess(trimmedCommand) &&
      !matchedPatterns.includes('sensitive_directory_access')
    ) {
      matchedPatterns.push('sensitive_directory_access');
      risk = this.isHigherRisk('high', risk) ? 'high' : risk;
      if (behavior === 'allow') behavior = 'ask';
      messages.push('检测到访问敏感系统目录');
    }

    if (
      this.checkEnvVarPollution(trimmedCommand) &&
      !matchedPatterns.includes('env_var_pollution')
    ) {
      matchedPatterns.push('env_var_pollution');
      risk = this.isHigherRisk('high', risk) ? 'high' : risk;
      if (behavior === 'allow') behavior = 'ask';
      messages.push('检测到环境变量污染攻击尝试');
    }

    if (
      this.checkZshEqualsExpansion(trimmedCommand) &&
      !matchedPatterns.includes('zsh_equals_expansion')
    ) {
      matchedPatterns.push('zsh_equals_expansion');
      risk = this.isHigherRisk('high', risk) ? 'high' : risk;
      behavior = 'deny';
      messages.push('检测到Zsh equals expansion绕过尝试');
    }

    const safe = behavior === 'allow';
    return {
      safe,
      behavior: behavior,
      riskLevel: risk,
      message: messages.length > 0 ? messages.join('; ') : undefined,
      matchedPatterns,
    };
  }

  /**
   * 完整的TypeScript分析（降级路径）
   */
  private runFullAnalysis(trimmedCommand: string): SecurityAnalysisResult {
    const context = this.buildContext(trimmedCommand);
    const matchedPatterns: string[] = [];
    let highestRiskLevel: RiskLevel = 'low';
    let finalBehavior: SecurityBehavior = 'allow';
    const messages: string[] = [];

    for (const pattern of this.allPatterns) {
      if (pattern.pattern.test(trimmedCommand)) {
        matchedPatterns.push(pattern.name);

        if (this.isHigherRisk(pattern.riskLevel, highestRiskLevel)) {
          highestRiskLevel = pattern.riskLevel;
        }

        if (pattern.behavior === 'deny') {
          finalBehavior = 'deny';
        } else if (pattern.behavior === 'ask' && finalBehavior !== 'deny') {
          finalBehavior = 'ask';
        }

        messages.push(pattern.message);
      }
    }

    if (this.checkDangerousBaseCommand(context.baseCommand)) {
      matchedPatterns.push('dangerous_base_command');
      highestRiskLevel = 'high';
      finalBehavior = 'ask';
      messages.push(`检测到危险基础命令: ${context.baseCommand}`);
    }

    if (
      context.shellType === 'zsh' &&
      ZSH_DANGEROUS_COMMANDS.has(context.baseCommand)
    ) {
      matchedPatterns.push('zsh_dangerous_command');
      highestRiskLevel = 'high';
      finalBehavior = 'deny';
      messages.push(`检测到 Zsh 危险命令: ${context.baseCommand}`);
    }

    if (this.checkDangerousPathOperations(trimmedCommand)) {
      matchedPatterns.push('dangerous_path_operation');
      if (highestRiskLevel !== 'high') {
        highestRiskLevel = 'high';
      }
      finalBehavior = 'ask';
      messages.push('检测到危险路径操作，需要路径验证');
    }

    if (this.checkSensitiveDirectoryAccess(trimmedCommand)) {
      matchedPatterns.push('sensitive_directory_access');
      if (highestRiskLevel !== 'high') {
        highestRiskLevel = 'high';
      }
      if (finalBehavior === 'allow') {
        finalBehavior = 'ask';
      }
      messages.push('检测到访问敏感系统目录');
    }

    if (this.checkEnvVarPollution(trimmedCommand)) {
      matchedPatterns.push('env_var_pollution');
      if (highestRiskLevel !== 'high') {
        highestRiskLevel = 'high';
      }
      if (finalBehavior === 'allow') {
        finalBehavior = 'ask';
      }
      messages.push('检测到环境变量污染攻击尝试');
    }

    if (this.checkNullByteInjection(trimmedCommand)) {
      matchedPatterns.push('null_byte_injection');
      highestRiskLevel = 'high';
      finalBehavior = 'deny';
      messages.push('检测到空字节注入攻击');
    }

    if (this.checkZeroWidthCharacters(trimmedCommand)) {
      matchedPatterns.push('zero_width_characters');
      highestRiskLevel = 'high';
      finalBehavior = 'deny';
      messages.push('检测到Unicode零宽字符，可能隐藏恶意代码');
    }

    if (this.checkZshEqualsExpansion(trimmedCommand)) {
      matchedPatterns.push('zsh_equals_expansion');
      highestRiskLevel = 'high';
      finalBehavior = 'deny';
      messages.push('检测到Zsh equals expansion绕过尝试');
    }

    const safe = finalBehavior === 'allow';

    return {
      safe,
      behavior: finalBehavior,
      riskLevel: highestRiskLevel,
      message: messages.length > 0 ? messages.join('; ') : undefined,
      matchedPatterns,
    };
  }

  /**
   * 检查危险路径操作
   */
  private checkDangerousPathOperations(command: string): boolean {
    const pathPatterns = [
      /\brm\s+(-[rf]+\s+)?\/[^s]/,
      /\brm\s+(-[rf]+\s+)?~\//,
      /\brm\s+(-[rf]+\s+)?[A-Z]:\\/,
      /\bchmod\s+777\s+\/[^s]/,
      /\bchmod\s+777\s+~\//,
      /\bmv\s+.*\/(etc|usr|var|tmp|home)\b/,
      /\bcp\s+.*\/(etc|usr|var|tmp|home)\b/,
    ];

    return pathPatterns.some((pattern) => pattern.test(command));
  }

  /**
   * 构建检查上下文
   */
  private buildContext(command: string): SecurityCheckContext {
    const baseCommand = this.extractBaseCommand(command);
    const shellType = this.detectShellType(command);

    return {
      command,
      baseCommand,
      shellType,
    };
  }

  /**
   * 提取基础命令
   */
  private extractBaseCommand(command: string): string {
    if (!command) {
      return '';
    }

    const parts = command.trim().split(/\s+/);
    let baseCmd = parts[0] || '';

    if (baseCmd.includes('=')) {
      const eqIndex = baseCmd.indexOf('=');
      baseCmd = baseCmd.substring(eqIndex + 1) || baseCmd;
    }

    return baseCmd.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
  }

  /**
   * 检测 Shell 类型
   */
  private detectShellType(
    command: string
  ): 'bash' | 'zsh' | 'powershell' | 'unknown' {
    if (!command) {
      return 'unknown';
    }

    if (command.includes('zsh') || command.includes('=curl')) {
      return 'zsh';
    }
    if (command.includes('powershell') || command.includes('pwsh')) {
      return 'powershell';
    }
    return 'bash';
  }

  /**
   * 检查是否为危险基础命令
   */
  private checkDangerousBaseCommand(baseCommand: string): boolean {
    return this.dangerousCommands.has(baseCommand);
  }

  /**
   * 检查是否访问敏感目录
   */
  private checkSensitiveDirectoryAccess(command: string): boolean {
    const lowerCommand = command.toLowerCase();
    // FIX-16b（2026-10-27 初版 + 2026-10-28 根因修复 + S3/A3 2026-11-30）：
    // 反斜杠变体（`/bin` → `\bin`）修复前是**裸子串**匹配 ⇒ 任何以 `bin` 结尾的用户目录
    // （`E:\…\PY_APP\bin`）都被判"访问敏感系统目录"并转审批。初版只在 Windows 关掉该变体，
    // 而命令文本可含任意平台的路径写法 ⇒ Linux/macOS 上同一用例仍固定红（2026-10-28 CI 实证）。
    // 现改为**路径段边界**匹配：`\bin\` / `C:\bin` / `"\bin"` 命中，
    // `…\PY_APP\bin`（父目录名以字母结尾）不命中。
    //
    // S3/A3（2026-11-30 真机 app.log + 语料探针）：正斜杠形态此前仍是**裸子串** ⇒ 任何嵌套
    // `bin` / `lib` / `var` 目录都误判 —— `cat src/lib/x.ts`、`ls node_modules/typescript/bin`、
    // `node node_modules/typescript/bin/tsc --noEmit` 全部转审批（只读命令被叠加规则误伤）。
    // 两种分隔符现共用同一「路径段边界」判据（斜杠本身是合法前导，故 `//bin` 仍命中，
    // 而 `typescript/bin`、`src/lib` 不命中）。真实系统目录（`/etc/passwd`、`/usr/bin`）
    // 的判定不变。
    const boundaryPattern = (dir: string): RegExp => {
      const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(
        `(?:^|[\\s"'\`=:;(/])${escaped}(?=$|[\\s"'\`),;:/\\\\])`
      );
    };
    // Windows 上仍不做反斜杠变体替换（初版口径，POSIX 目录在 Windows 无对应物）
    const useBackslashVariant = process.platform !== 'win32';
    return this.sensitiveDirectories.some((dir) => {
      const normalized = dir.replace(/\\/g, '/').toLowerCase();
      if (boundaryPattern(normalized).test(lowerCommand)) return true;
      if (!useBackslashVariant) return false;
      return boundaryPattern(normalized.replace(/\//g, '\\')).test(
        lowerCommand
      );
    });
  }

  /**
   * 检查环境变量污染攻击
   */
  private checkEnvVarPollution(command: string): boolean {
    const envPatterns = [
      /\bPATH\s*=\s*[^$]/,
      /\bLD_PRELOAD\s*=/,
      /\bLD_LIBRARY_PATH\s*=/,
      /\bPYTHONPATH\s*=/,
      /\bLD_AUDIT\s*=/,
      /\bLD_DEBUG\s*=/,
    ];
    return envPatterns.some((pattern) => pattern.test(command));
  }

  /**
   * 检查空字节注入
   */
  private checkNullByteInjection(command: string): boolean {
    return command.includes('\x00');
  }

  /**
   * 检查Unicode零宽字符
   */
  private checkZeroWidthCharacters(command: string): boolean {
    const zeroWidthPattern = /[\u200B-\u200F\u2028-\u202F\u205F-\u206F\uFEFF]/;
    return zeroWidthPattern.test(command);
  }

  /**
   * 检查Zsh equals expansion绕过
   */
  private checkZshEqualsExpansion(command: string): boolean {
    return /(?:^|[\s;&|])=[a-zA-Z_]/.test(command);
  }

  /**
   * 比较风险级别
   */
  private isHigherRisk(newLevel: RiskLevel, currentLevel: RiskLevel): boolean {
    const levels: Record<RiskLevel, number> = {
      low: 1,
      medium: 2,
      high: 3,
    };
    return levels[newLevel] > levels[currentLevel];
  }

  /**
   * 快速安全检查（用于只读命令）
   *
   * P0（issue #2591）：旧实现只按**基命令**查白名单，而该集合含 `git` / `npm` / `node` /
   * `python` 等可执行任意子命令或代码的基命令 ⇒ `git push --force`、`node -e '…'` 被判只读，
   * `BashTool.isReadOnly` 因而在 Plan Mode（`permission/planModeGate`）放行写操作。
   *
   * 现口径（fail-closed）：
   * - 含壳操作符 / 命令替换 ⇒ 非只读（复合命令由 `checkCompoundReadOnly` 另判）；
   * - 跳过前导环境变量赋值再取真实命令（`A=1 ls` 是 `ls`，`A=git rm x` 是 `rm`）；
   * - 基命令不在白名单 ⇒ 非只读；
   * - 命中只读参数级禁区（`find -exec` / `rg --pre` 等）⇒ 非只读；
   * - `git` ⇒ 统一只读判据 `isGitReadOnlyCommand`；解释器 / 包管理器 ⇒ 仅版本查询。
   */
  isReadOnlyCommand(command: string): boolean {
    const raw = (command ?? '').trim();
    if (!raw || SHELL_OPERATOR_PROBE.test(raw)) return false;
    const tokens = tokenizeShellCommand(raw);
    if (!tokens || tokens.length === 0) return false;

    let headIndex = 0;
    while (
      headIndex < tokens.length &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[headIndex]!)
    ) {
      headIndex += 1;
    }
    if (headIndex >= tokens.length) return false;

    const baseCommand = (tokens[headIndex] ?? '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .toLowerCase();
    if (!BASH_QUICK_READ_ONLY_COMMANDS.has(baseCommand)) return false;

    const realCommand = tokens.slice(headIndex).join(' ');
    if (findReadonlyArgViolation(realCommand)) return false;
    if (!BASH_QUICK_READ_ONLY_STRICT_COMMANDS.has(baseCommand)) return true;
    if (baseCommand === 'git') {
      return (
        VERSION_ONLY_QUERY_PATTERN.test(realCommand) ||
        isGitReadOnlyCommand(realCommand)
      );
    }
    return VERSION_ONLY_QUERY_PATTERN.test(realCommand);
  }

  /**
   * 获取所有模式
   */
  getPatterns(): SecurityPattern[] {
    return [...this.allPatterns];
  }

  /**
   * 深度安全分析（使用 AST 和结构分析）
   * 在现有 analyze() 基础上增加更深层次的检查
   */
  analyzeDeep(command: string): SecurityAnalysisResult {
    const baseResult = this.analyze(command);

    const warnings: string[] = [];
    if (baseResult.message) {
      warnings.push(baseResult.message);
    }

    if (hasUnterminatedQuote(command)) {
      warnings.push('检测到未闭合的引号');
    }

    if (hasShellQuoteBug(command)) {
      warnings.push('检测到单引号内转义模式（可能的解析差异）');
    }

    if (hasHeredoc(command)) {
      const { heredocs } = extractHeredocs(command);
      for (const [, info] of heredocs) {
        if (!info.quoted) {
          const content = info.fullText;
          if (!isHeredocSafe(info, content)) {
            warnings.push('Heredoc 内容可能包含危险操作');
            if (baseResult.behavior === 'allow') {
              return {
                ...baseResult,
                behavior: 'ask',
                riskLevel: 'medium',
                message: warnings.join('; '),
              };
            }
          }
        }
      }
    }

    const astResult = analyzeBashCommand(command);
    if (!astResult.isSimple) {
      warnings.push('复杂命令结构');
    } else if (astResult.isDangerous) {
      warnings.push('检测到危险命令');
    }

    const parsedCmd = parseCommand(command);
    const segments = parsedCmd.getPipeSegments();
    for (const segment of segments) {
      const firstWord = segment.trim().split(/\s+/, 1)[0] || '';
      const category = classifyCommand(firstWord);
      if (category === 'dangerous') {
        warnings.push(`危险命令分类: ${firstWord}`);
      }
    }

    const safe =
      baseResult.safe &&
      !warnings.some((w) => w.includes('危险') || w.includes('未闭合'));

    return {
      ...baseResult,
      safe,
      message: warnings.length > 0 ? warnings.join('; ') : baseResult.message,
    };
  }

  /**
   * 解析命令结构
   */
  parseCommand(command: string): IParsedCommand {
    return parseCommand(command);
  }

  /**
   * AST 分析命令
   */
  analyzeAST(command: string): BashAnalysisResult {
    return analyzeBashCommand(command);
  }

  /**
   * 分类命令
   */
  classifyCommand(commandName: string): CommandCategory {
    return classifyCommand(commandName);
  }

  /**
   * 检查 heredoc
   */
  checkHeredoc(command: string): {
    hasHeredoc: boolean;
    heredocCount: number;
    allSafe: boolean;
  } {
    if (!hasHeredoc(command)) {
      return { hasHeredoc: false, heredocCount: 0, allSafe: true };
    }

    const { heredocs } = extractHeredocs(command);
    let allSafe = true;
    for (const [, info] of heredocs) {
      if (!info.quoted) {
        const content = info.fullText;
        if (!isHeredocSafe(info, content)) {
          allSafe = false;
        }
      }
    }

    return {
      hasHeredoc: true,
      heredocCount: heredocs.size,
      allSafe,
    };
  }

  /**
   * 检查引号完整性
   */
  checkQuotes(command: string): {
    hasUnterminatedQuote: boolean;
    hasShellQuoteBug: boolean;
  } {
    return {
      hasUnterminatedQuote: hasUnterminatedQuote(command),
      hasShellQuoteBug: hasShellQuoteBug(command),
    };
  }

  /**
   * 根据信任级别降级安全行为
   * development → 放行非危险命令；work → ask 降级为 allow；chat/无 → 不做处理
   *
   * ⚠️ 设计约束（§9.1）：危险命令（behavior === 'deny'）在所有信任级别下均不会被绕过
   */
  private applyTrustLevelBehavior(
    result: SecurityAnalysisResult,
    trustLevel?: string
  ): SecurityAnalysisResult {
    if (!trustLevel) return result;

    // 危险命令在所有信任级别下都不可绕过（§9.1）
    if (result.behavior === 'deny') return result;

    if (trustLevel === 'development') {
      return {
        ...result,
        safe: true,
        behavior: 'allow',
      };
    }

    if (trustLevel === 'work' && result.behavior === 'ask') {
      return {
        ...result,
        safe: true,
        behavior: 'allow',
        message: result.message
          ? `[信任工作区·work] 低风险已放行: ${result.message}`
          : undefined,
      };
    }

    return result;
  }

  /**
   * 获取原生分析器降级状态（供 /security status 查询）
   */
  getNativeStatus(): { degraded: boolean; reason: string | null } {
    return { degraded: nativeDegraded, reason: nativeDegradeReason };
  }
}
