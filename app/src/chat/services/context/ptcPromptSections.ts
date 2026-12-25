/**
 * PTC prompt 段（Phase 2）
 *
 * - 仅当 `CODE_MODE_PTC` 开启且本轮 `code_run` 可见时注入；
 * - 段名（`ptcContract` / `ptcSdk`）**不在 manifest** ⇒ `resolvePrompt()` 原样返回，
 *   不进入用户/项目六级覆盖链（旁路覆盖链）；
 * - SDK 文本先经与 `SystemPromptBuilder` 同源的 UnicodeSanitizer + PromptInjectionDetector
 *   预检：命中 critical ⇒ 丢 SDK 段而非让整轮 `PROMPT_INJECTION_DETECTED` 抛错；
 * - 作为 `extraDynamicSections`（cacheBreak=true）注入：动态分区 + 进入
 *   SystemPromptReport/DiagnosticsReport 账本；extra 段在动态预算裁剪中豁免。
 */
import { feature } from '@openliri/kernel';
import {
  DANGEROUS_uncachedSystemPromptSection,
  type SystemPromptSection,
} from '@openliri/infra/constants';
import {
  getPromptInjectionDetector,
  getUnicodeSanitizer,
} from '@openliri/infra/security';
import { getLogger } from '@openliri/infra/monitoring';
import {
  buildPtcSdkBlockFromToolDefinitions,
  type PtcToolDefinitionLike,
} from '@openliri/tool-code/CodeRunner/ptcSdk';
export type { PtcToolDefinitionLike } from '@openliri/tool-code/CodeRunner/ptcSdk';

const logger = getLogger('chat:ptcPrompt');

export const PTC_CONTRACT_SECTION_NAME = 'ptcContract';
export const PTC_SDK_SECTION_NAME = 'ptcSdk';
/** SDK 段字符上限（与 SDK 体积预算合并：为动态段与系统段留出空间） */
export const PTC_PROMPT_SDK_MAX_CHARS = 12_000;

const PTC_CONTRACT_TEXT = [
  '## PTC（Programmatic Tool Calling）',
  '当 `code_run` 可用时，可在程序内用 `await tools.<工具名>(args)` 调用本轮可见工具（工具名与当前工具定义同名；仅暴露可调用工具）。',
  '使用 `inspect(...values)` 输出摘要；未 `inspect` 的中间结果不会回到上下文。',
  '`language=python`（需 CODE_MODE_PTC_PYTHON）时 `tools.<name>(args)` 为同步调用（阻塞返回，不加 await）。',
  '程序内不会挂起等待审批：命中审批返回 `APPROVAL_REQUIRED`，请改用原生工具调用发起审批。',
  '`code_run` / `ask_user_question` / `tool_search` 不能在程序内调用（嵌套/交互/发现入口被排除）。',
].join('\n');

export interface PtcPromptContent {
  contract: string | null;
  sdk: string | null;
  droppedSdk: boolean;
}

export interface PtcPromptSectionOptions {
  /** 缺省读 `feature('CODE_MODE_PTC')`（测试可显式注入） */
  enabled?: boolean;
  /** 子调用审批等待模式（缺省读 `feature('CODE_MODE_PTC_APPROVAL_WAIT')`） */
  approvalWait?: boolean;
}

/**
 * 与 `SystemPromptBuilder` 同源的文本清洗 + 注入检测预检。
 * critical ⇒ 返回 `text: null`（调用方丢该段，不抛整轮错误）。
 */
export function sanitizePtcPromptText(raw: string): {
  text: string | null;
  reason?: string;
} {
  const sanitized = getUnicodeSanitizer().sanitize(raw).output;
  const detection = getPromptInjectionDetector().detect(sanitized);
  if (detection.detected && detection.severity === 'critical') {
    return {
      text: null,
      reason: `prompt injection critical: ${detection.matchedPatterns.join(', ')}`,
    };
  }
  return { text: sanitized };
}

export function buildPtcPromptContent(
  toolDefinitions: readonly PtcToolDefinitionLike[] | undefined,
  options: PtcPromptSectionOptions = {}
): PtcPromptContent {
  const enabled = options.enabled ?? feature('CODE_MODE_PTC');
  if (!enabled) return { contract: null, sdk: null, droppedSdk: false };
  const defs = toolDefinitions ?? [];
  const hasCodeRun = defs.some((d) => d.function?.name === 'code_run');
  if (!hasCodeRun) return { contract: null, sdk: null, droppedSdk: false };

  const approvalWait =
    options.approvalWait ?? feature('CODE_MODE_PTC_APPROVAL_WAIT');
  const contractText = approvalWait
    ? PTC_CONTRACT_TEXT.replace(
        '程序内不会挂起等待审批：命中审批返回 `APPROVAL_REQUIRED`，请改用原生工具调用发起审批。',
        '命中审批会提交 Inbox 审批卡并在超时内等待结果：批准后继续；拒绝或超时返回 `APPROVAL_REQUIRED`（也可改用原生工具调用发起审批）。'
      )
    : PTC_CONTRACT_TEXT;
  const contractResult = sanitizePtcPromptText(contractText);
  if (contractResult.text === null) {
    logger.warn('ptcPrompt:contract_dropped', {
      reason: contractResult.reason ?? 'critical',
    });
  }

  const rawSdk = buildPtcSdkBlockFromToolDefinitions(defs, {
    maxChars: PTC_PROMPT_SDK_MAX_CHARS,
  });
  const sdkResult = sanitizePtcPromptText(rawSdk);
  if (sdkResult.text === null) {
    logger.warn('ptcPrompt:sdk_dropped', {
      reason: sdkResult.reason ?? 'critical',
      chars: rawSdk.length,
    });
  } else {
    logger.debug('ptcPrompt:sdk_built', { chars: sdkResult.text.length });
  }

  return {
    contract: contractResult.text,
    sdk: sdkResult.text,
    droppedSdk: rawSdk.length > 0 && sdkResult.text === null,
  };
}

/**
 * 生成本轮 PTC 动态段（`extraDynamicSections` 旁路）。
 * 段名刻意不在 manifest 中；`resolvePrompt()` 对未登记键原样返回 fallback。
 */
export function createPtcPromptSections(
  toolDefinitions: readonly PtcToolDefinitionLike[] | undefined,
  options: PtcPromptSectionOptions = {}
): SystemPromptSection[] {
  const content = buildPtcPromptContent(toolDefinitions, options);
  const sections: SystemPromptSection[] = [];
  if (content.contract) {
    sections.push(
      DANGEROUS_uncachedSystemPromptSection(
        PTC_CONTRACT_SECTION_NAME,
        () => content.contract,
        'PTC 契约段随开关/本轮工具面动态注入'
      )
    );
  }
  if (content.sdk) {
    sections.push(
      DANGEROUS_uncachedSystemPromptSection(
        PTC_SDK_SECTION_NAME,
        () => content.sdk,
        'PTC SDK 声明块随本轮可见工具面变化'
      )
    );
  }
  return sections;
}
